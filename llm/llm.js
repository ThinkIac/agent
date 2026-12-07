import { buildChatRequest, bagContextLimit } from './chat_request.js'
import { codexBagBinding } from '../core/bag_runtime.js'
import { sanitizeBagValue } from '../core/bag_store.js'
import { runCodexAppServer } from './codex_app_server.js'
import { getPolicy as getCodexSessionPolicy } from '../../cognitive-governance/lib/policy.js'
// llm.js — Multi-pool LLM router

export function configuredCliTimeout(opts) {
  return Object.prototype.hasOwnProperty.call(opts ?? {}, 'timeout_ms')
    ? opts.timeout_ms
    : undefined
}
//
// Roteia callLLM() entre todos os slots ativos via round-robin com failover
// automático. A seleção, estado e construção de slots vive em llm_keys.js.
//
// Hierarquia de fallback para o modelo usado em cada chamada:
//   1. Parâmetro `model` explícito na chamada
//   2. slot.model    (model do pool ou override por key)
//   3. getDefaultModel() do utils/config.js

import { eventCall as $ } from '../host/agent_host.js'
import { getConfig, getDefaultModel, getEmbedModel } from '../utils/config.js'
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildSlots,
  getNextSlot,
  reportSlotSuccess,
  reportSlotFailure,
  notifySlotDisabled,
  getSlotStatus,
  permGateActive,
  resolvePermissionMode,
  acquireSlotLease,
} from './llm_keys.js'
import {
  expandModelChain, chainHasElm, resolveElm, isElm, listElms,
} from './elm.js'
import { execCliProvider, execCliProviderStream } from './cli_exec.js'
import { classifyCliFailure, cliFailureDisposition } from './cli_failures.js'
import { getBridgeToken } from '../core/session_channel.js'
import { openTurnTools } from '../core/turn_tools.js'
import { ensureCliSession, touchCliSession, withCliSessionLock, peekCliSession, resetCliSession } from './cli_sessions.js'
import {
  isAnthropicProvider,
  getAnthropicHeaders,
  buildAnthropicBody,
  anthropicResponseToOpenAIShape,
} from './providers/anthropic.js'
import { isMaritacaProvider, runMaritacaTurn } from './providers/maritaca.js'
import { isOllamaProvider, runOllamaTurn, ollamaHasModel } from './providers/ollama.js'
import { runMobileCloudTurn } from './providers/mobile_cloud.js'
import { createThinkTagFilter } from './stream_utils.js'
import { flattenToPrompt, buildCliToolsPreamble, extractCliToolCalls } from './text_tool_protocol.js'
import { serializeToolResult } from './tool_results.js'
import { resolveGlobalModelFresh } from './model_registry.js'
import { fetchWithRetry } from './http_retry.js'

// HTTP 4xx que sinalizam problema permanente com a key → desativa o slot
const FATAL_ERRORS = new Set([401, 402, 403])

function httpFailureDisposition(response) {
  if (FATAL_ERRORS.has(response.status)) return { forceDisable: true, reason: 'invalid_credential' }
  if (response.status !== 429) return { forceDisable: false, reason: `http_${response.status}` }
  const raw = response.headers?.get?.('retry-after')
  const seconds = Number(raw)
  const date = Date.parse(raw)
  const cooldownMs = Number.isFinite(seconds) ? Math.max(1000, seconds * 1000)
    : Number.isFinite(date) ? Math.max(1000, date - Date.now()) : 60000
  return { forceDisable: true, reason: 'rate_limit', cooldownMs }
}

// O evento `result` do --output-format stream-json do claude-cli reporta uso
// no formato nativo da Anthropic (usage.input_tokens/output_tokens) e o custo
// real já calculado como campo IRMÃO de usage (total_cost_usd), não dentro
// dele — diferente do formato OpenAI/OpenRouter (usage.prompt_tokens/
// completion_tokens/cost) que o resto do pipeline de billing espera. Sem essa
// normalização, computeCostMicros (billing/pricing.js) não reconhece nada
// aqui e a chamada nunca é cobrada.
function normalizeCliResultUsage(resultEvent) {
  if (!resultEvent?.usage) return null
  return {
    prompt_tokens: resultEvent.usage.input_tokens || 0,
    completion_tokens: resultEvent.usage.output_tokens || 0,
    cost: typeof resultEvent.total_cost_usd === 'number' ? resultEvent.total_cost_usd : undefined,
  }
}

// Último recurso quando um turno em --output-format stream-json não produziu
// texto por nenhum caminho estruturado: varre o NDJSON e reconstrói SÓ o texto
// visível (o `result` final, ou os blocos `text` dos eventos `assistant`).
// Nunca devolve o protocolo cru.
//
// Existe porque o fallback anterior era um `|| stdout` solto, que despejava o
// NDJSON inteiro — system/init, stream_event, e principalmente os blocos
// `tool_use` com o input completo — na bolha do chat como se fosse a resposta
// do modelo. Era esse o "vazamento de tool calls" no Chat (ver runCliProvider).
//
// Se NENHUMA linha parsear como JSON, o stdout não é protocolo: é texto puro
// (binário configurado com stream mas que ignorou o --output-format). Aí
// devolver o stdout intacto é o comportamento certo.
function textFromCliNdjson(stdout) {
  const raw = String(stdout || '')
  const blocks = []
  let resultText = ''
  let sawJson = false

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed[0] !== '{') continue
    let obj
    try { obj = JSON.parse(trimmed) } catch { continue }
    sawJson = true
    if (obj?.type === 'assistant') {
      for (const b of obj.message?.content || []) {
        if (b?.type === 'text' && b.text) blocks.push(b.text)
      }
    } else if (obj?.type === 'result' && typeof obj.result === 'string') {
      resultText = obj.result
    }
  }

  if (!sawJson) return raw.trim()
  // `result` é canônico quando veio; os blocos `assistant` só cobrem o caso de
  // um stream truncado antes do evento final (usá-los junto duplicaria o texto).
  return (resultText || blocks.join('')).trim()
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimes = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
  };
  return mimes[ext] || 'application/octet-stream';
}

// ── Providers "modo cli" ─────────────────────────────────────────────────────
//
// claude-cli / ollama-cli não falam HTTP: o slot carrega um descritor
// `slot.cli = { bin, buildArgs, opts }` (ver llm_keys.js). Aqui achatamos
// system+messages num único texto (o binário só aceita um prompt de texto,
// não uma lista de mensagens estruturada) e devolvemos a resposta já no
// mesmo formato "OpenAI chat-completions" usado pelo resto do arquivo, para
// que parseResponse()/buildAssistantMessage() funcionem sem saber a diferença.

// ── Tool-calling em modo cli ──────────────────────────────────────────────────
//
// O binário (claude -p -, ollama run) só fala texto livre — sem tool_calls
// estruturados nativos. Convenção: instruímos o modelo a emitir um bloco
// fenced ```tool_call``` com JSON { "name", "input" } por chamada; no
// pós-processamento extraímos esses blocos e remontamos o mesmo formato
// tool_calls (id/function.name/function.arguments) usado pelos providers
// HTTP, para que parseResponse()/agentic/core/loop.js não precisem saber
// a diferença entre um provider cli e um provider com function calling nativo.
//
// buildCliToolsPreamble/extractCliToolCalls agora vivem em
// text_tool_protocol.js (compartilhados com providers/maritaca.js, que usa a
// mesma convenção) e são importados no topo deste arquivo.

/**
 * Executa um slot "modo cli" e devolve a resposta no formato chat-completions.
 * Lança em caso de falha — o chamador (callLLM) trata como qualquer outra
 * falha de slot (reportSlotFailure + tenta o próximo).
 *
 * Exportada (não só de uso interno de callLLM/callLLMStream) porque
 * run_engineer_task (builtin_tools.js) chama esse mesmo caminho diretamente
 * pra invocar um slot claude-cli fora do loop de resolução/model-chain —
 * `extraEnv` existe por causa disso: permite injetar env vars por-chamada
 * (ex.: AGENT_ENGINEER_SESSION_ID/AGENT_BASE_URL pra bridge do ask_user)
 * além do que já vem fixo em slot.cli.env (isolamento de conta).
 */
// Último turno do usuário (texto), pra o modo resume mandar só a mensagem nova
// no stdin — o Claude já tem o resto do histórico na própria sessão nativa.
function lastUserMessage(messages) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'user') return typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
  }
  return null
}

// Um slot DESCARTA a lista de tools da chamada quando resolve tool-calling
// nativamente dentro do subprocesso, contra o catálogo MCP inteiro — é o caso
// de claude-cli/codex-cli com MCP ligado (o default). Mesma condição do
// `usesMcp` em runCliSlot/_runCliSlotInner, isolada aqui porque o roteamento
// (callLLM/strictTools) precisa decidir ANTES de escolher o slot.
function discardsToolList(slot, cliOpts = null) {
  if (slot?.mode !== 'cli') return false
  if (slot.provider !== 'claude-cli' && slot.provider !== 'codex-cli') return false
  const opts = cliOpts ? { ...slot.cli?.opts, ...cliOpts } : slot.cli?.opts
  if (opts?.mcp === false) return false
  // A capacidade efêmera faz o MCP publicar somente o catálogo desta chamada.
  return !opts?.turnToolsToken
}

export async function runCliSlot(slot, chainModel, params) {
  if (params.cliOpts?.requireGovernedTools) throw new Error('Presence requer provider API com ferramentas mediadas; CLI nativa não aceita neste turno.');
  // Gate de sessão NATIVA persistente (claude-cli): só o chat com MCP e uma
  // sessionId entra. Fica FORA da função interna pra podermos serializar os
  // turnos da mesma sessão sob lock — dois `--resume <uuid>` concorrentes sobre
  // o mesmo transcript nativo corromperiam a sessão. Benchmark/call_llm (sem
  // sessionId) e o Engineer (systemMode 'append', que quer o agente completo do
  // Claude Code com seu próprio fluxo) seguem o caminho stateless de sempre.
  const opts = params.cliOpts ? { ...slot.cli.opts, ...params.cliOpts } : slot.cli.opts
  const usesMcp = (slot.provider === 'claude-cli' || slot.provider === 'codex-cli') && opts?.mcp !== false
  const sysMode = params.systemMode || opts?.system_prompt_mode || 'replace'
  if (slot.provider === 'codex-cli' && params.sessionId && params.cliOpts?.bagTaskId && getConfig()?.bag?.codex_resume === true) {
    return withCliSessionLock(slot.provider, params.sessionId, () => _runCliSlotInner(slot, chainModel, params, false))
  }
  const persist = slot.provider === 'claude-cli' && usesMcp && params.sessionId != null
    && opts?.persist_session !== false && sysMode !== 'append'
  if (persist) {
    return withCliSessionLock(slot.provider, params.sessionId, async () => {
      try {
        return await _runCliSlotInner(slot, chainModel, params, true)
      } catch (e) {
        // Sessão nativa sumiu (jsonl apagado, conta trocada, restart com store
        // órfão) → `--resume` falha. Em vez de derrubar o slot (o failover o
        // desabilitaria após N falhas), recomeça uma sessão limpa e tenta de
        // novo UMA vez. O retry usa --session-id novo (não --resume), então não
        // pode reincidir no mesmo erro.
        if (isMissingSessionError(e) && peekCliSession(slot.provider, params.sessionId)) {
          resetCliSession(slot.provider, params.sessionId)
          console.warn(`[cli_sessions] resume falhou (${String(e.message || '').slice(0, 140)}); recomeçando sessão limpa para ${params.sessionId}`)
          return await _runCliSlotInner(slot, chainModel, params, true)
        }
        throw e
      }
    })
  }
  return _runCliSlotInner(slot, chainModel, params, false)
}

// Erro de `claude --resume <uuid>` quando a sessão nativa não existe mais.
// Conservador: só bate em mensagens claramente de sessão-ausente, pra não
// mascarar erros reais (rede, MCP, permissão) recomeçando a sessão à toa.
function isMissingSessionError(e) {
  const blob = `${e?.message || ''} ${e?.stderr || ''}`.toLowerCase()
  return /no conversation found|session .*not found|no session with|could not find session|invalid session|resume.*not found/.test(blob)
}

async function _runCliSlotInner(slot, chainModel, { system, messages, tools = [], extraEnv = null, onToken = null, onProgress = null, sessionId = null, systemMode = null, cliOpts = null, cwd = null, abortSignal = null }, persist = false) {
  const { bin, buildArgs } = slot.cli
  // cliOpts sobrepõe opts do pool por chamada (ex.: benchmark força mcp:false +
  // timeout_ms limitado pra medir o modelo cru, sem subir o Claude Code + MCP
  // inteiro nem correr risco de travar sem teto de tempo).
  const opts = cliOpts ? { ...slot.cli.opts, ...cliOpts } : slot.cli.opts

  // Env pro subprocesso: além de isolar conta/contexto (slot.cli.env/extraEnv),
  // injeta o que o hook de permissão (llm/permission_hook.mjs) precisa pra
  // correlacionar o pedido com a sessão de Chat certa. Sem AGENT_SESSION_ID o
  // hook cai no fallback (não sabe pra quem perguntar).
  //
  // O mesmo binding tem um segundo uso: com a sessão vinculada, o subprocesso
  // também ganha voz (tools MCP say_to_user/ask_user — ver llm/mcp_server.js).
  // Elas voltam por HTTP nas rotas /agent/session/*, que ficam fora do gate de
  // cookie e se autenticam pelo segredo de processo (core/session_channel.js).
  // Sem ele no env, o turno de chat comum — o caso mais óbvio de "a sessão
  // Claude quer falar com o usuário" — tomaria 403 na primeira fala. extraEnv
  // vence: quem monta o env explicitamente (run_engineer_task) já sabe o que quer.
  const permEnv = {}
  if (opts?.turnToolsToken) permEnv.AGENT_TURN_TOOLS_TOKEN = opts.turnToolsToken
  if (opts?.turnToolsToken) console.info('[agent:turn-tools-trace]', JSON.stringify({ stage: 'capability-received-by-adapter', sessionId: sessionId ?? null, capabilityPresent: true, provider: slot.provider }))
  if (sessionId != null) {
    permEnv.AGENT_SESSION_ID = String(sessionId)
    if (!extraEnv?.AGENT_SESSION_TOKEN) permEnv.AGENT_SESSION_TOKEN = getBridgeToken()
    if (!extraEnv?.AGENT_BASE_URL) permEnv.AGENT_BASE_URL = process.env.AGENT_BASE_URL || 'http://localhost:5040'
  }
  if (permGateActive(opts)) {
    // Política do hook: 'auto' (default — só pede aprovação em comando de risco),
    // 'interactive' (pergunta em tudo) ou 'allow' (libera tudo). Distinto do
    // --permission-mode do próprio CLI (opts.permission_mode em buildArgs).
    // Setada sempre e explicitamente (não depende do default do hook), resolvida
    // de permission_policy > permissions > 'auto'.
    permEnv.AGENT_PERMISSION_MODE = resolvePermissionMode(opts)
    if (opts.risky_patterns) {
      permEnv.AGENT_PERMISSION_RISKY_PATTERNS = Array.isArray(opts.risky_patterns)
        ? opts.risky_patterns.join(',') : String(opts.risky_patterns)
    }
    if (opts.auto_allow_tools) {
      permEnv.AGENT_PERMISSION_AUTO_ALLOW = Array.isArray(opts.auto_allow_tools)
        ? opts.auto_allow_tools.join(',') : String(opts.auto_allow_tools)
    }
    if (opts.permission_fallback) permEnv.AGENT_PERMISSION_FALLBACK = String(opts.permission_fallback)
    if (opts.agent_base_url) permEnv.AGENT_BASE_URL = String(opts.agent_base_url)
    if (opts.permission_timeout_ms != null) permEnv.AGENT_PERMISSION_TIMEOUT_MS = String(opts.permission_timeout_ms)
  }
  const callEnv = (slot.cli?.env || extraEnv || Object.keys(permEnv).length)
    ? { ...slot.cli?.env, ...extraEnv, ...permEnv }
    : undefined

  // claude-cli com MCP habilitado (padrão — ver ensureMcpConfig/buildArgs em
  // llm_keys.js) resolve tool-calling nativamente *dentro* do subprocesso:
  // o Claude Code já chama as tools via MCP e devolve só o texto final. Não
  // há tool_calls pra extrair de volta pro loop do agente — e não faz
  // sentido injetar o preâmbulo ```tool_call```, que o Claude Code recusa
  // seguir (trata como prompt injection). Fallback de texto continua valendo
  // pra ollama-cli e para quem desligar explicitamente com opts.mcp:false.
  //
  // codex-cli entra no mesmo caminho: agora que buildArgs pluga o MCP server do
  // runtime via `-c mcp_servers.*` (ver codexMcpArgs em llm_keys.js), o Codex
  // chama as tools nativamente e devolve só o texto final — igual ao Claude
  // Code. Injetar o preâmbulo ```tool_call``` aqui era inútil (o Codex, agente
  // autônomo, o ignora) e só poluía o prompt.
  const usesMcp = (slot.provider === 'claude-cli' || slot.provider === 'codex-cli') && opts?.mcp !== false
  const promptTools = usesMcp ? [] : tools

  // O descarte acima é o ponto onde uma lista de tools ESCOLHIDA pelo chamador
  // (ex.: as tools marcadas à mão num nó `agent` do Flows) deixa de existir: o
  // subprocesso sobe com o servidor MCP inteiro e o modelo vê o catálogo todo,
  // não a seleção. Isso era silencioso e custava o catálogo completo em tokens
  // a cada chamada. Quem precisa da seleção respeitada usa `strictTools` em
  // callLLM (que nem roteia pra cá); aqui pelo menos o descarte fica visível.
  if (usesMcp && tools.length && !opts?.turnToolsToken) {
    console.warn(`[llm] slot ${slot.provider} com MCP nativo: as ${tools.length} tools passadas na chamada foram DESCARTADAS — o subprocesso usa o catálogo MCP completo. Use strictTools para exigir a seleção.`)
  }

  // claude-cli aceita system prompt nativo (--system-prompt/--append-system-prompt,
  // ver buildArgs). Passar por ali em vez de achatar no stdin evita que o system
  // prompt real da sessão fique sendo o default de agente-de-terminal do Claude
  // Code, com a persona da Agent reduzida a um parágrafo solto no meio do prompt
  // (ver comentário grande em llm_keys.js). ollama-cli não tem flag equivalente,
  // então continua recebendo o system achatado no prompt como sempre.
  const usesSystemFlag = slot.provider === 'claude-cli'

  // Sessão Claude Code NATIVA e persistente (ver llm/cli_sessions.js). Quando
  // `persist` está ativo, amarramos este turno a uma sessão real do Claude:
  //   1º turno → --session-id <uuid>, semeando a sessão com TODO o histórico que
  //              a Agent já tem (flatten completo) + a persona via --system-prompt.
  //              Cobre também a migração de chats anteriores à persistência.
  //   resume   → --resume <uuid>, mandando SÓ a mensagem nova no stdin e SEM
  //              reenviar a persona (já vive na sessão nativa). O Claude mantém o
  //              próprio contexto — é o que corrige a perda entre turnos.
  let sessCwd = null, sessionUuid = null, resume = false
  if (persist) {
    const s = ensureCliSession(slot.provider, sessionId)
    sessCwd = s.cwd; sessionUuid = s.uuid; resume = !s.isNew
    console.log(`[cli_sessions] ${resume ? 'resume' : 'new'} ${slot.provider} session=${sessionId} uuid=${sessionUuid} cwd=${sessCwd}`)
  }

  // No resume o prompt é só o último turno do usuário (o Claude tem o resto na
  // própria sessão). Sem um turno de usuário claro, cai no flatten completo.
  const prompt = (persist && resume)
    ? (lastUserMessage(messages) ?? flattenToPrompt(null, messages, buildCliToolsPreamble(promptTools)))
    : flattenToPrompt(usesSystemFlag ? null : system, messages, buildCliToolsPreamble(promptTools))

  // Codex: streama sempre que houver callback (não depende de pool.cli.stream) —
  // --json não tem downside e é o que dá as etapas do Codex em tempo real. Passa
  // opts.stream=true só pro buildArgs (pra emitir --json), sem tocar no opts real
  // usado no resto (cwd/timeout).
  const codexStream = slot.provider === 'codex-cli' && (onToken || onProgress)
  // ctx do buildArgs: persona só quando NÃO é resume (no resume ela já está na
  // sessão nativa); + identidade da sessão (sessionUuid/resume) pro --session-id/--resume.
  // O Codex não repassa o env do próprio processo aos MCP servers que spawna
  // (ambiente higienizado, ~8 variáveis), então a sessão precisa ir declarada
  // no config do server — senão o mcp_server.js roda anônimo e a governança
  // barra toda ação de estado com MISSING_SESSION. Ver codexMcpArgs().
  const mcpEnv = {}
  for (const key of ['AGENT_TURN_TOOLS_TOKEN', 'AGENT_SESSION_ID', 'AGENT_SESSION_TOKEN', 'AGENT_BASE_URL', 'THINKIAC_MCP_TOKEN', 'AGENT_MCP_HTTP_URL']) {
    const value = callEnv?.[key] ?? (slot.provider === 'codex-cli' ? process.env[key] : undefined)
    if (value != null && value !== '') mcpEnv[key] = String(value)
  }
  if (slot.provider === 'codex-cli') console.info('[agent:turn-tools-trace]', JSON.stringify({ stage: 'mcp-subprocess-environment-mounted', sessionId: sessionId ?? null, capabilityPresent: Boolean(mcpEnv.AGENT_TURN_TOOLS_TOKEN), sessionIdPresent: Boolean(mcpEnv.AGENT_SESSION_ID), configMode: 'per-invocation-codex-app-server' }))
  const cliCtx = usesSystemFlag
    ? { system: resume ? null : system, systemMode, sessionUuid, resume, mcpEnv }
    : (Object.keys(mcpEnv).length || cwd ? { mcpEnv, workspaceDir: cwd } : undefined)
  if (slot.provider === 'codex-cli') {
    const codexCwd = opts?.cwd || cwd || process.cwd()
    const sessionPolicy = sessionId != null ? getCodexSessionPolicy(sessionId) : null
    const args = buildArgs(chainModel, opts, {
      ...cliCtx, workspaceDir: codexCwd, sessionPolicy, transport: 'app-server',
    })
    const binding = codexBagBinding(getConfig(), { sessionId, taskId: cliOpts?.bagTaskId }, {
      account: slot.id, cwd: codexCwd, home: callEnv?.CODEX_HOME || callEnv?.HOME || null,
      model: chainModel, bin, sessionPolicy,
    })
    const delivery = binding?.prepare(messages)
    // Instructions and currently available tools remain current on every turn.
    // Only transcript prefixes with a durable completion receipt can be omitted.
    const codexPrompt = delivery
      ? flattenToPrompt(system, delivery.messages, buildCliToolsPreamble(promptTools))
      : prompt
    const codexResult = await runCodexAppServer({
      resumeThreadId: binding?.threadId, onThread: binding ? value => binding.started(value) : null,
      bin, args, input: codexPrompt, cwd: codexCwd, env: callEnv, model: chainModel,
      // `null` é legado de tarefas de terminal longas. A conversa continua
      // tendo um teto absoluto no App Server para não ficar presa sem retorno.
      sessionId, executionMode: opts.execution_mode ?? opts.executionMode ?? 'runtime-controlled',
      timeoutMs: configuredCliTimeout(opts), approvalTimeoutMs: opts?.permission_timeout_ms,
      signal: abortSignal, onToken,
      onProgress: event => {
        if (event.type === 'codex-usage') {
          const u = event.usage
          if (u) $('agent:token:usage', {
            usage: { prompt_tokens: u.inputTokens, completion_tokens: u.outputTokens, total_tokens: u.totalTokens },
            model: chainModel, provider: slot.provider, sessionId,
          })
        } else onProgress?.(event)
      },
    }).catch(error => {
      // The durable binding may represent a dispatched turn whose effects are
      // not observable yet. Never fail over that turn to another account.
      if (binding) error.noRetry = true
      throw error
    })
    try { binding?.completed(codexResult) }
    catch (error) { error.noRetry = true; throw error }
    return codexResult
  }
  const args = buildArgs(chainModel, codexStream ? { ...opts, stream: true } : opts, cliCtx)

  // ── Caminho streaming (claude-cli com opts.stream) ─────────────────────────
  // Consome o NDJSON (--output-format stream-json) em tempo real e reemite:
  //   text_delta      → onToken(delta)                    (resposta visível)
  //   thinking_delta  → onProgress({ type:'reasoning' })  (cadeia de raciocínio)
  //   tool_use        → onProgress({ type:'tool-step' })  (ferramentas do Claude)
  //   tool_result     → onProgress({ type:'tool-result'})
  // dando ao Agent a mesma experiência de "etapas acontecendo" do OpenRouter.
  // O texto final canônico vem do evento `result`; se faltar, cai no acumulado
  // dos text_delta. Requer onToken OU onProgress — senão não há pra quem emitir
  // e cai no caminho não-streaming abaixo.
  if ((opts?.stream || codexStream) && (onToken || onProgress)) {
    let finalText = ''
    let streamedText = ''
    // Codex (--json): eventos JSONL num formato próprio (thread/turn/item.*),
    // diferente do stream-json do Claude. pendingMsg segura o último
    // agent_message até o fim do turno — só aí sabemos qual é a resposta final
    // (os anteriores eram narração intermediária → viram "reasoning"/etapas).
    const isCodex = slot.provider === 'codex-cli'
    let pendingMsg = null
    // O Codex sinaliza a falha do turno dentro do próprio NDJSON e nem sempre
    // sai com código != 0 — quando isso acontece, execCliProviderStream resolve
    // normalmente e o turno "bem-sucedido" volta vazio (ou com o JSON cru como
    // texto), que é como o limite de uso aparecia no chat: uma resposta que
    // simplesmente não veio. Guardamos a mensagem para transformá-la num erro
    // de verdade lá embaixo, e aí o failover troca de conta.
    let codexError = null
    // Vimos o evento `result` do claude-cli? Ele é a palavra final do turno —
    // inclusive quando o texto é vazio. Sem essa distinção, `result:""` (turno
    // legítimo sem texto visível) era indistinguível de "não parseei nada".
    let sawResult = false
    const { stdout } = await execCliProviderStream({
      bin,
      args,
      input: prompt,
      cwd: opts?.cwd || sessCwd || undefined,
      timeoutMs: opts?.timeout_ms,
      env: callEnv,
      accountLabel: slot.cli?.account ?? null,
      signal: abortSignal,
      onEvent: (obj) => {
        if (isCodex) {
          const ct = obj?.type
          if (ct === 'error' || ct === 'turn.failed') {
            codexError = obj.message || obj.error?.message || codexError
            return
          }
          if (ct === 'item.started') {
            const it = obj.item || {}
            if (it.type === 'command_execution' && onProgress) {
              onProgress({ type: 'tool-step', name: 'shell', input: it.command })
            } else if (it.type === 'mcp_tool_call' && onProgress) {
              onProgress({ type: 'tool-step', name: it.tool || it.tool_name || it.server || 'mcp', input: it.arguments ?? it.input ?? null })
            }
            return
          }
          if (ct === 'item.completed') {
            const it = obj.item || {}
            if (it.type === 'agent_message') {
              // Novo agent_message: o anterior era intermediário → emite como reasoning.
              if (pendingMsg != null && onProgress) onProgress({ type: 'reasoning', text: pendingMsg })
              pendingMsg = it.text || ''
            } else if (it.type === 'command_execution' && onProgress) {
              const out = String(it.aggregated_output || '')
              onProgress({ type: 'tool-result', content: out.slice(0, 4000) })
            } else if (it.type === 'mcp_tool_call' && onProgress) {
              const r = it.result ?? it.output ?? ''
              onProgress({ type: 'tool-result', content: typeof r === 'string' ? r : JSON.stringify(r) })
            } else if (it.type === 'reasoning' && onProgress) {
              onProgress({ type: 'reasoning', text: it.text || it.summary || '' })
            }
            return
          }
          if (ct === 'turn.completed') {
            // pendingMsg agora é a resposta final: emite de uma vez (o Codex não
            // dá deltas token-a-token pro agent_message) e persiste em finalText.
            finalText = pendingMsg ?? finalText
            if (finalText && onToken) onToken(finalText)
            const u = obj.usage
            if (u && typeof $ !== 'undefined') {
              $('agent:token:usage', {
                usage: { prompt_tokens: u.input_tokens, completion_tokens: u.output_tokens, total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0) },
                model: chainModel, provider: slot.provider, sessionId,
              })
            }
          }
          return
        }
        const t = obj?.type
        if (t === 'stream_event') {
          const ev = obj.event || {}
          if (ev.type === 'content_block_delta') {
            const d = ev.delta || {}
            if (d.type === 'text_delta' && d.text) {
              streamedText += d.text
              if (onToken) onToken(d.text)
            } else if (d.type === 'thinking_delta' && d.thinking) {
              if (onProgress) onProgress({ type: 'reasoning', text: d.thinking })
            }
          }
          return
        }
        if (t === 'assistant') {
          // Blocos text/thinking já saíram via deltas; aqui só as tool_use
          // (com input completo) viram etapa visível.
          for (const b of (obj.message?.content || [])) {
            if (b?.type === 'tool_use' && onProgress) {
              onProgress({ type: 'tool-step', name: b.name, input: b.input })
            }
          }
          return
        }
        if (t === 'user') {
          for (const b of (obj.message?.content || [])) {
            if (b?.type === 'tool_result' && onProgress) {
              const c = b.content
              onProgress({ type: 'tool-result', tool_use_id: b.tool_use_id, content: typeof c === 'string' ? c : JSON.stringify(c) })
            }
          }
          return
        }
        if (t === 'result') {
          sawResult = true
          if (typeof obj.result === 'string') finalText = obj.result
          const usage = normalizeCliResultUsage(obj)
          if (usage && typeof $ !== 'undefined') {
            $('agent:token:usage', { usage, model: chainModel, provider: slot.provider, sessionId })
          }
        }
      },
    })
    // Um turno pode terminar LEGITIMAMENTE sem texto visível: o Claude Code
    // fecha com `result:""` (is_error:false, subtype:"success") quando gastou o
    // turno em thinking/tools — o caso mais comum sendo ter falado pelo
    // say_to_user do MCP, que já entregou o texto ao chat por outro canal.
    //
    // O `|| stdout` que existia aqui não distinguia esse caso de "não consegui
    // parsear nada" e, como `""` é falsy, caía direto no NDJSON cru: o protocolo
    // inteiro (incluindo os `tool_use` com input completo) virava a resposta
    // visível. Recebido o `result`, ele é a palavra final mesmo vazio; sem ele,
    // o fallback reconstrói só o texto, nunca o protocolo.
    const content = sawResult
      ? (finalText || pendingMsg || streamedText || '')
      : (finalText || pendingMsg || streamedText || textFromCliNdjson(stdout) || '')

    // Turno do Codex que falhou sem produzir resposta: vira erro classificado
    // (cota, login, modelo) para o failover de callLLM trocar de conta, em vez
    // de devolver um turno vazio como se tivesse dado certo.
    if (codexError && !finalText && !pendingMsg) {
      const err = new Error(`[cli:${bin}] ${codexError}`)
      err.failureKind = classifyCliFailure(codexError)
      err.stderr = codexError
      err.account = slot.cli?.account ?? null
      throw err
    }

    if (persist) touchCliSession(slot.provider, sessionId)
    return {
      choices: [{ message: { content, tool_calls: undefined }, finish_reason: 'stop' }],
      model: chainModel,
    }
  }

  const { stdout } = await execCliProvider({
    bin,
    args,
    input: prompt,
    cwd: opts?.cwd || sessCwd || undefined,
    // undefined/null aqui = sem teto (ver "timeout_ms": null no docblock de
    // pool.cli.accounts em llm_keys.js) — necessário pra tarefas de Engineer
    // que podem ficar minutos esperando uma resposta via ask_user.
    timeoutMs: opts?.timeout_ms,
    env: callEnv, // isola conta + contexto + env de permissão por-chamada
    accountLabel: slot.cli?.account ?? null,
    signal: abortSignal,
  })

  // buildArgs decide o --output-format só a partir de opts.stream (llm_keys.js) —
  // não sabe se quem chamou passou onToken/onProgress. Uma chamada com
  // opts.stream=true mas SEM callback (ex.: a tool call_llm, que nunca passa
  // onToken/onProgress) cai aqui com stdout em NDJSON bruto — sem este parse,
  // "content" viraria o protocolo inteiro (system/stream_event/result...) em
  // vez do texto final, e o usage nunca seria extraído/cobrado.
  let content = stdout
  if (opts?.stream) {
    let usage = null
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj
      try { obj = JSON.parse(trimmed) } catch { continue }
      if (obj?.type === 'result') usage = normalizeCliResultUsage(obj)
    }
    // Mesmo motivo do caminho streaming acima: o `content` nunca pode ser o
    // NDJSON cru. Antes, um `result:""` (ou um stream sem evento `result`)
    // deixava `content = stdout`, e o protocolo seguia daqui direto pro
    // extractCliToolCalls e pra mensagem do assistente.
    content = textFromCliNdjson(stdout)
    if (usage && typeof $ !== 'undefined') {
      $('agent:token:usage', { usage, model: chainModel, provider: slot.provider, sessionId })
    }
  }

  if (usesMcp) {
    if (persist) touchCliSession(slot.provider, sessionId)
    return {
      choices: [{ message: { content, tool_calls: undefined }, finish_reason: 'stop' }],
      model: chainModel,
    }
  }

  const { cleaned, toolCalls } = extractCliToolCalls(content)

  return {
    choices: [{
      message: {
        content: cleaned,
        tool_calls: toolCalls.length ? toolCalls : undefined,
      },
      finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
    }],
    model: chainModel,
  }
}

// ── callLLM ──────────────────────────────────────────────────────────────────

/**
 * Carimba na resposta crua qual modelo/provider efetivamente respondeu.
 * Com pool, chain de fallback e ELM, o chamador não tem como saber: o modelo
 * pedido pode não ser o que respondeu. parseResponse() promove esses campos
 * para o topo, e daí eles chegam à UI (identificador de modelo por mensagem).
 */
function stampModel(data, { model, provider } = {}) {
  if (!data || typeof data !== 'object') return data
  try {
    data._model = model ?? null
    data._provider = provider ?? null
  } catch { /* resposta congelada: identificar o modelo nunca quebra o turno */ }
  return data
}

/**
 * Versão streaming de callLLM: faz fetch com stream:true, lê chunks SSE,
 * emite tokens via onToken(deltaText). Reconstrói resposta no mesmo formato
 * de callLLM() para compatibilidade com parseResponse().
 *
 * Aceita mesmos parâmetros de callLLM() + onToken callback.
 *
 * Failover (igual callLLM, mas no caminho streaming): se um slot falhar ANTES
 * de emitir qualquer token visível — caso típico do claude-cli quando o plano
 * acaba e o binário sai com código 1 na largada — tenta o próximo slot na
 * ordem "outra conta do MESMO provider primeiro, depois outro modelo base"
 * (ver orderSlotsForFallback). Só paramos de tentar quando algum texto já saiu
 * na UI (não dá pra "des-emitir" e recomeçar em outra conta sem duplicar a
 * resposta) ou quando esgotam os slots — e aí o erro é sanitizado antes de
 * subir, pra nunca vazar "[cli:claude] saiu com código 1"/stderr pro usuário.
 */
export async function callLLMStream({ system, messages, tools = [], model = null, requirements = null, abortSignal = null, sessionId = null, onToken = null, onProgress = null, cwd = null, cliOpts = null }) {
  messages = normalizeToolOrder(messages)
  const config = getConfig()
  const allSlots = buildSlots(config).filter(slot => !cliOpts?.requireGovernedTools || slot.mode !== 'cli')
  let slots = allSlots
  const resolution = !model ? await resolveGlobalModelFresh(requirements ?? { requires: { modalities: ['text:input'], ...(tools.length ? { tools: true } : {}) } }) : null
  const resolvedPoolName = resolution?.selected?.metadata?.poolName ?? null
  const explicitOverride = resolution?.source === 'override'
  const requestMaxTokens = resolveRequestMaxTokens(
    config,
    resolution?.selected,
    estimateRequestInputTokens({ system, messages, tools }),
  )
  if (resolution && !resolution.ok) throw new Error(`Nenhum modelo compatível: ${resolution.code}`)
  if (resolution?.selected) {
    model = resolution.selected.model
    const selectedSlots = slots.filter(slot => slot.poolName === resolution.selected.metadata?.poolName)
    if (selectedSlots.length) slots = selectedSlots
  }
  if (!slots.length) throw new Error('Nenhum pool LLM ativo.')

  // Slot preferido (round-robin, pula desabilitados) + ordem de fallback.
  // `slots` já foi restringido acima por `resolution` (requirements), então
  // não há filtragem extra por propósito aqui — só a ordem de tentativa.
  const primary = getNextSlot(slots)
  const blockedIds = new Set(
    getSlotStatus(allSlots)
      .filter(status => status.blocked && status.id !== primary.id)
      .map(status => status.id)
  )
  const attemptOrder = orderSlotsForFallback(allSlots, slots, primary, {
    strictScope: explicitOverride,
    blockedIds,
  })

  // Rastreia se algum token visível já foi emitido. Enquanto NADA saiu, um
  // slot que falha (ex.: conta claude-cli sem plano) é substituído em silêncio
  // pelo próximo. Depois que texto começou a fluir, não dá pra trocar de conta
  // sem duplicar — aí a falha é relançada.
  let streamedAny = false
  const wrappedOnToken = onToken
    ? (delta) => { streamedAny = true; onToken(delta) }
    : null

  let lastError = null
  const maxAttempts = Math.min(attemptOrder.length, 6)
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const slot = attemptOrder[attempt]
    // ELM ('ada-thin', …): resolve pro 1º membro compatível com o formato do slot
    // (Anthropic usa id "bare", os OpenAI-compatible usam id vendor-prefixado).
    let elmModel = null
    if (isElm(model, config)) {
      const members = resolveElm(model, config).models
      elmModel = members.find(m => slot.provider === 'anthropic' ? !m.includes('/') : !/^claude-/.test(m))
        ?? members[0]
    }
    // Codex tem auth própria (login ChatGPT/API) e usa o modelo do SEU config —
    // nunca um ID de modelo do OpenRouter. Sem esse guard, um chat sem `model`
    // explícito cai no getDefaultModel() (openai/gpt-4o-mini) e vira
    // `--model openai/gpt-4o-mini` no codex, que o backend do ChatGPT não serve
    // → 401/erro em toda mensagem. Só o modelo explícito do pool (se houver) é
    // passado; senão undefined → o binário codex usa o default dele.
    const routedModel = resolvedPoolName && slot.poolName !== resolvedPoolName ? null : model
    const chainModel = slot.provider === 'codex-cli'
      ? (elmModel || routedModel || slot.model || undefined)
      : (elmModel || routedModel || slot.model || getDefaultModel())
    try {
      const releaseSlot = await acquireSlotLease(slot, abortSignal)
      try { return await attemptStreamSlot(slot, chainModel) }
      finally { releaseSlot() }
    } catch (e) {
      if (!canFailoverAfter(e)) throw e
      if (abortSignal?.aborted) throw e
      lastError = e
      // Texto já visível na UI → não dá pra recomeçar noutro slot sem duplicar.
      if (streamedAny) {
        throw explicitOverride
          ? sanitizePinnedProviderError(e, { model, poolName: resolvedPoolName })
          : sanitizeProviderError(e)
      }
      // Senão: silenciosamente tenta a próxima conta/modelo na ordem de fallback.
    }
  }
  throw explicitOverride
    ? sanitizePinnedProviderError(lastError, { model, poolName: resolvedPoolName })
    : sanitizeProviderError(lastError)

  // Tentativa contra UM slot específico. Mantém as ramificações por provider
  // (cli / anthropic / maritaca / openai-compatible) do comportamento antigo,
  // agora usando wrappedOnToken pra o laço de fallback saber se já houve texto.
  async function attemptStreamSlot(slot, chainModel) {

  // Quando tools estão disponíveis, o provider pode enviar um preâmbulo
  // visível antes dos deltas da tool_call (ex.: "Vou verificar..."). Esse
  // texto ainda não é uma resposta final. Se o emitirmos imediatamente, a UI
  // mostra uma conclusão antes de a tool ser executada. Seguramos o texto
  // durante esta tentativa e só o liberamos quando não houve tool call.
  let pendingVisibleText = ''
  const emitVisible = (text) => {
    if (!text) return
    if (tools.length > 0) pendingVisibleText += text
    else wrappedOnToken?.(text)
  }
  const flushVisible = () => {
    if (pendingVisibleText) {
      wrappedOnToken?.(pendingVisibleText)
      pendingVisibleText = ''
    }
  }

  // Providers "modo cli": por padrão não streamam token a token — roda a
  // chamada completa e emite o texto inteiro de uma vez via onToken(). Mas o
  // claude-cli com pool.cli.stream=true consome NDJSON e emite deltas em tempo
  // real (reasoning/text/tool-steps) dentro do runCliSlot — nesse caso os
  // tokens já saíram incrementais e NÃO reemitimos o texto inteiro.
  if (slot.mode === 'cli') {
    // codex-cli sempre streama (--json) quando há callback — runCliSlot já emite
    // reasoning/tool-steps + a resposta final via onToken, então NÃO reemitimos
    // o texto inteiro depois (evita duplicar). claude-cli só streama com pool.cli.stream.
    const cliStreaming = (
      (slot.provider === 'claude-cli' && slot.cli?.opts?.stream) ||
      slot.provider === 'codex-cli'
    ) && (wrappedOnToken || onProgress)
    try {
      const data = await runCliSlot(slot, chainModel, {
        system, messages, tools, sessionId,
        cwd, abortSignal, cliOpts,
        onToken: cliStreaming ? emitVisible : null,
        onProgress: cliStreaming ? onProgress : null,
      })
      reportSlotSuccess(slot.id)
      const fullContent = data.choices[0].message.content
      if (!cliStreaming) emitVisible(fullContent)
      if (!cliStreaming && fullContent && typeof $ !== 'undefined') {
        $('agent:token:usage', { usage: { completion_tokens: fullContent.length }, model: chainModel, provider: slot.provider, sessionId })
      }
      if (data.choices?.[0]?.message?.tool_calls?.length) pendingVisibleText = ''
      else flushVisible()
      return stampModel(data, { model: chainModel, provider: slot.provider })
    } catch (e) {
      const disposition = cliFailureDisposition(e)
      const state = reportSlotFailure(slot.id, e.message, disposition)
      // Cota é uma troca operacional esperada: o slot fica em cooldown e o
      // próximo assume sem emitir um falso erro terminal/proativo ao usuário.
      // Desabilitações permanentes continuam usando a notificação existente.
      if (state.disabled && !state.disabled_until) notifySlotDisabled(slot, disposition.reason).catch(() => { })
      throw e
    }
  }

  // Anthropic direta: a Messages API tem seu próprio formato de streaming
  // SSE (não usado pelo loop principal do agente hoje — agentLoop chama
  // callLLM, não callLLMStream). Pra não deixar esse caminho quebrado,
  // fazemos a chamada não-streaming e emitimos o texto completo de uma vez,
  // mesmo padrão já usado acima pros providers "modo cli".
  if (isAnthropicProvider(slot.provider)) {
    let failureReported = false
    try {
      const anthropicBody = buildAnthropicBody({
        model: chainModel, system, messages, tools,
        maxTokens: requestMaxTokens, temperature: config.llm?.temperature,
      })
      const res = await fetchWithRetry(slot.url, {
        method: 'POST',
        headers: getAnthropicHeaders(slot),
        body: JSON.stringify(anthropicBody),
        signal: abortSignal ?? undefined,
      }, slot.retry)
      if (!res.ok) {
        const text = await res.text()
        const disposition = httpFailureDisposition(res)
        const state = reportSlotFailure(slot.id, `HTTP ${res.status}: ${text}`, disposition)
        failureReported = true
        if (state.disabled && !state.disabled_until) notifySlotDisabled(slot, disposition.reason).catch(() => { })
        throw new Error(`[${slot.poolName}] HTTP ${res.status}: ${text}`)
      }
      const data = anthropicResponseToOpenAIShape(await res.json())
      reportSlotSuccess(slot.id)
      const fullContent = data.choices[0].message.content
      emitVisible(fullContent)
      if (data.usage && typeof $ !== 'undefined') {
        $('agent:token:usage', { usage: data.usage, model: chainModel, provider: slot.provider, sessionId })
      }
      if (data.choices?.[0]?.message?.tool_calls?.length) pendingVisibleText = ''
      else flushVisible()
      return stampModel(data, { model: chainModel, provider: slot.provider })
    } catch (e) {
      if (e.name === 'AbortError') throw e
      if (!failureReported) reportSlotFailure(slot.id, e.message)
      throw e
    }
  }

  // Maritaca: a API do chat web streama via SSE de texto puro com máquina de
  // estados (reasoning → resposta), consumida dentro de runMaritacaTurn. Aqui
  // repassamos onToken (deltas da resposta visível) E onProgress (deltas do
  // raciocínio → {type:'reasoning'}), mesma experiência de streaming dos
  // providers "modo cli". Ver providers/maritaca.js.
  if (isMaritacaProvider(slot.provider)) {
    let failureReported = false
    try {
      const data = await runMaritacaTurn(slot, { chainModel, system, messages, tools, onToken: emitVisible, onProgress, abortSignal })
      reportSlotSuccess(slot.id)
      if (data.choices?.[0]?.message?.tool_calls?.length) pendingVisibleText = ''
      else flushVisible()
      return stampModel(data, { model: chainModel, provider: slot.provider })
    } catch (e) {
      if (e.name === 'AbortError') throw e
      if (FATAL_ERRORS.has(e.status)) {
        const state = reportSlotFailure(slot.id, e.message)
        failureReported = true
        if (state.disabled) notifySlotDisabled(slot).catch(() => { })
      }
      if (!failureReported) reportSlotFailure(slot.id, e.message)
      throw e
    }
  }

  // Ollama local: API nativa (/api/chat), NDJSON com `thinking` em campo
  // separado — raciocínio vai pra onProgress({type:'reasoning'}) e a resposta
  // pra onToken, igual aos "modo cli". Modelos sem function-calling nativo
  // caem no protocolo de tools em texto dentro do adapter, então selecionar
  // qualquer modelo baixado na InputBar continua produzindo um turno válido.
  // Ver providers/ollama.js.
  if (isOllamaProvider(slot.provider)) {
    try {
      const data = await runOllamaTurn(slot, {
        chainModel, system, messages, tools,
        onToken: emitVisible, onProgress, abortSignal,
        maxTokens: requestMaxTokens, temperature: config.llm?.temperature,
        timeoutMs: config.llm?.timeout_ms,
      })
      reportSlotSuccess(slot.id)
      if (data.usage && typeof $ !== 'undefined') {
        $('agent:token:usage', { usage: data.usage, model: chainModel, provider: slot.provider, sessionId })
      }
      if (data.choices?.[0]?.message?.tool_calls?.length) pendingVisibleText = ''
      else flushVisible()
      return stampModel(data, { model: chainModel, provider: slot.provider })
    } catch (e) {
      if (e.name === 'AbortError') throw e
      reportSlotFailure(slot.id, e.message)
      throw e
    }
  }

  if (slot.provider === 'thinkiac-mobile-cloud') {
    const body = buildChatRequest({ model: chainModel, system, messages, tools, maxTokens: requestMaxTokens, temperature: config.llm?.temperature, slot, sessionId })
    const data = await runMobileCloudTurn(chainModel, body)
    reportSlotSuccess(slot.id)
    const text = data.choices?.[0]?.message?.content
    if (text) emitVisible(text)
    return stampModel(data, { model: chainModel, provider: slot.provider })
  }

  const body = buildChatRequest({ model: chainModel, system, messages, tools, stream: true,
    maxTokens: requestMaxTokens, temperature: config.llm?.temperature, slot, sessionId,
    openrouter: config.llm?.openrouter,
    contextLimit: bagContextLimit(config, slot, chainModel, resolution?.selected),
    onBudget: budget => $('agent:bag:budget', { sessionId, model: chainModel, provider: slot.provider, ...budget }),
  })

  const res = await fetchWithRetry(slot.url, {
    method: 'POST',
    headers: slot.headers,
    body: JSON.stringify(body),
    signal: abortSignal ?? undefined,
  }, slot.retry)

  if (!res.ok) {
    const text = await res.text()
    const disposition = httpFailureDisposition(res)
    const state = reportSlotFailure(slot.id, `HTTP ${res.status}: ${text}`, disposition)
    if (state.disabled && !state.disabled_until) notifySlotDisabled(slot, disposition.reason).catch(() => { })
    throw new Error(`[${slot.poolName}] HTTP ${res.status}: ${text}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fullContent = ''
  let fullReasoning = ''
  const toolCallsAccum = {}  // index → partial tool call

  // Filtra <think>/<thinking> AO VIVO, antes de onToken — ver
  // createThinkTagFilter() acima. Sem isso, provedores que embutem o
  // raciocínio como tag inline em delta.content vazavam ele inteiro na
  // resposta visível (parseResponse só faz esse strip depois que o stream já
  // terminou e os tokens já foram exibidos).
  const thinkFilter = createThinkTagFilter(
    (text) => { fullContent += text; emitVisible(text) },
    (text) => { fullReasoning += text; if (onProgress) onProgress({ type: 'reasoning', text }) }
  )

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    const lines = buffer.split('\n')
    buffer = lines.pop()  // keep incomplete line

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const data = line.slice(6).trim()
      if (data === '[DONE]') break

      let chunk
      try { chunk = JSON.parse(data) } catch { continue }

      // An upstream can only discover a generation failure after SSE headers
      // were sent. OpenAI-compatible gateways report that as an error frame;
      // treating it as a chunk without `delta` silently converted the failure
      // into a successful empty assistant response.
      if (chunk?.error) {
        const message = typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error.message || 'O provider encerrou o stream com erro.'
        const error = new Error(message)
        error.code = chunk.error.code || chunk.error.type || 'stream_error'
        void reader.cancel().catch(() => {})
        throw error
      }

      const antigravityProgress = chunk.antigravity_progress
      if (antigravityProgress?.type === 'tool' || antigravityProgress?.type === 'subagent') {
        const action = antigravityProgress.type === 'tool' ? 'Executando ferramenta' : 'Executando subagente'
        const name = typeof antigravityProgress.name === 'string' ? antigravityProgress.name : ''
        onProgress?.({ type: 'tool-step', name: name ? `${action} · ${name}` : action })
      }

      const delta = chunk.choices?.[0]?.delta
      if (!delta) continue

      // Text content streaming (com strip de <think> ao vivo)
      if (delta.content) thinkFilter.push(delta.content)

      // reasoning_content: DeepSeek/Qwen e compatíveis que já separam o
      // raciocínio num campo próprio em vez de tag inline (mesmo padrão já
      // tratado em llm2.js pro caminho multimodal).
      if (delta.reasoning_content) {
        fullReasoning += delta.reasoning_content
        if (onProgress) onProgress({ type: 'reasoning', text: delta.reasoning_content })
      }

      // Tool calls streaming (delta acumulativo)
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index
          if (!toolCallsAccum[idx]) {
            toolCallsAccum[idx] = { id: tc.id || `call_${idx}`, function: { name: '', arguments: '' } }
          }
          if (tc.id) toolCallsAccum[idx].id = tc.id
          if (tc.function?.name) toolCallsAccum[idx].function.name += tc.function.name
          if (tc.function?.arguments) toolCallsAccum[idx].function.arguments += tc.function.arguments
        }
      }
    }
  }
  thinkFilter.end()

  reportSlotSuccess(slot.id)

  // Reconstroi tool_calls no formato esperado por parseResponse
  const toolCalls = Object.values(toolCallsAccum)
  const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop'

  if (toolCalls.length === 0) flushVisible()

  if (fullContent && typeof $ !== 'undefined') {
    $('agent:token:usage', { usage: { completion_tokens: fullContent.length }, model: chainModel, provider: slot.provider, sessionId })
  }

  return stampModel({
    choices: [{
      message: {
        content: fullContent,
        reasoning_content: fullReasoning || undefined,
        tool_calls: toolCalls.length > 0 ? toolCalls.map(tc => ({ ...tc, type: 'function' })) : undefined,
      },
      finish_reason: finishReason,
    }],
    model: chainModel,
  }, { model: chainModel, provider: slot.provider })
  } // fim attemptStreamSlot
}

// ── Fallback helpers (compartilhados por callLLM/callLLMStream) ─────────────────

/**
 * Ordena os slots pra tentar na sequência que o usuário espera quando um
 * provider falha: a conta atual, depois AS OUTRAS CONTAS DO MESMO PROVIDER
 * (ex.: pool claude-cli com N logins), e só então escala pra outros modelos
 * base (demais slots do pool do propósito e, por fim, o conjunto completo).
 * Sem duplicar slots (dedupe por id).
 */
export function orderSlotsForFallback(allSlots, usableSlots, primary, { strictScope = false, blockedIds = new Set() } = {}) {
  const seen = new Set()
  const order = []
  const add = (s) => {
    if (s && !blockedIds.has(s.id) && !seen.has(s.id)) {
      seen.add(s.id)
      order.push(s)
    }
  }
  add(primary)                                                          // conta atual
  for (const s of usableSlots) if (s.provider === primary.provider) add(s) // outras contas do mesmo provider
  for (const s of usableSlots) add(s)                                    // resto do pool do propósito
  if (!strictScope) {
    for (const s of allSlots) add(s)                                     // escala pra outros modelos base
  }
  return order
}

/** Trocar de slot só é seguro antes de cancelamento ou qualquer efeito do turno. */
export function canFailoverAfter(error) {
  return error?.name !== 'AbortError' && !error?.noRetry
}

/**
 * Resolve o teto de saída da requisição. Em pools free, `tpm` é também o
 * maior orçamento que uma única chamada pode pedir sem ser rejeitada antes
 * da geração. O menor teto declarado sempre vence.
 */
export function resolveRequestMaxTokens(config, selectedAccess = null, estimatedInputTokens = 0) {
  const configured = Number(config?.llm?.max_tokens)
  const maxOutput = Number(selectedAccess?.capabilities?.maxOutputTokens)
  const tpm = Number(selectedAccess?.metadata?.limits?.tpm)
  const tpmOutputBudget = Number.isFinite(tpm) && tpm > 0
    ? Math.max(1, tpm - Math.max(0, Number(estimatedInputTokens) || 0))
    : null
  const ceilings = [configured, maxOutput, tpmOutputBudget].filter(value => Number.isFinite(value) && value > 0)
  return ceilings.length ? Math.floor(Math.min(...ceilings)) : null
}

/** Estimativa conservadora para reservar o pedaço do TPM gasto pelo prompt. */
export function estimateRequestInputTokens({ system = '', messages = [], tools = [] } = {}) {
  let chars = String(system).length
  try { chars += JSON.stringify(messages ?? []).length } catch { chars += String(messages).length }
  try { chars += JSON.stringify(tools ?? []).length } catch { chars += String(tools).length }
  // 3,5 chars/token cobre texto pt/en misturado com JSON; 32 tokens reservam
  // os marcadores de role e o framing do protocolo do provider.
  return Math.ceil(chars / 3.5) + 32
}

/**
 * Converte a última falha de provider numa Error limpa pro usuário. O detalhe
 * cru (ex.: "[cli:claude] saiu com código 1" + stderr do binário) fica só no
 * log do servidor — NUNCA sobe pra UI (routes/chat.js emite `err.message`).
 * O erro original vai preservado em `.cause` pra debugging programático.
 */
export function sanitizeProviderError(err) {
  const detail = err?.message || String(err ?? 'desconhecido')
  console.warn(`[llm] Todos os slots/modelos falharam — último erro: ${detail}`)
  if (err?.stderr) console.warn(`[llm] stderr do provider: ${err.stderr}`)
  const clean = new Error(
    'Não consegui gerar uma resposta agora — todas as contas e modelos disponíveis falharam. Tente novamente em instantes.'
  )
  clean.cause = err
  clean.sanitized = true
  return clean
}

/** Erro seguro e específico para um override manual que não fez failover. */
export function sanitizePinnedProviderError(err, { model, poolName } = {}) {
  const detail = err?.message || String(err ?? 'desconhecido')
  console.warn(`[llm] Override ${model ?? 'desconhecido'}@${poolName ?? 'desconhecido'} falhou: ${detail}`)
  const isDeviceLocal = poolName === 'thinkiac-mobile-local'
  const clean = new Error(
    `O modelo selecionado "${model ?? 'desconhecido'}" falhou no pool "${poolName ?? 'desconhecido'}"; ` +
    (isDeviceLocal
      ? 'não troquei automaticamente para outro provider. Verifique se o modelo foi baixado e se o Runtime local está online.'
      : 'não troquei automaticamente para outro provider. Verifique a chave, a cota e a disponibilidade desse pool.')
  )
  if (poolName === 'codex-engineer' && err) {
    const message = sanitizeBagValue(detail
      .replace(/(["']?(?:authorization|cookie|password|secret|[\w-]*token|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;}]+)/gi, '$1[REDACTED]'))
      .slice(0, 4000)
    const diagnostic = JSON.stringify({
      message,
      code: typeof err.code === 'number' ? err.code : undefined,
      failureKind: err.failureKind,
    }, null, 2).replaceAll('\x60', '\\u0060').replaceAll('<', '\\u003c')
    clean.message += '\n\n\x60\x60\x60json\n' + diagnostic + '\n\x60\x60\x60'
  }
  clean.cause = err
  clean.sanitized = true
  clean.pinned = true
  return clean
}

// ── callLLM ──────────────────────────────────────────────────────────────────

/**
 * Executa uma chamada chat-completion roteando pelo próximo slot disponível.
 *
 * Em caso de erro fatal (4xx acima), o slot é penalizado e a chamada
 * é automaticamente refeita no próximo slot (até MAX_RETRIES tentativas).
 *
 * @param {{
 *   system:   string,
 *   messages: { role: string, content: any }[],
 *   tools?:   object[],
 *   model?:   string | null
 * }} opts
 * @returns {Promise<object>}  Resposta raw da API (formato OpenAI-compatible)
 */
export async function callLLM({ system, messages, tools = [], model = null, requirements = null, abortSignal = null, sessionId = null, strictTools = false, cwd = null, cliOpts = null }) {
  messages = normalizeToolOrder(messages)
  const config = getConfig()
  let allSlots = buildSlots(config).filter(slot => !cliOpts?.requireGovernedTools || slot.mode !== 'cli')
  let slots = allSlots

  const resolution = !model ? await resolveGlobalModelFresh(requirements ?? { requires: { modalities: ['text:input'], ...(tools.length ? { tools: true } : {}) } }) : null
  const resolvedPoolName = resolution?.selected?.metadata?.poolName ?? null
  const explicitOverride = resolution?.source === 'override'
  const requestMaxTokens = resolveRequestMaxTokens(
    config,
    resolution?.selected,
    estimateRequestInputTokens({ system, messages, tools }),
  )
  if (resolution && !resolution.ok) throw new Error(`Nenhum modelo compatível: ${resolution.code}`)
  if (resolution?.selected) {
    model = resolution.selected.model
    const selectedSlots = slots.filter(slot => slot.poolName === resolution.selected.metadata?.poolName)
    if (selectedSlots.length) slots = selectedSlots
  }

  if (!slots.length) {
    throw new Error(
      'Nenhum pool LLM ativo. Configure llm.pools em agent.config.json.'
    )
  }

  // ── Tool-calling ESTRITO ───────────────────────────────────────────────────
  // Slots "modo cli" com MCP nativo (claude-cli/codex-cli) descartam a lista de
  // tools da chamada e resolvem tool-calling dentro do subprocesso, contra o
  // catálogo MCP INTEIRO (ver promptTools em _runCliSlotInner). Para quem passou
  // uma seleção explícita isso é errado duas vezes: a seleção é ignorada e o
  // custo vira o catálogo completo (~50k tokens) por chamada.
  //
  // Com strictTools, esses slots saem do pool: a chamada vai por API direta,
  // onde `tools` é de fato o que o modelo enxerga. Sem nenhum slot capaz, erra
  // alto — degradar em silêncio pro catálogo completo é justamente o bug.
  if (strictTools) {
    const direct = allSlots.filter(s => !discardsToolList(s, cliOpts))
    if (!direct.length) {
      throw new Error(
        'strictTools: nenhum pool LLM consegue respeitar o catálogo explícito desta chamada.'
      )
    }
    allSlots = direct
    slots = slots.filter(s => direct.includes(s))
  }

  let usableSlots = slots
  const elmChain = model ? [model] : []

  // Tenta primeiro o pool selecionado pelo catálogo
  // pra 'development'). Se esse pool restrito se esgotar
  // de verdade (todas as tentativas falharam — não é o caso de "nenhum slot
  // bateu o filtro", que já cai pro full set acima em `usableSlots = slots`),
  // escalona pro conjunto COMPLETO de slots. É assim que o fallback pra
  // OpenRouter/DeepSeek acontece quando as contas/keys da Anthropic ficam
  // sem crédito/cota — sem isso, o retry ficaria preso só nos slots
  // anthropic mesmo depois deles se esgotarem, e nunca chegaria no resto.
  try {
    return await attemptPool(usableSlots)
  } catch (narrowError) {
    if (abortSignal?.aborted) throw narrowError
    if (!canFailoverAfter(narrowError)) throw narrowError
    if (explicitOverride) {
      throw sanitizePinnedProviderError(narrowError, { model, poolName: resolvedPoolName })
    }
    if (usableSlots === allSlots) throw narrowError
    return await attemptPool(allSlots)
  }

  async function attemptPool(pool) {
  const maxRetries = Math.min(pool.length, 5)
  let lastError = null

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const slot = getNextSlot(pool)
    const routedModel = resolvedPoolName && slot.poolName !== resolvedPoolName ? null : model

    // Resolve cadeia de modelos: modelo resolvido/override > modelo do slot > default.
    const rawChain = routedModel
      ? [routedModel]
      : [slot.model ?? getDefaultModel()]
    // ELM ('ada-thin', …) é um MODEL de fachada: expande na pool de membros reais
    // (ver elm.js). Vale tanto pra `model` explícito quanto pra cadeia resolvida
    // que aponte pra um ELM. `chainFromElm` faz a chain expandida ser tratada
    // como implícita no filtro de formato por slot abaixo, mesmo com `model` setado.
    const chainFromElm = chainHasElm(rawChain, config)
    let modelChain = expandModelChain(rawChain, config)

    // Slots "modo cli" ignoram o parâmetro de modelo (buildArgs do claude-cli
    // não repassa --model; ollama usa slot.model direto) — iterar a chain
    // inteira só repetiria a MESMA chamada N vezes, e N falhas idênticas
    // desabilitariam o slot (MAX_FAILURES=3) numa única invocação. Colapsa
    // pra 1 tentativa: o modelo preferido do slot, ou o 1º da chain. Maritaca
    // entra na mesma regra — é um endpoint fixo (sabia-4-thinking), não aceita
    // troca real de modelo, e cada tentativa custa 2 requests HTTP.
    if (slot.provider === 'codex-cli') {
      // Codex nunca recebe um ID de modelo do OpenRouter (ver nota em
      // callLLMStream): só o modelo explícito do pool, senão null → o binário
      // codex usa o default dele. [slot.model] (mesmo null) garante 1 iteração
      // do loop; buildArgs pula o --model quando o model é null/undefined.
      modelChain = [slot.model]
    } else if (slot.mode === 'cli' || isMaritacaProvider(slot.provider)) {
      modelChain = [slot.model ?? modelChain[0]]
    } else if (!routedModel || chainFromElm) {
      // Formato de ID de modelo é incompatível entre providers: a API direta
      // da Anthropic usa IDs "bare" (claude-opus-4-8), enquanto os providers
      // OpenAI-compatible (openrouter/thinkiac/generic) usam IDs vendor-
      // prefixados (anthropic/claude-sonnet-4.5). Uma cadeia mista
      // (ex.: development) gastaria uma tentativa 404 garantida em cada slot
      // do formato "errado" — filtra o que não pode funcionar neste slot.
      // Só em chains implícitas: `model` explícito do chamador é respeitado.
      modelChain = slot.provider === 'anthropic'
        ? modelChain.filter(m => !m.includes('/'))
        : modelChain.filter(m => !/^claude-/.test(m))
      if (!modelChain.length) modelChain = [slot.model ?? getDefaultModel()]
    }

    // Tenta cada modelo na cadeia dentro do mesmo slot
    let slotSucceeded = false
    for (const chainModel of modelChain) {
      let failureReported = false
      const releaseSlot = await acquireSlotLease(slot, abortSignal)

      try {
        let data

        if (slot.mode === 'cli') {
          // Providers "modo cli" (claude-cli, ollama-cli): sem HTTP, sem
          // status code — tool_calls são emulados via convenção de texto
          // (ver buildCliToolsPreamble/extractCliToolCalls acima), exceto
          // quando MCP nativo resolve tudo dentro do subprocesso.
          data = await runCliSlot(slot, chainModel, { system, messages, tools, sessionId, cwd, abortSignal, cliOpts })
        } else if (isAnthropicProvider(slot.provider)) {
          // Messages API nativa da Anthropic — corpo/headers/resposta com
          // shape diferente do OpenAI-chat-completions; convertido pro
          // mesmo formato interno em providers/anthropic.js, então o resto
          // do pipeline (parseResponse etc.) não precisa saber a diferença.
          const anthropicBody = buildAnthropicBody({
            model: chainModel,
            system,
            messages,
            tools,
            maxTokens: requestMaxTokens,
            temperature: config.llm?.temperature,
          })

          const res = await fetchWithRetry(slot.url, {
            method: 'POST',
            headers: getAnthropicHeaders(slot),
            body: JSON.stringify(anthropicBody),
            signal: abortSignal ?? undefined,
          }, slot.retry)

          if (FATAL_ERRORS.has(res.status) || res.status === 429) {
            const text = await res.text()
            const state = reportSlotFailure(slot.id, `HTTP ${res.status}: ${text}`, httpFailureDisposition(res))
            failureReported = true
            if (state.disabled && !state.disabled_until) notifySlotDisabled(slot).catch(() => { })
            lastError = new Error(`[${slot.poolName}] HTTP ${res.status}: ${text}`)
            break // slot quebrou (ex.: plano/crédito Anthropic esgotado) — tenta próximo slot
          }

          if (!res.ok) {
            throw new Error(`[${slot.poolName}] HTTP ${res.status}: ${await res.text()}`)
          }

          data = anthropicResponseToOpenAIShape(await res.json())
        } else if (isMaritacaProvider(slot.provider)) {
          // API do chat web do Maritaca (2 requests HTTP — create+message —
          // encapsulados em runMaritacaTurn, ver providers/maritaca.js). Uma
          // falha em qualquer uma das 2 chamadas já vem com `.status` anexado
          // no Error, tratada aqui igual aos outros providers HTTP: erro fatal
          // quebra o slot inteiro (break), não só o modelo atual.
          try {
            data = await runMaritacaTurn(slot, { chainModel, system, messages, tools, abortSignal })
          } catch (e) {
            if (FATAL_ERRORS.has(e.status)) {
              const state = reportSlotFailure(slot.id, e.message)
              failureReported = true
              if (state.disabled) notifySlotDisabled(slot).catch(() => { })
              lastError = e
              break
            }
            throw e
          }
        } else if (isOllamaProvider(slot.provider)) {
          // Daemon local via API nativa (mesmo adapter do caminho streaming —
          // ver providers/ollama.js). Sem callbacks o turno só não emite deltas;
          // `usage` vem dos contadores do próprio ollama.
          data = await runOllamaTurn(slot, {
            chainModel, system, messages, tools, abortSignal,
            maxTokens: requestMaxTokens, temperature: config.llm?.temperature,
            timeoutMs: config.llm?.timeout_ms,
          })
        } else if (slot.provider === 'thinkiac-mobile-cloud') {
          const body = buildChatRequest({ model: chainModel, system, messages, tools,
            maxTokens: requestMaxTokens, temperature: config.llm?.temperature, slot, sessionId })
          data = await runMobileCloudTurn(chainModel, body)
        } else {
          const body = buildChatRequest({ model: chainModel, system, messages, tools,
            maxTokens: requestMaxTokens, temperature: config.llm?.temperature, slot, sessionId,
            openrouter: config.llm?.openrouter,
            contextLimit: bagContextLimit(config, slot, chainModel, resolution?.selected),
            onBudget: budget => $('agent:bag:budget', { sessionId, model: chainModel, provider: slot.provider, ...budget }),
          })

          const res = await fetchWithRetry(slot.url, {
            method: 'POST',
            headers: slot.headers,
            body: JSON.stringify(body),
            signal: abortSignal ?? undefined,
          }, slot.retry)

          if (FATAL_ERRORS.has(res.status) || res.status === 429) {
            const text = await res.text()
            const state = reportSlotFailure(slot.id, `HTTP ${res.status}: ${text}`, httpFailureDisposition(res))
            failureReported = true
            if (state.disabled && !state.disabled_until) notifySlotDisabled(slot).catch(() => { })
            lastError = new Error(`[${slot.poolName}] HTTP ${res.status}: ${text}`)
            break // slot quebrou, tenta próximo slot por completo
          }

          if (!res.ok) {
            throw new Error(`[${slot.poolName}] HTTP ${res.status}: ${await res.text()}`)
          }

          data = await res.json()
        }

        reportSlotSuccess(slot.id)

        if (data.usage && typeof $ !== 'undefined') {
          $('agent:token:usage', { usage: data.usage, model: chainModel, provider: slot.provider, sessionId })
          /**
           * "usage": {
           *   "prompt_tokens": 50,
           *   "completion_tokens": 120,
           *   "total_tokens": 170
           * }
           */
        }

        return stampModel(data, { model: chainModel, provider: slot.provider })

      } catch (e) {
        if (abortSignal?.aborted || e.name === 'AbortError' || e.noRetry) throw e
        lastError = e
        if (!failureReported) {
          // A classificação textual cobre a saída dos CLIs. Providers HTTP
          // já têm política própria por status acima e não devem mudar por
          // uma mensagem incidental que contenha "usage limit".
          const disposition = slot.mode === 'cli'
            ? cliFailureDisposition(e)
            : { reason: null, forceDisable: false, cooldownMs: 0 }
          const state = reportSlotFailure(slot.id, e.message, disposition)
          if (slot.mode === 'cli' && state.disabled && !state.disabled_until) {
            notifySlotDisabled(slot, disposition.reason).catch(() => { })
          }
        }
        // Continua para o próximo modelo na cadeia
      } finally {
        releaseSlot()
      }
    }

    if (slotSucceeded) break
  }

  throw sanitizeProviderError(lastError)
  } // fim attemptPool
}

// ── getEmbedding ──────────────────────────────────────────────────────────────

/**
 * Gera embedding vetorial para um texto.
 * Usa o próximo slot ativo (mesma seleção round-robin do callLLM).
 *
 * @param   {string} text
 * @returns {Promise<number[]>}
 */
export async function getEmbedding(text) {
  /**
   * @register_hook llm:embed
   */
  const config = getConfig()
  // Providers "modo cli" (claude-cli, ollama-cli) e Anthropic direta (a
  // Messages API não expõe endpoint de embeddings) não entram na rotação.
  // O ollama entra SÓ se o modelo de embedding estiver de fato baixado: o
  // daemon serve /v1/embeddings mesmo sem o modelo e responde 404 na hora da
  // chamada, então um pool local habilitado sem `ollama pull nomic-embed-text`
  // derrubaria uma em cada N embeddings por round-robin.
  const slots = buildSlots(config).filter(s =>
    s.mode !== 'cli' && !isAnthropicProvider(s.provider) && !isMaritacaProvider(s.provider) &&
    (!isOllamaProvider(s.provider) || ollamaHasModel(s.baseUrl, s.embedModel)))

  if (!slots.length) {
    throw new Error(
      'Nenhum pool HTTP configurado para embeddings (providers "modo cli" e Anthropic não suportam embeddings).'
    )
  }

  const slot = getNextSlot(slots)
  const embedModel = slot.embedModel ?? getEmbedModel()

  const res = await fetch(slot.embedUrl, {
    method: 'POST',
    headers: slot.headers,
    body: JSON.stringify({ model: embedModel, input: text }),
  })

  if (!res.ok) {
    throw new Error(`Embedding [${slot.poolName}] ${res.status}: ${await res.text()}`)
  }

  return (await res.json()).data[0].embedding
}

// ── Response parsers ──────────────────────────────────────────────────────────

export function parseResponse(r) {
  // Quem realmente respondeu: com pool, chain de fallback e ELM, o modelo
  // efetivo só é conhecido aqui dentro — a UI precisa dele para identificar
  // cada resposta, então viaja carimbado na própria resposta (ver stampModel).
  const msg = r.choices?.[0]?.message ?? {}
  let rawContent = msg.content ?? ''

  // ── Extração de Chain-of-Thought (CoT) ──────────────────────────────────
  let cot = null
  let visibleContent = rawContent

  const thinkMatch = rawContent.match(/<(?:think|thinking|thought)>([\s\S]*?)<\/(?:think|thinking|thought)>/i)
  if (thinkMatch) {
    cot = thinkMatch[1].trim()
    visibleContent = rawContent.replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '').trim()
  }

  return {
    stop_reason: r.choices?.[0]?.finish_reason ?? 'stop',
    model: r._model ?? null,
    provider: r._provider ?? null,
    text: visibleContent,
    reasoning: msg.reasoning_content ?? msg.reasoning ?? null,
    cot,
    cot_parsed: cot ? parseCoTBlock(cot) : null,
    tool_calls: (msg.tool_calls ?? []).map(tc => {
      let parsedInput = {}
      try {
        parsedInput = JSON.parse(tc.function.arguments ?? '{}')
      } catch (e) {
        console.warn(`[LLM] Tool call "${tc.function.name}" arguments contém JSON inválido: ${e.message}. Usando fallback.`)
        parsedInput = { _raw: tc.function.arguments, _error: e.message }
      }
      return {
        id: tc.id,
        name: tc.function.name,
        input: parsedInput,
      }
    }),
  }
}

function parseCoTBlock(cotText) {
  const result = {
    objetivo: null,
    hipotese: null,
    acao: null,
    alternativas: null,
    confianca: null,
    fallback: null,
  }

  const fieldPatterns = {
    objetivo: /objetivo[:：]\s*(.+?)(?=\n|$)/i,
    hipotese: /hipotese[:：]\s*(.+?)(?=\n|$)/i,
    acao: /acao[:：]\s*(.+?)(?=\n|$)/i,
    alternativas: /alternativas[:：]\s*(.+?)(?=\n|$)/i,
    confianca: /confianca[:：]\s*(\d+)/i,
    fallback: /fallback[:：]\s*(.+?)(?=\n|$)/i,
  }

  for (const [key, pattern] of Object.entries(fieldPatterns)) {
    const match = cotText.match(pattern)
    if (match) {
      result[key] = key === 'confianca' ? parseInt(match[1], 10) : match[1].trim()
    }
  }

  return result
}

// ─── Normalização de ordem tool_calls ↔ tool responses ──────────────────────
// Providers estritos (OpenAI & cia) devolvem 400 se um assistant com
// tool_calls não for seguido por exatamente UMA mensagem role:'tool' por
// tool_call_id, na ordem das calls — ou se existir role:'tool' órfã. Aplicado
// como última linha de defesa em callLLM/callLLMStream para que TODOS os
// callers (agent loop, hooks llm:call, packages) mandem histórico válido em
// qualquer provider. Faltou resultado? Sintetiza placeholder em vez de
// derrubar o bloco (preserva contexto e mantém a request válida).
export function normalizeToolOrder(messages) {
  if (!Array.isArray(messages)) return messages
  const out = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const seen = new Set()
      const calls = msg.tool_calls.filter(tc => tc?.id && !seen.has(tc.id) && seen.add(tc.id))
      const { tool_calls, ...rest } = msg
      if (calls.length === 0) { out.push(rest); continue }
      const byId = new Map()
      let j = i + 1
      while (j < messages.length && messages[j]?.role === 'tool') {
        const t = messages[j]
        if (seen.has(t.tool_call_id) && !byId.has(t.tool_call_id)) byId.set(t.tool_call_id, t)
        j++
      }
      out.push({ ...rest, tool_calls: calls })
      for (const tc of calls) {
        out.push(byId.get(tc.id) ?? {
          role: 'tool',
          tool_call_id: tc.id,
          content: '[tool result indisponível — execução interrompida antes do resultado]',
        })
      }
      i = j - 1
      continue
    }
    if (msg?.role === 'tool') continue // órfã: sem assistant com a call correspondente antes
    out.push(msg)
  }
  return out
}

export function buildAssistantMessage(r) {
  const m = r.choices?.[0]?.message ?? {}
  return {
    ...m,
    content: m.content ?? '',
    reasoning_content: m.reasoning_content ?? m.reasoning ?? undefined,
    // Persistido junto da mensagem para o identificador de modelo sobreviver
    // ao reload do histórico, não só ao turno ao vivo.
    model: r._model ?? undefined,
    provider: r._provider ?? undefined,
  }
}

export function buildToolResultMessage(id, content, is_error = false) {
  const t = serializeToolResult(content)
  return { role: 'tool', tool_call_id: id, content: is_error ? `ERROR: ${t}` : t }
}

// apps/thinkiac/packages/agent/hooks/llm.js
//
// Expõe a LLM configurada da Agent para outros packages via:
//
//   1. Evento:  dispatchEvent('llm:call', { prompt, system?, messages?, model? })
//   2. Tool:    run_runtime_tool({ package: 'agent', tool: 'call_llm', args: { prompt } })
//
// Outros packages NÃO precisam conhecer o provider, api_key ou modelo —
// tudo é resolvido pelo pool ativo de agent.config.json.

// ─── Tool: call_llm ──────────────────────────────────────────────────────────
//
// Disponível nativamente em qualquer agente Agent via:
//   run_runtime_tool({ package: 'agent', tool: 'call_llm', args: { prompt: '...' } })
//
// Ou em outros packages JS via dispatchEvent (acima).

export async function callLlm(payload) {
  /**
   * @register_tool call_llm
   * @description Chama a LLM configurada da Agent (provider/model do agent.config.json). Use para geração de texto, sumarização, classificação, extração etc. sem precisar configurar provider ou api_key.
   * @param {string?} prompt - Prompt simples (atalho para mensagem única de usuário)
   * @param {string?} system - System prompt (padrão: assistente genérico)
   * @param {string?} model - Override do modelo (padrão: usa pool ativo do config)
   * @param {object?} requirements - Contrato de capacidades, preferências e política.
   */
  const {
    prompt = null,
    system = 'You are a helpful assistant.',
    model = null,
    requirements = null,
  } = payload ?? {}

  if (!prompt) throw new Error('`prompt` é obrigatório')

  const response = await callLLM({
    system,
    messages: [{ role: 'user', content: prompt }],
    tools: [],
    model,
    requirements,
  })

  const parsed = parseResponse(response)

  return {
    success: true,
    text: parsed.text,
    model: response.model ?? null,
  }
}

// ─── Tool: call_llm_agent ────────────────────────────────────────────────────
//
// Rota CRUA de tool-calling: manda o prompt direto pro modelo com EXATAMENTE as
// tools pedidas, sem passar pelo harness do Claude Code.
//
// Por que existe: o caminho normal (runAgentTask do lógos → llm:call) filtra as
// tools corretamente no lógos e depois perde o filtro no slot CLI, que sobe o
// servidor MCP inteiro (342 tools, ~50k tokens) e ignora a seleção. E `call_llm`
// não serve de alternativa: força `tools: []`, ou seja, não faz tool-calling.
//
// Aqui: `tool_names` é a lista final e literal. Vazia = NENHUMA tool (default
// seguro — nada de ganhar o catálogo inteiro por omissão). A saída de cada tool
// é truncada antes de voltar pro histórico, senão uma resposta grande é
// reenviada a cada passo seguinte (custo quadrático).
const AGENT_MAX_STEPS = 6
const AGENT_MAX_TOOL_RESULT = 4000

// ── Structured output na rota crua ──────────────────────────────────────────
//
// O `runAgentTask` do lógos aceita `outputSchema` e devolve `output` já
// parseado. Enquanto a rota crua não fazia o mesmo, o nó `agent` do Flows
// desviava pro runAgent sempre que o flow pedia JSON — e aí caía no slot CLI,
// que troca as tools selecionadas pelo catálogo MCP inteiro. Ou seja: pedir
// structured output custava ~50k tokens de catálogo por chamada. Aqui a rota
// crua fecha essa lacuna mantendo o MESMO contrato de retorno (`output`).

/**
 * Extrai o primeiro objeto/array JSON de uma resposta de modelo.
 *
 * Modelo respondendo JSON quase sempre erra a moldura, não o conteúdo: envolve
 * em ```json, ou escreve "Aqui está:" antes. Rejeitar isso desperdiçaria uma
 * resposta boa, então varremos da primeira chave até o fechamento equilibrado.
 *
 * @param   {string} text
 * @returns {object|array|null} null = não havia JSON na resposta
 */
function extractJsonBlock(text) {
  const blob = String(text || '')
  const fenced = blob.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidates = fenced ? [fenced[1], blob] : [blob]

  for (const raw of candidates) {
    const src = raw.trim()
    const start = src.search(/[{[]/)
    if (start === -1) continue

    // Contagem equilibrada respeitando strings: um `}` dentro de "a}b" não fecha
    // nada, e cortar ali produziria JSON inválido a partir de texto válido.
    const open = src[start]
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inStr = false
    let escaped = false
    for (let i = start; i < src.length; i++) {
      const ch = src[i]
      if (inStr) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === open) depth++
      else if (ch === close && --depth === 0) {
        try { return JSON.parse(src.slice(start, i + 1)) } catch { break }
      }
    }
  }
  return null
}

/**
 * Validação rasa contra o schema: tipo do topo e chaves `required` presentes.
 *
 * De propósito não é um validador de JSON Schema completo — o objetivo aqui é
 * decidir "vale a pena mandar o modelo tentar de novo?", e as falhas reais
 * observadas são estruturais (devolveu prosa, faltou um campo). Validação
 * profunda pediria uma dependência nova para pegar casos que o consumidor
 * (packages/tasks, deep-research) já checa por conta.
 *
 * @returns {string|null} mensagem do problema, ou null se passou
 */
function schemaMismatch(value, schema) {
  const want = schema?.type
  if (want === 'array' && !Array.isArray(value)) return 'esperado um array JSON no topo'
  if (want === 'object' || !want) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'esperado um objeto JSON no topo'
  }
  const required = Array.isArray(schema?.required) ? schema.required : []
  const missing = required.filter(k => value?.[k] === undefined)
  return missing.length ? `faltam os campos obrigatórios: ${missing.join(', ')}` : null
}

/** Instrução de formato anexada ao system quando há `output_schema`. */
function schemaInstruction(schema) {
  return '\n\nResponda SOMENTE com um JSON válido que satisfaça este JSON Schema, ' +
    'sem prosa e sem cercas de código:\n' + JSON.stringify(schema)
}

export async function callLlmAgent(payload, context) {
  /**
   * @register_tool call_llm_agent
   * @description Loop de agente CRU: chama a LLM com exatamente as tools listadas em `tool_names` (sem o catálogo MCP inteiro do Claude Code) e executa as tools que o modelo pedir. Lista vazia = nenhuma tool, só geração de texto. Use quando quiser controlar precisamente o que o agente enxerga — e o quanto custa.
   * @param {string} prompt - Objetivo/pergunta para o agente
   * @param {string?} system - System prompt (padrão: assistente genérico)
   * @param {string[]?} tool_names - Nomes EXATOS das tools liberadas. Vazio/omitido = nenhuma tool.
   * @param {string?} model - Override do modelo (padrão: pool ativo do config)
   * @param {object?} requirements - Contrato de capacidades, preferências e política.
   * @param {number?} max_steps - Teto de rodadas de tool-calling (padrão 6)
 * @param {object?} output_schema - JSON Schema da resposta final. Quando presente, o retorno traz `output` já parseado e validado (mesmo contrato do runAgentTask do lógos).
   * @param {object[]?} tool_bindings - Bindings compilados pelo Flow. Campos fixos não são mostrados ao modelo e prevalecem na execução.
   */
  // Identidade vem do CONTEXTO do transporte (bus ctx / sessão MCP), nunca
  // dos args: os args podem ser controlados pelo modelo e não podem assumir
  // a política de outra sessão (ver mcp_context.js). Quem chama por
  // dispatchEvent('tool:call') passa a sessão no 3º argumento.
  return runLlmAgent({ ...payload, sessionId: context?.sessionId ?? null })
}

export async function runLlmAgent(payload, internal = null) {
  const {
    prompt = null,
    system = 'You are a helpful assistant.',
    tool_names = [],
    model = null,
    requirements = null,
    max_steps = AGENT_MAX_STEPS,
    output_schema = null,
    tool_bindings = [],
    sessionId = null,
  } = payload ?? {}

  if (!prompt) throw new Error('`prompt` é obrigatório')

  const schema = output_schema && typeof output_schema === 'object' ? output_schema : null
  const systemPrompt = schema ? `${system}${schemaInstruction(schema)}` : system

  const wanted = Array.isArray(tool_names) ? tool_names.filter(Boolean) : []
  const bindingsByName = new Map((Array.isArray(tool_bindings) ? tool_bindings : []).filter(b => b?.name).map(b => [b.name, b]))
  const maxSteps = Math.min(Math.max(Number(max_steps) || AGENT_MAX_STEPS, 1), 20)

  // Resolve os schemas SÓ das tools pedidas. Import dinâmico: runtime_bridge
  // carrega os pacotes do runtime, que por sua vez importam este módulo.
  let tools = []
  let invoke = null
  if (wanted.length) {
    const bridge = await import('../core/runtime_bridge.js')
    invoke = bridge.invokeRuntimeTool
    const all = await bridge.discoverRuntimeTools()
    const byName = new Map(all.map(t => [t.name, t]))
    const missing = wanted.filter(n => !byName.has(n))
    if (missing.length) throw new Error(`tools inexistentes: ${missing.join(', ')}`)
    // Formato interno de tools do callLLM: {name, description, input_schema}
    // (shape nativo da Anthropic — providers OpenAI-compatible convertem no
    // buildBody, ver body.tools acima). O bridge entrega o schema em `parameters`.
    tools = wanted.map(n => {
      const t = byName.get(n)
      return {
        name: t.name,
        description: t.description || '',
        input_schema: bindingsByName.get(n)?.inputSchemaForModel || t.parameters || { type: 'object', properties: {} },
      }
    })
  }

  const messages = [{ role: 'user', content: prompt }]
  const trace = []
  let repaired = false // já gastamos a rodada de conserto do JSON?

  const executeSelectedTool = async (name, rawArgs, step) => {
    if (!wanted.includes(name)) throw new Error(`tool "${name}" não está liberada para este agente`)
    let args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
    const binding = bindingsByName.get(name)
    if (binding) {
      args = { ...args, ...(binding.fixedArgs || {}) }
      const effectiveSchema = binding.schema
      const missing = (effectiveSchema?.required || []).filter(key => !Object.prototype.hasOwnProperty.call(args, key))
      if (missing.length) throw new Error(`argumentos obrigatórios ausentes: ${missing.join(', ')}`)
      for (const [key, spec] of Object.entries(effectiveSchema?.properties || {})) {
        if (!Object.prototype.hasOwnProperty.call(args, key) || !spec?.type) continue
        const actual = Array.isArray(args[key]) ? 'array' : (args[key] === null ? 'null' : typeof args[key])
        if (actual !== spec.type && !(args[key] === null && spec.nullable)) throw new Error(`argumento "${key}" deve ser ${spec.type}, recebido ${actual}`)
      }
    }
    if (internal?.executeTool) {
      internal.signal?.throwIfAborted()
      const result = await internal.executeTool(name, args)
      trace.push({ step, tool: name })
      return result
    }
    const { getRuntimeExecutionContext } = await import('../core/runtime_execution_context.js')
    const parent = getRuntimeExecutionContext()
    const result = await invoke(null, name, args, parent ? {
      ...parent,
      flowContext: { ...(parent.flowContext || {}), toolBindingNodeId: binding?.id || null },
      authorize: () => parent.authorize?.({ name, input: args, nested: true, toolBindingNodeId: binding?.id || null }),
    } : { sessionId })
    trace.push({ step, tool: name, bindingId: binding?.id || undefined, aiArgNames: Object.keys(rawArgs || {}), fixedArgNames: binding?.fixedArgNames || [] })
    return result
  }

  for (let step = 0; step < maxSteps; step++) {
    // strictTools: exige que a seleção chegue mesmo ao modelo — nunca cai no
    // slot CLI que trocaria estas N tools pelo catálogo inteiro.
    // Para CLI com MCP, a capability efêmera troca o catálogo global por este
    // conjunto exato e executa pelo mesmo contexto autorizado do Flow.
    // A capability is scoped to one model call and carries the parent session
    // into the governed runtime bridge. The MCP subprocess receives only this
    // token; it never falls back to the static MCP credential.
    const turnTools = openTurnTools(payload?.sessionId ?? null, tools, (name, args) => executeSelectedTool(name, args, step))
    let response
    try {
      response = await callLLM({
        system: systemPrompt,
        messages,
        tools,
        model,
        requirements: requirements ?? {
          requires: { modalities: ['text:input'], ...(tools.length ? { tools: true } : {}) },
        },
        strictTools: true,
        abortSignal: internal?.signal ?? null,
        cliOpts: { turnToolsToken: turnTools.token },
      })
    } finally {
      turnTools.close()
    }
    const parsed = parseResponse(response)
    const calls = parsed.tool_calls ?? []

    if (!calls.length) {
      const done = { success: true, text: parsed.text, model: response.model ?? null, steps: step + 1, tools: wanted, trace }
      if (!schema) return done

      const output = extractJsonBlock(parsed.text)
      const problem = output === null ? 'a resposta não continha JSON' : schemaMismatch(output, schema)
      if (!problem) return { ...done, output }

      // Uma tentativa de conserto: apontar o defeito costuma resolver, e é bem
      // mais barato que refazer o trabalho todo. Duas seria insistir num modelo
      // que não entrega esse formato — melhor falhar dizendo o motivo.
      if (repaired || step === maxSteps - 1) {
        return { ...done, success: false, error: `resposta não bate com output_schema (${problem})` }
      }
      repaired = true
      messages.push(buildAssistantMessage(response))
      messages.push({ role: 'user', content: `Sua resposta não pôde ser usada: ${problem}. Responda de novo com SOMENTE o JSON válido, sem prosa nem cercas de código.` })
      continue
    }

    messages.push(buildAssistantMessage(response))

    for (const call of calls) {
      const name = call.function?.name ?? call.name
      let args = call.function?.arguments ?? call.input ?? {}
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }

      let result
      let isError = false
      if (!wanted.includes(name)) {
        // O modelo inventou/lembrou de uma tool fora da seleção. Recusa explícita
        // em vez de executar: a lista do nó é o limite de capacidade, não sugestão.
        result = { error: `tool "${name}" não está liberada para este agente` }
        isError = true
      } else {
        try {
          result = await executeSelectedTool(name, args, step)
        }
        catch (e) { result = { error: e.message }; isError = true }
      }

      let content
      try { content = JSON.stringify(result) } catch { content = '{"error":"resultado não serializável"}' }
      if (content.length > AGENT_MAX_TOOL_RESULT) {
        content = `${content.slice(0, AGENT_MAX_TOOL_RESULT)}… [truncado: ${content.length} chars]`
      }
      const binding = bindingsByName.get(name)
      if (isError) trace.push({ step, tool: name, bindingId: binding?.id || undefined, error: true })
      messages.push(buildToolResultMessage(call.id, content, isError))
    }
  }

  return { success: false, error: `max_steps (${maxSteps}) atingido sem resposta final`, steps: maxSteps, tools: wanted, trace }
}

export async function listModels(payload) {
  /**
   * @register_tool list_models
   * @description Lista todos os modelos disponíveis no OpenRouter e suas respectivas propriedades (limites, contexto, preço). Útil para descobrir IDs de modelos e capacidades.
   * @param {string?} category - Filtrar modelos por categoria (ex: "programming", "roleplay", "finance", "legal", "health")
   * @param {string?} output_modalities - Filtrar por modalidade de saída (ex: "text", "image", "audio", "embeddings", "all"). Padrão: "text"
   * @param {string?} supported_parameters - Parâmetros separados por vírgula que o modelo precisa aceitar (ex: "tools", "structured_outputs")
   */
  const {
    category = null,
    output_modalities = 'text',
    supported_parameters = null,
  } = payload ?? {}

  const config = getConfig()
  const slots = buildSlots(config)

  if (!slots.length) {
    throw new Error(
      'Nenhum pool LLM ativo. Configure llm.pools em agent.config.json.'
    )
  }

  // Pegamos o slot ativo para herdar a URL base (ou endpoint do OpenRouter) e os Headers de Autenticação
  const slot = getNextSlot(slots)

  // O slot.url original aponta para algo como ".../chat/completions". 
  // Modificamos o path para apontar para a rota correta de listagem de modelos (/models)
  const baseUrl = slot.url.split('/chat/completions')[0]
  const targetUrl = new URL(`${baseUrl}/models`)

  // Injeta os query parameters passados pelos decorators da tool
  targetUrl.searchParams.append('output_modalities', output_modalities)
  if (category) targetUrl.searchParams.append('category', category)
  if (supported_parameters) targetUrl.searchParams.append('supported_parameters', supported_parameters)

  try {
    const res = await fetch(targetUrl.toString(), {
      method: 'GET',
      headers: slot.headers, // Reaproveita o Bearer Token do slot configurado
    })

    if (!res.ok) {
      throw new Error(`[${slot.poolName}] Erro ao buscar modelos HTTP ${res.status}: ${await res.text()}`)
    }

    const data = await res.json()

    // Prepende os ELMs (modelos de fachada do ThinkIac) à lista do provider —
    // são ids selecionáveis de verdade (model:'ada-thin'), com os membros reais
    // expostos em `elm_members` pra transparência da elasticidade.
    const elmEntries = listElms(config).map(e => ({
      id: e.id,
      name: `ELM · ${e.id}`,
      description: e.description,
      elm: true,
      elm_tier: e.tier,
      elm_members: e.members,
      ...(e.modalities ? { output_modalities: e.modalities } : {}),
    }))
    const providerModels = data.data ?? []

    // O retorno respeita a estrutura "ModelsListResponse" do OpenAPI do OpenRouter
    return {
      success: true,
      count: elmEntries.length + providerModels.length,
      models: [...elmEntries, ...providerModels]
    }

  } catch (error) {
    return {
      success: false,
      error: error.message
    }
  }
}

// Internos expostos SÓ para teste (agent_output_schema.test.js). O parser de
// JSON e a validação do output_schema são a parte que erra na prática; testá-los
// direto é bem mais barato que exercitá-los através de uma chamada de modelo.
export const __testables = { extractJsonBlock, schemaMismatch, schemaInstruction, textFromCliNdjson }
