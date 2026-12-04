#!/usr/bin/env node
import { createMcpHttpClient } from './mcp_http_client.js'
// mcp_server.js — expõe as tools do runtime como MCP server stdio, para o
// provider "claude-cli" (ver llm_keys.js) e pro `think agent:claude`
// (packages/agent) usarem tool-calling nativo do Claude Code em vez da
// convenção de texto ```tool_call```.
//
// Proxy pro MCP HTTP que já sobe DENTRO do servidor principal do Agent
// (bootstrap({ mcp: { http: true } }) em apps/thinkiac/index.js — mesmo
// processo, porta AGENT_MCP_HTTP_URL/3333 por padrão) — não chama as tools
// localmente. Esse arquivo aqui roda num subprocesso separado (spawnado pelo
// binário `claude`), sem o boot do logos (schema.prisma, registro de
// tenant/scriba etc. — ver modules/db.ts em packages/logos): invocar as
// tools direto aqui (como a versão antiga fazia, via
// runtime_bridge.discoverRuntimeTools/invokeRuntimeTool) reconstruía o
// registry do zero neste processo novo, e qualquer tool que use getProxy()
// (tasks, bags, wiki, memory…) batia em erro de tenant não registrado —
// esse registro só acontece no boot do server principal. Proxyar pro HTTP
// já booted evita ter que reboot o kernel inteiro dentro do subprocesso.
//
// Uso: node mcp_server.js (spawnado automaticamente pelo Claude CLI via
// --mcp-config, gerado em ensureMcpConfig() em llm_keys.js e em
// agent/commands.js).
//
// ── Tools de sessão (estáticas, fora do proxy) ──────────────────────────────
// say_to_user e ask_user não são tools do catálogo do runtime: elas precisam
// saber EM QUAL sessão de chat falar, e essa informação chega por ambiente
// (AGENT_SESSION_ID), não por argumento — deixar o modelo escolher a sessão
// seria deixá-lo escrever na conversa de outra pessoa. Por isso têm as suas
// próprias requisições HTTP dedicadas (routes/session_channel.js).

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { sanitizeTools } from './mcp_schema.js'
import { serializeMcpError } from './mcp_context.js'

const mcpHttpUrl = process.env.AGENT_MCP_HTTP_URL || 'http://127.0.0.1:3333'
const mcpHttp = createMcpHttpClient({ baseUrl: mcpHttpUrl })

const SAY_TO_USER_TOOL = 'say_to_user'
const ASK_USER_TOOL = 'ask_user'

const SAY_TO_USER_DEF = {
  name: SAY_TO_USER_TOOL,
  description: 'Manda uma mensagem para o usuário humano DENTRO da sessão de chat, no meio do trabalho, sem esperar resposta. Use para dar sinal de vida numa tarefa longa, avisar de um achado importante, ou explicar uma decisão na hora em que ela é tomada — em vez de guardar tudo para um resumo no final. Não use para narrar cada passo pequeno: cada chamada aparece como uma mensagem na conversa do usuário.',
  inputSchema: {
    type: 'object',
    required: ['message'],
    properties: {
      message: { type: 'string', description: 'A mensagem, escrita para o usuário final ler (Markdown simples é suportado).' },
    },
  },
}

const ASK_USER_DEF = {
  name: ASK_USER_TOOL,
  description: 'Pergunta algo diretamente ao usuário humano real (não ao Agent) e ESPERA a resposta antes de continuar. Use quando precisar de uma decisão, confirmação ou dado que só o usuário sabe — a tarefa fica pausada até a resposta chegar (pode levar minutos). Não use pra perguntas retóricas ou que você mesmo pode responder investigando o código.',
  inputSchema: {
    type: 'object',
    required: ['question'],
    properties: {
      question: { type: 'string', description: 'A pergunta, em texto claro, pronta pra ser lida pelo usuário final (sem jargão interno).' },
      timeout_minutes: { type: 'number', description: 'Quanto esperar pela resposta antes de desistir (padrão 30min).' },
    },
  },
}

const BASE_URL = process.env.AGENT_BASE_URL || 'http://localhost:5040'

// A sessão de chat em que este subprocesso pode falar. AGENT_SESSION_ID é o
// binding atual (posto por run_claude, run_engineer_task e qualquer chamador
// que queira dar voz ao subprocesso); AGENT_ENGINEER_SESSION_ID é o nome
// antigo, aceito como fallback para não quebrar quem já o define.
function resolveSessionId() {
  const sessionId = process.env.AGENT_SESSION_ID || process.env.AGENT_ENGINEER_SESSION_ID
  if (!sessionId) {
    throw new Error('Nenhuma sessão de chat vinculada a este processo (AGENT_SESSION_ID não definido) — não há usuário para falar. Quem disparou esta execução precisa passar a sessão (ex: run_claude com o parâmetro `session`).')
  }
  return sessionId
}

async function postSession(path, body) {
  // As rotas /agent/session/* estão fora do gate de cookie (não temos sessão de
  // navegador aqui) e autenticam pelo token de processo que o runtime nos passou
  // no spawn. Ver core/session_channel.js.
  const res = await fetch(`${BASE_URL}/agent/session/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.AGENT_SESSION_TOKEN ?? ''}`,
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} em /agent/session/${path}`)
  const data = await res.json()
  if (!data.success) throw new Error(data.error || `Falha em /agent/session/${path}`)
  return data
}

async function handleSayToUser({ message }) {
  const data = await postSession('say', { session_id: resolveSessionId(), message })
  // O modelo precisa saber se a fala chegou de fato: `live` false significa que
  // ninguém está com a sessão aberta agora (a mensagem está no histórico, mas o
  // usuário só vai ver depois) — informação relevante antes de decidir esperar.
  return data.live
    ? 'Mensagem entregue na sessão do usuário.'
    : 'Mensagem gravada no histórico da sessão, mas ninguém está com ela aberta no momento — o usuário verá quando abrir.'
}

async function handleAskUser({ question, timeout_minutes }) {
  const data = await postSession('ask', {
    session_id: resolveSessionId(),
    question,
    timeout_ms: timeout_minutes ? timeout_minutes * 60_000 : undefined,
  })
  return data.answer
}

async function turnRequest(body) {
  const started = Date.now()
  let res
  try {
    res = await fetch(`${BASE_URL}/agent/session/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.AGENT_TURN_TOOLS_TOKEN}` },
      body: JSON.stringify(body),
    })
  } catch (error) {
    // Never log request arguments, credentials, URLs or arbitrary error messages.
    const knownCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ABORT_ERR'])
    const code = error?.cause?.code || error?.code
    console.error('[mcp_server] turn_transport', JSON.stringify({
      operation: body?.operation === 'list' ? 'list' : 'call',
      elapsedMs: Date.now() - started,
      code: knownCodes.has(code) ? code : 'UNKNOWN',
    }))
    throw error
  }
  const data = await res.json()
  if (!res.ok || !data.success) throw new Error(data.error || 'Falha na ponte do turno.')
  return data
}
async function fetchLiveTools() {
  if(process.env.AGENT_TURN_TOOLS_TOKEN)return sanitizeTools((await turnRequest({operation:'list'})).tools, msg=>console.error(msg));
  return sanitizeTools(await mcpHttp.listTools(), msg => console.error(msg))
}

async function callLiveTool(name, args) {
  if(process.env.AGENT_TURN_TOOLS_TOKEN)return (await turnRequest({operation:'call',name,args})).result;
  return mcpHttp.callTool(name, args)
}

const server = new Server(
  { name: 'thinkiac-runtime', version: '1.0.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => {
  try {
    const tools = await fetchLiveTools()
    // Uma capability de turno representa um catálogo fechado. Nem mesmo as
    // tools auxiliares de sessão podem escapar da seleção explícita do Agent.
    return { tools: process.env.AGENT_TURN_TOOLS_TOKEN ? tools : [SAY_TO_USER_DEF, ASK_USER_DEF, ...tools] }
  } catch (e) {
    // Servidor principal do Agent fora do ar (ou porta MCP HTTP diferente de
    // 3333) — melhor devolver só as tools de sessão do que derrubar a conexão
    // MCP inteira; o erro real fica visível no stderr do Claude Code.
    if(process.env.AGENT_TURN_TOOLS_TOKEN)throw e;
    console.error(`[mcp_server] não consegui listar tools em ${mcpHttpUrl}: ${e.message}`)
    return { tools: [SAY_TO_USER_DEF, ASK_USER_DEF] }
  }
})

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  try {
    if (!process.env.AGENT_TURN_TOOLS_TOKEN && req.params.name === SAY_TO_USER_TOOL) {
      const ack = await handleSayToUser(req.params.arguments ?? {})
      return { content: [{ type: 'text', text: ack }] }
    }

    if (!process.env.AGENT_TURN_TOOLS_TOKEN && req.params.name === ASK_USER_TOOL) {
      const answer = await handleAskUser(req.params.arguments ?? {})
      return { content: [{ type: 'text', text: answer }] }
    }

    const result = await callLiveTool(req.params.name, req.params.arguments ?? {})
    return {
      content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
    }
  } catch (e) {
    const error = serializeMcpError(e)
    return {
      content: [{ type: 'text', text: JSON.stringify(error) }],
      structuredContent: error,
      isError: true,
    }
  }
})

const transport = new StdioServerTransport()
await server.connect(transport)
