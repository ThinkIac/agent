import { resolveCodexPermissions, resolveCodexExecutionMode } from './codex_permissions.js'
import { normalizeConfig } from '../utils/config_store.js'
// llm_keys.js — Slot state manager + provider catalog
//
// "Slot" = menor unidade de execução: 1 api_key + 1 endpoint + 1 modelo.
// Cada pool habilitado pode ter N keys; cada key vira um slot independente.
//
// ── Formatos suportados em llm.pools[].api_keys ──────────────────────────────
//
//   "sk-plain"                                   ← string simples
//   { key: "sk-abc", model: "gpt-4o" }           ← override de modelo por key
//   { key: "sk-abc", base_url: "https://..." }   ← override de endpoint por key
//   { key: "sk-abc", model: "...", base_url: "..." }
//   null / omitido                               ← providers sem auth (ollama local),
//                                                    ou "maritaca" — auth é global ao
//                                                    processo (Bearer OAuth2 auto-renovado,
//                                                    ver PROVIDERS.maritaca abaixo e
//                                                    llm/providers/maritaca_auth.js), não
//                                                    uma api_key por pool/slot.
//
// ── Exemplo agent.config.json ───────────────────────────────────────────────
//
//   "llm": {
//     "pools": [
//       {
//         "name": "openai",
//         "enabled": true,
//         "provider": "openai",
//         "model": "gpt-4o-mini", // legado: equivale a um único models[]
//         "models": [
//           {
//             "id": "gpt-4o-mini",
//             "name": "GPT-4o Mini",
//             "purpose": {
//               "name": "fast-general",
//               "description": "Conversas gerais e tarefas rápidas."
//             }
//           },
//           {
//             "id": "gpt-4.1",
//             "name": "GPT-4.1",
//             "purpose": {
//               "name": "engineering",
//               "description": "Implementação, revisão e testes de código."
//             },
//             "capabilities": { "tools": { "supported": true } }
//           }
//         ],
//         "embed_model": "text-embedding-3-small",
//         "api_keys": [
//           "sk-key1",
//           { "key": "sk-key2", "model": "gpt-4o" }
//         ]
//       },
//       {
//         "name": "openrouter-fallback",
//         "enabled": true,
//         "provider": "openrouter",
//         "model": "anthropic/claude-3-haiku",
//         "api_keys": ["sk-or-..."]
//       },
//       {
//         "name": "local",
//         "enabled": false,
//         "provider": "ollama",
//         "model": "llama3",
//         "base_url": "http://localhost:11434"
//       },
//       {
//         "name": "proxy-custom",
//         "enabled": false,
//         "provider": "generic",
//         "model": "my-model",
//         "base_url": "https://my-proxy.com/v1",
//         "api_keys": ["token-xyz"]
//       }
//     ]
//   }
//
// ── Providers "modo cli" (sem HTTP — invocam um binário local) ──────────────
//
// providers "claude-cli" e "ollama-cli" não usam base_url/api_keys: o prompt
// é enviado via stdin para o binário local (`claude -p -` / `ollama run`) e
// o stdout vira o texto de resposta. Configuração fica em pool.cli:
//
//   "llm": {
//     "pools": [
//       {
//         "name": "claude-local",
//         "enabled": true,
//         "provider": "claude-cli",
//         "model": "sonnet",
//         "cli": {
//           "permission_mode": "auto",   // opcional — mapeia p/ --permission-mode
//           "skip_permissions": false,   // opcional — mapeia p/ --dangerously-skip-permissions
//           "mcp": true,                 // opcional (padrão true) — ver bloco MCP abaixo
//           "strict_mcp_config": true,   // opcional (padrão true) — mapeia p/ --strict-mcp-config
//           "stream": true,              // opcional — NDJSON em tempo real: emite
//                                        // reasoning/tool-steps pro Chat (igual OpenRouter)
//                                        // via --output-format stream-json. Ver runCliSlot.
//           "permissions": "auto",       // opcional — ATIVA o gate de permissão
//                                        // (hook PreToolUse + ponte routes/permission.js).
//                                        // Requer o Agent rodando p/ a ponte. Valores:
//                                        //   'auto' (ou true) → auto-mode: roda tudo sozinho,
//                                        //                      EXCETO comandos de RISCO (apagar/
//                                        //                      limpar/deletar, sudo, curl|sh,
//                                        //                      push -f…), que pedem aprovação no
//                                        //                      Chat. ← RECOMENDADO
//                                        //   'interactive'    → pergunta em TODA ferramenta (legado)
//                                        //   'allow'/'off'/ausente → sem gate (headless roda tudo)
//           "permission_policy": "auto", // opcional — sobrescreve a política do hook
//                                        // ('auto'|'interactive'|'allow') independente de
//                                        // "permissions". Normalmente desnecessário —
//                                        // "permissions":"auto" já resolve pra política 'auto'.
//                                        // Distinto de permission_mode (--permission-mode do CLI).
//           "risky_patterns": ["/deploy/","prod"], // opcional — regex/substrings EXTRAS de risco
//                                        // (somam aos defaults: rm -rf, sudo, curl|sh, push -f…)
//           "auto_allow_tools": ["Read","Grep","Glob"], // opcional — tools SEMPRE auto-aprovadas
//                                        // (nunca vão ao Chat), mesmo em policy 'interactive'
//           "permission_fallback": "allow", // opcional — 'allow'|'deny' se a ponte cair (default allow).
//                                        // Comandos de RISCO ignoram isso e falham fechado (deny)
//                                        // por padrão — override via env AGENT_PERMISSION_RISK_FALLBACK
//           "permission_timeout_ms": 1800000, // opcional — teto de espera pela decisão humana
//           "timeout_ms": 120000,        // usar um valor bem maior (ou null) em pools
//                                        // usados com ask_user OU permissions:interactive —
//                                        // a espera pode incluir minutos aguardando o humano
//           "cwd": null
//         }
//       },
//       {
//         "name": "ollama-local",
//         "enabled": true,
//         "provider": "ollama-cli",
//         "model": "llama3",
//         "cli": { "timeout_ms": 60000 }
//       },
//       {
//         "name": "codex-local",
//         "enabled": true,
//         "provider": "codex-cli",
//         "cli": {
//           "sandbox": "auto",           // auto -> workspace-write
//           "approval_policy": "on-request",
//           "add_dirs": [],              // diretórios adicionais autorizados.
//           "timeout_ms": null
//         }
//       }
//     ]
//   }
//
// ── Múltiplas contas no mesmo pool "modo cli" (ex.: claude-cli) ──────────────
//
// pool.cli.accounts[] faz fan-out em N slots independentes, cada um
// isolado numa sessão de login diferente do binário local via a env var
// CLAUDE_CONFIG_DIR (suportada pelo Claude Code CLI para múltiplas
// identidades na mesma máquina). Cada conta entra na rotação round-robin
// e no failover de slots exatamente como uma key HTTP a mais — mesmo
// mecanismo de buildSlots()/getNextSlot()/reportSlotFailure() já usado
// pra pools HTTP com múltiplos api_keys.
//
// Setup (fora do Agent, uma vez, interativo):
//   CLAUDE_CONFIG_DIR=~/.claude-pessoal      claude login   # conta 1
//   CLAUDE_CONFIG_DIR=~/.claude-profissional claude login   # conta 2
//
//   "llm": {
//     "pools": [
//       {
//         "name": "claude-engineer",
//         "enabled": true,
//         "provider": "claude-cli",
//         "model": "sonnet",
//         "cli": {
//           "mcp": true,
//           "timeout_ms": null,   // sem teto — tarefas de Engineer podem ser longas
//           "accounts": [
//             { "name": "pessoal",      "config_dir": "/home/user/.claude-pessoal" },
//             { "name": "profissional", "config_dir": "/home/user/.claude-profissional" }
//           ]
//         }
//       }
//     ]
//   }
//
// Sem pool.cli.accounts, o comportamento é o legado: 1 slot só, usando
// qualquer sessão de login padrão do binário (sem CLAUDE_CONFIG_DIR extra).
//
// ── tool-calling em claude-cli: MCP nativo, automático ───────────────────────
//
// Por padrão (opts.mcp !== false), todo slot "claude-cli" sobe com
// --mcp-config apontando pro mcp_server.js deste package (gerado sozinho por
// ensureMcpConfig(), zero passo manual além de habilitar o pool). Esse
// server expõe as tools reais do runtime via MCP nativo — o Claude Code
// então resolve o tool-calling *dentro* do subprocesso (chama a tool, lê o
// resultado, decide se chama outra) e só devolve o texto final. Ver
// runCliSlot() em llm.js: quando usesMcp=true, não injeta o preâmbulo
// ```tool_call``` nem tenta extrair blocos do stdout.
//
// Isso substitui a convenção de texto original (blocos ```tool_call``` com
// JSON { name, input }, extraídos por regex) — o Claude Code trata esses
// blocos como tentativa de prompt injection e se recusa a segui-los, então
// a convenção nunca funcionava de fato para esse binário especificamente.
// A convenção de texto (extractCliToolCalls/buildCliToolsPreamble) continua
// sendo o caminho usado por "ollama-cli" e por quem desligar mcp:false.
//
// Limitações do modo cli (documentadas, não são bugs):
//   - Sem streaming real de tokens (callLLMStream emite o texto completo de
//     uma vez ao final, via um único onToken()).
//   - Sem embeddings (getEmbedding ignora slots cli).
//   - Cada chamada bloqueia o event loop pela duração do subprocesso
//     (mesmo trade-off já existente em packages/claude/index.js).

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { mergeWithTerminalAccounts, mergeWithTerminalCodexAccounts, mergeWithTerminalAntigravityAccounts, mergeWithTerminalGeminiAccounts, mergeWithTerminalOpencodeAccounts } from './terminal_accounts.js'
import { ANTIGRAVITY } from './antigravity_cli.js'
import { GEMINI } from './gemini_cli.js'

const PKG_DIR    = dirname(fileURLToPath(import.meta.url))
const STATE_FILE = join(PKG_DIR, '..', 'memory', 'slots_state.json')
const MAX_FAILURES = 3

// ── MCP auto-config para o provider "claude-cli" ─────────────────────────────
//
// Em vez da convenção de texto ```tool_call``` (que o Claude Code trata como
// tentativa de prompt injection e recusa seguir — ver runCliSlot/llm.js),
// o slot claude-cli sobe as tools do runtime via MCP nativo: geramos um
// --mcp-config apontando pro mcp_server.js deste package, que expõe
// discoverRuntimeTools()/invokeRuntimeTool() (runtime_bridge.js) como um
// server MCP stdio. Zero passo manual — basta habilitar o pool.
const MCP_SERVER_FILE   = join(PKG_DIR, 'mcp_server.js')
const MCP_CONFIG_FILE   = join(PKG_DIR, '..', 'memory', 'mcp-config.json')

// Exportada também para quem invoca o binário `claude` fora do caminho de
// slots/pool (ex.: a tool run_claude em packages/claude/tools.js), pra não
// duplicar a geração do --mcp-config do runtime.
export function ensureMcpConfig() {
  const dir = dirname(MCP_CONFIG_FILE)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const desired = {
    mcpServers: {
      'thinkiac-runtime': { command: 'node', args: [MCP_SERVER_FILE] },
    },
  }
  // Regrava só se mudou — evita I/O redundante em toda chamada de buildArgs.
  const serialized = JSON.stringify(desired, null, 2)
  if (!existsSync(MCP_CONFIG_FILE) || readFileSync(MCP_CONFIG_FILE, 'utf8') !== serialized) {
    writeFileSync(MCP_CONFIG_FILE, serialized, 'utf8')
  }
  return MCP_CONFIG_FILE
}

// ── MCP auto-config para o provider "codex-cli" ──────────────────────────────
//
// O Codex não tem flag `--mcp-config` como o Claude Code: os MCP servers entram
// por overrides de config `-c mcp_servers.<nome>.command=... -c mcp_servers.
// <nome>.args=[...]` (ver `codex exec --help`). Injetamos aqui o MESMO
// mcp_server.js do runtime, apontado de forma DETERMINÍSTICA a cada invocação —
// sem depender do config.toml de cada conta (CODEX_HOME/HOME) ter o server
// configurado à mão. Era exatamente essa dependência que deixava o chat
// instável: no round-robin entre contas (manuais + perfis do Terminal
// auto-descobertos) umas tinham o server no config.toml e outras não, então o
// Codex "às vezes" não achava as tools. Espelha codexMcpArgs() de
// packages/agent/commands.js (o `think agent:codex`), que já era estável.
//
// O valor de cada `-c` é parseado como TOML pelo Codex — daí as aspas no
// command e o array TOML no args, com o caminho escapado.
//
// default_tools_approval_mode="approve" NÃO é conveniência: a partir do Codex
// 0.145 toda chamada de tool MCP passa por um pedido de aprovação ("Approve app
// tool call?"). No `codex exec` não existe UI pra responder e a política é
// sempre `never`, então o pedido morria na hora e a tool voltava como
// "user cancelled MCP tool call" — inclusive consultas de leitura, que nunca
// chegavam ao runtime. Era isso que fazia o Codex responder "não consegui
// verificar" no meio de uma tarefa. Aprovar aqui não abre mão de controle: o
// gate real é do lado do runtime (sessão + governança no /mcp/call), que é
// quem sabe o que a ação faz.
// `env` existe pelo mesmo motivo, e é igualmente obrigatório: o Codex spawna
// cada MCP server com um ambiente HIGIENIZADO — 8 variáveis (HOME, PATH, LANG,
// TERM…) contra as 163 do processo dele. Nada do env do pai chega ao
// subprocesso. Então o AGENT_SESSION_ID que o Agent injeta no Codex (ver
// permEnv em llm.js) morria ali: o mcp_server.js não tinha o que mandar no
// header x-session-id, e toda ação que altera estado voltava MISSING_SESSION —
// o agente lia tudo e não conseguia gravar nada. Pelo mesmo caminho passam o
// token e a base URL, sem os quais say_to_user/ask_user também não funcionam.
const tomlString = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

function codexMcpArgs(env = null) {
  const path = MCP_SERVER_FILE.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const args = [
    '-c', 'mcp_servers.thinkiac-runtime.command="node"',
    '-c', `mcp_servers.thinkiac-runtime.args=["${path}"]`,
    '-c', 'mcp_servers.thinkiac-runtime.default_tools_approval_mode="approve"',
  ]
  const entries = Object.entries(env ?? {}).filter(([, value]) => value != null && value !== '')
  if (entries.length) {
    const table = entries.map(([key, value]) => `${key}=${tomlString(value)}`).join(',')
    args.push('-c', `mcp_servers.thinkiac-runtime.env={${table}}`)
  }
  return args
}

// ── Permissão interativa para "claude-cli" ───────────────────────────────────
//
// Com pool.cli.permissions === 'interactive', geramos um --settings com um hook
// PreToolUse apontando pra llm/permission_hook.mjs. A cada ferramenta que o
// Claude quer usar, o hook faz ponte pro Agent (routes/permission.js) e espera
// o usuário aprovar/negar no Chat. Sem isso, o headless auto-executa tudo.
const PERMISSION_HOOK_FILE     = join(PKG_DIR, 'permission_hook.mjs')
const PERMISSION_SETTINGS_FILE = join(PKG_DIR, '..', 'memory', 'permission-settings.json')

// Gate de permissão ATIVO = instala o hook PreToolUse via --settings.
// Aceita, em pool.cli.permissions:
//   'auto'  (ou true) → gate on, política 'auto' (auto-aprova, só pede em risco)
//   'interactive'     → gate on, política 'interactive' (pergunta em tudo)
// Qualquer outra coisa (ausente, 'allow', 'off', false) → sem gate: o headless
// auto-executa tudo (equivalente a liberar). permission_policy (se presente)
// ainda pode sobrescrever a política DENTRO do gate — ver runCliSlot em llm.js.
export function permGateActive(opts = {}) {
  const p = opts?.permissions
  return p === 'interactive' || p === 'auto' || p === true
}

// Política efetiva do hook (AGENT_PERMISSION_MODE), resolvida a partir de
// permission_policy > permissions > default 'auto'.
export function resolvePermissionMode(opts = {}) {
  if (opts?.permission_policy) return String(opts.permission_policy)
  if (opts?.permissions === 'interactive') return 'interactive'
  if (opts?.permissions === 'allow' || opts?.permissions === 'off') return 'allow'
  return 'auto'
}

export function ensurePermissionSettings() {
  const dir = dirname(PERMISSION_SETTINGS_FILE)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const desired = {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `node ${PERMISSION_HOOK_FILE}`,
              // Teto generoso (30min) — o hook fica preso esperando a decisão
              // humana no Chat; o timeout real de "sem resposta" é do Agent
              // (core/pending_permissions.js), não deste.
              timeout: 1800,
            },
          ],
        },
      ],
    },
  }
  const serialized = JSON.stringify(desired, null, 2)
  if (!existsSync(PERMISSION_SETTINGS_FILE) || readFileSync(PERMISSION_SETTINGS_FILE, 'utf8') !== serialized) {
    writeFileSync(PERMISSION_SETTINGS_FILE, serialized, 'utf8')
  }
  return PERMISSION_SETTINGS_FILE
}

// Sanitiza flags que acabam interpoladas em argv de CLI (defesa em profundidade —
// execFileSync já não passa por shell, mas isso evita flags malformadas/injetadas
// via config). Mesmo padrão usado historicamente em packages/claude/index.js.
const sanitizeFlag = (v) => String(v).replace(/[^a-zA-Z]/g, '')

let memoryIndex = null
const slotLeases = new Map()

/** In-process semaphore. maxConcurrency=0 means unlimited; positive limits queue requests. */
export async function acquireSlotLease(slot, signal = null) {
  const configured = Number(slot?.maxConcurrency)
  const limit = configured === 0 ? Infinity : Math.max(1, configured || 1)
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  const state = slotLeases.get(slot.id) ?? { active: 0, queue: [] }
  slotLeases.set(slot.id, state)
  if (state.active >= limit) {
    await new Promise((resolve, reject) => {
      const waiter = { resolve: () => { signal?.removeEventListener('abort', onAbort); resolve() }, reject }
      state.queue.push(waiter)
      const onAbort = () => {
        const index = state.queue.indexOf(waiter)
        if (index >= 0) state.queue.splice(index, 1)
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  } else {
    state.active++
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const next = state.queue.shift()
    if (next) next.resolve()
    else state.active = Math.max(0, state.active - 1)
  }
}

// ── Provider catalog ─────────────────────────────────────────────────────────

const PROVIDERS = {
  openrouter: {
    chat:    (base) => `${base ?? 'https://openrouter.ai/api/v1'}/chat/completions`,
    embed:   (base) => `${base ?? 'https://openrouter.ai/api/v1'}/embeddings`,
    headers: (key)  => ({
      Authorization:  `Bearer ${key}`,
      'HTTP-Referer': 'https://github.com/johankit/agent',
      'X-Title':      'Agent',
    }),
    defaultModel:      'openai/gpt-4o-mini',
    defaultEmbedModel: 'openai/text-embedding-3-small',
  },

  openai: {
    chat:    (base) => `${base ?? 'https://api.openai.com/v1'}/chat/completions`,
    embed:   (base) => `${base ?? 'https://api.openai.com/v1'}/embeddings`,
    headers: (key)  => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'gpt-4o-mini',
    defaultEmbedModel: 'text-embedding-3-small',
  },

  // Daemon local do Ollama. `chat`/`embed` apontam pro endpoint
  // OpenAI-compatible (/v1) porque é o que getEmbedding() e qualquer consumidor
  // genérico esperam — mas o TURNO de chat NÃO passa por aqui: vai pela API
  // nativa (/api/chat) em llm/providers/ollama.js, que é quem entrega
  // `thinking` separado, as capacidades por modelo baixado e o fallback de
  // tools por texto. O adapter reconstrói a raiz a partir de slot.baseUrl.
  //
  // `keyless: true` — não existe api_key aqui: o daemon é local, a "auth" é ele
  // estar rodando. Sem esse flag o catálogo marcaria todo acesso local como
  // não-autenticado (slot.key === null) e a InputBar filtraria todos eles.
  ollama: {
    keyless: true,
    chat:    (base) => `${base ?? 'http://localhost:11434'}/v1/chat/completions`,
    embed:   (base) => `${base ?? 'http://localhost:11434'}/v1/embeddings`,
    headers: ()     => ({}),
    defaultModel:      'llama3',
    defaultEmbedModel: 'nomic-embed-text',
  },

  // Ponte OpenAI-compatible do app Edge LLM. A lista é descoberta em
  // /v1/models; somente recursos baixados e íntegros aparecem na InputBar.
  'thinkiac-edge': {
    keyless: true,
    chat:    (base) => `${base ?? 'http://127.0.0.1:5040'}/v1/chat/completions`,
    headers: ()     => ({}),
    defaultModel:   'local',
  },
  // Comportamentos determinísticos publicados pelo PyBot Studio. É um
  // provider próprio (em vez do fallback `generic`) porque generic considera
  // base_url a URL final; PyBot recebe uma raiz OpenAI-compatible e precisa
  // acrescentar /chat/completions. O endpoint local não usa Bearer token.
  pybot: {
    keyless: true,
    chat:    (base) => `${base ?? 'http://127.0.0.1:5040/pybot/openai/v1'}/chat/completions`,
    headers: ()     => ({}),
    defaultModel:   'thinkiac-base',
  },
  'thinkiac-mobile-cloud': {
    keyless: true,
    chat: () => 'hermes://mobile/chat',
    headers: () => ({}),
    defaultModel: 'local',
  },

  // Provider padrão do ThinkIac — proxy no gateway, cobra por crédito
  // pré-pago (OpenRouter por trás, chave real nunca sai do gateway). Key
  // aqui é o LLM_PROXY_TOKEN do tenant, não uma chave de LLM de verdade.
  thinkiac: {
    chat:    (base) => `${base ?? 'https://thinkiac.cloud/thinkiac-provider/v1'}/chat/completions`,
    embed:   (base) => `${base ?? 'https://thinkiac.cloud/thinkiac-provider/v1'}/embeddings`,
    headers: (key)  => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'orbit',
    defaultEmbedModel: 'openai/text-embedding-3-small',
  },

  // API direta da Anthropic (Messages API — não é OpenAI-compatible: corpo
  // e headers diferentes, tratados à parte em llm/providers/anthropic.js e
  // no branch dedicado dentro de callLLM/callLLMStream em llm.js). Sem
  // `embed` — a Messages API não expõe endpoint de embeddings; getEmbedding()
  // filtra esses slots fora da rotação de embedding.
  anthropic: {
    chat: (base) => `${base ?? 'https://api.anthropic.com/v1'}/messages`,
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    defaultModel: 'claude-opus-4-8',
    defaultEmbedModel: null,
  },

  // Chat web interno (não documentado) do Maritaca — chat.maritaca.ai/api,
  // usado por falta de function-calling na API paga (ver
  // llm/providers/maritaca.js pro racional completo). Auth via token OAuth2
  // (estilo Auth0), auto-renovado a partir de um refresh_token — ver
  // llm/providers/maritaca_auth.js (getMaritacaBearer). Global ao processo,
  // não por slot/pool — por isso `headers` aqui é um no-op proposital: a auth
  // real (Authorization: Auth <access_token> — esquema custom, não "Bearer")
  // é montada de forma assíncrona em getMaritacaHeaders() dentro de
  // providers/maritaca.js. Não precisa de
  // `api_keys` no pool. `chat(base)` aqui só resolve a raiz da API —
  // providers/maritaca.js monta os 2 endpoints reais (`/chat/create`,
  // `/chat/message`) a partir dela. Sem `embed` — não existe endpoint de
  // embeddings nesse chat web (getEmbedding() filtra esses slots).
  maritaca: {
    chat: (base) => base ?? 'https://chat.maritaca.ai/api',
    headers: () => ({}),
    defaultModel: 'sabia-4-thinking',
    defaultEmbedModel: null,
  },

  // ── Providers de free tier ────────────────────────────────────────────────
  // Todos OpenAI-compatible: mudam só a raiz da API e o modelo default. Quem
  // conhece os LIMITES de cada um (req/min, req/dia, tokens/min) e evita gastar
  // a requisição que já se sabe que volta 429 é o pacote `free-pool` — este
  // catálogo só sabe FALAR com eles. Ver packages/free-pool/catalog.js.
  //
  // Sem `embed` onde o provider não expõe /embeddings: getEmbedding() filtra
  // esses slots fora da rotação de embedding em vez de tomar 404 por chamada.

  groq: {
    chat:  (base) => `${base ?? 'https://api.groq.com/openai/v1'}/chat/completions`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'llama-3.3-70b-versatile',
    defaultEmbedModel: null,
  },

  cerebras: {
    chat:  (base) => `${base ?? 'https://api.cerebras.ai/v1'}/chat/completions`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'gpt-oss-120b',
    defaultEmbedModel: null,
  },

  // Google AI Studio pela camada OpenAI-compatible (/v1beta/openai), não pela
  // API nativa do Gemini — é o que deixa o mesmo caminho HTTP de llm.js servir.
  // ATENÇÃO: fora da UE o free tier treina com o que recebe. O `free-pool`
  // marca este provider com allows_training=true e o mantém fora de conteúdo
  // de cliente.
  google: {
    chat:  (base) => `${base ?? 'https://generativelanguage.googleapis.com/v1beta/openai'}/chat/completions`,
    embed: (base) => `${base ?? 'https://generativelanguage.googleapis.com/v1beta/openai'}/embeddings`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'gemma-4-31b-it',
    defaultEmbedModel: 'text-embedding-004',
  },

  // Gateway local baseado no projeto gemini-web2api. Ele converte a interface
  // web do Gemini para OpenAI-compatible e funciona sem API key no modo
  // anônimo. O pacote que gerencia o processo nunca aceita/importa cookies.
  'gemini-web2api': {
    chat:  (base) => `${base ?? 'http://127.0.0.1:8081/v1'}/chat/completions`,
    headers: () => ({}),
    defaultModel: 'gemini-3.6-flash',
    defaultEmbedModel: null,
    keyless: true,
  },

  nvidia: {
    chat:  (base) => `${base ?? 'https://integrate.api.nvidia.com/v1'}/chat/completions`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'meta/llama-3.3-70b-instruct',
    defaultEmbedModel: null,
  },

  mistral: {
    chat:  (base) => `${base ?? 'https://api.mistral.ai/v1'}/chat/completions`,
    embed: (base) => `${base ?? 'https://api.mistral.ai/v1'}/embeddings`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'mistral-small-latest',
    defaultEmbedModel: 'mistral-embed',
  },

  // Cloudflare Workers AI: a raiz da API embute o account id, então este pool
  // NÃO funciona sem `base_url` explícito no agent.config.json —
  // https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1
  cloudflare: {
    chat:  (base) => `${base}/chat/completions`,
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    defaultEmbedModel: null,
  },

  // Agregador local FreeLLMAPI — proxy OpenAI-compatible que empilha ~29 free
  // tiers atrás de um /v1 (ver packages/free-pool/catalog.js). Provider próprio
  // em vez de reusar `openai`: buildSlots/findPool casam por nome de provider, e
  // colidir com o pool da OpenAI faria a config de um sobrescrever a do outro.
  // Sem default de base_url — o endereço do container é sempre local e explícito.
  freellmapi: {
    chat:  (base) => `${base ?? 'http://localhost:3001/v1'}/chat/completions`,
    embed: (base) => `${base ?? 'http://localhost:3001/v1'}/embeddings`,
    headers: (key) => (key ? { Authorization: `Bearer ${key}` } : {}),
    defaultModel:      'auto',
    defaultEmbedModel: null,
  },

  // Não existe provider 'anthropic-oauth' de propósito: extrair o token de
  // uma sessão de assinatura Pro/Max (`ant auth print-credentials`) e
  // reutilizá-lo num cliente HTTP customizado fora do Claude Code/Agent SDK
  // foi bloqueado pelo classificador de auto mode do Claude Code como
  // "credential exploration". O pooling das 2 contas Pro/Max continua
  // existindo — só que exclusivamente pelo caminho suportado oficialmente:
  // múltiplos logins do binário `claude` via CLAUDE_CONFIG_DIR, no provider
  // "claude-cli" abaixo (ver pool.cli.accounts[]), que não extrai nem
  // reutiliza token nenhum — só roda o CLI já autenticado apontando pra
  // diretórios de config diferentes.

  // API oficial da DeepSeek (compatível com OpenAI). Endpoint de chat em
  // /chat/completions — provider explícito porque o fallback "generic" de
  // getProviderDef() devolve `chat: (base) => base` (raiz nua, 404).
  deepseek: {
    chat:    (base) => `${base ?? 'https://api.deepseek.com'}/chat/completions`,
    embed:   (base) => `${base ?? 'https://api.deepseek.com'}/embeddings`,
    headers: (key)  => ({ Authorization: `Bearer ${key}` }),
    defaultModel:      'deepseek-v4-flash',
    defaultEmbedModel: null,
  },

  // azure: adicionar quando necessário

  // ── Providers "modo cli" — invocam um binário local via subprocesso ────────
  // Ver cli_exec.js. Sem base_url/api_keys — auth já resolvida pela sessão
  // local do CLI (ex: `claude` já logado, `ollama` já rodando).

  'claude-cli': {
    mode: 'cli',
    defaultModel:      null, // deixa o Claude CLI usar seu próprio default
    defaultEmbedModel: null,
    cli: {
      bin: 'claude',
      // opts vem de pool.cli no config; model já foi resolvido pelo catálogo/fallback.
      // ctx.system (opcional) é o system prompt da chamada — ver runCliSlot em llm.js, que NÃO
      // o achata mais no stdin pra este provider (ver nota grande abaixo).
      buildArgs: (model, opts = {}, ctx = {}) => {
        const args = []
        // Sessão Claude Code NATIVA e persistente (ver llm/cli_sessions.js e
        // runCliSlot em llm.js). ctx.sessionUuid liga este turno a uma sessão
        // real do Claude: 1º turno cria com --session-id (semeia o histórico);
        // turnos seguintes retomam com --resume (Claude mantém o próprio estado
        // nativo — TODOs, arquivos lidos, contexto — e a Agent manda só a
        // mensagem nova). É o que resolve a perda de contexto entre turnos.
        if (ctx.sessionUuid) {
          if (ctx.resume) args.push('--resume', ctx.sessionUuid)
          else args.push('--session-id', ctx.sessionUuid)
        }
        if (opts.skip_permissions) {
          args.push('--dangerously-skip-permissions')
        } else if (opts.permission_mode) {
          args.push('--permission-mode', sanitizeFlag(opts.permission_mode))
        }
        // MCP automático — opts.mcp === false desliga e volta pro fallback de
        // texto (```tool_call```) em runCliSlot/llm.js.
        if (opts.mcp !== false) {
          args.push('--mcp-config', ensureMcpConfig())
          if (opts.strict_mcp_config !== false) args.push('--strict-mcp-config')
        }
        // Modo streaming (opts.stream): NDJSON em tempo real via
        // --output-format stream-json, pra o Agent mostrar reasoning/tool-steps
        // do Claude "acontecendo" (igual OpenRouter), em vez de só o texto final.
        // --verbose é exigido pelo CLI junto de stream-json; --include-partial-messages
        // dá delta token-a-token (thinking_delta/text_delta). Ver runCliSlot em llm.js.
        if (opts.stream) {
          args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages')
        }
        // Permissão interativa: hook PreToolUse via --settings faz cada
        // ferramenta pausar e pedir aprovação no Chat (ver ensurePermissionSettings
        // e llm/permission_hook.mjs). Sem isso, o headless auto-executa tudo.
        if (permGateActive(opts)) {
          args.push('--settings', ensurePermissionSettings())
        }
        // System prompt via flag nativa, não via stdin: achatar o system da Agent
        // dentro do prompt (texto do "usuário") deixa o system prompt REAL da sessão
        // ser o default do Claude Code — a persona de agente de terminal (narra antes
        // de tool calls, protocolo de git, etc.), com a persona da Agent reduzida a
        // contexto solto no meio da conversa. Resultado: as duas personas se misturam
        // e a narração de processo do Claude Code (pensada pra um terminal de dev)
        // vaza pra dentro de respostas de chat comuns — exatamente o "reasoning sai
        // na resposta" / "parece menos capaz" reportado na revisão desta integração.
        // 'replace' (default) troca o system prompt inteiro pela persona da Agent —
        // uso normal de chat. 'append' preserva o persona/comportamento padrão do
        // Claude Code e só acrescenta a instrução da Agent — uso de run_engineer_task,
        // que quer justamente o agente de engenharia completo do Claude Code.
        const systemMode = ctx.systemMode || opts.system_prompt_mode || 'replace'
        if (ctx.system) {
          if (systemMode === 'append') args.push('--append-system-prompt', ctx.system)
          else if (systemMode !== 'off') args.push('--system-prompt', ctx.system)
        }
        // Toolset nativo do Claude Code (Bash/Read/Write/Edit/Task/Skill/ToolSearch...)
        // some no modo 'replace': ele sempre roda a partir do cwd do processo Node da
        // Agent, que herda CLAUDE.md/skills/config de projeto de qualquer repo em cima
        // (confirmado testando manualmente: com o toolset default, o subprocesso chegou
        // a rodar Bash/Read/ToolSearch por conta própria e colou o token "Bash" direto
        // no início do texto da resposta, sem esse ser um pedido do usuário). Nada disso
        // faz sentido pra um chat pessoal, que só deve enxergar as tools MCP que a
        // própria Agent expõe. 'append' (run_engineer_task) mantém o default — ali o
        // Claude Code É o agente de engenharia de verdade, precisa do toolset completo.
        if (systemMode === 'replace') args.push('--tools', '')
        // Passa o modelo quando explícito (ex.: benchmark testando opus/haiku vs
        // sonnet no mesmo provider). Sem model, o Claude CLI usa seu default.
        if (model) args.push('--model', model)
          args.push('-') // lê o prompt do stdin
        return args
      },
    },
  },

  'ollama-cli': {
    mode: 'cli',
    defaultModel:      'llama3',
    defaultEmbedModel: null,
    cli: {
      bin: 'ollama',
      buildArgs: (model /*, opts */) => ['run', model || 'llama3'],
    },
  },

  // Codex CLI (OpenAI) — mesmo princípio do claude-cli: assinatura própria,
  // sem chave de API, autenticação já resolvida pela sessão local do binário
  // `codex` (login feito manualmente no terminal, fora desta tela).
  // App Server permite responder às aprovações pelo Runtime. exec continua
  // disponível para consumidores diretos de buildArgs sem contexto de transporte.
  'codex-cli': {
    mode: 'cli',
    defaultModel:      null, // deixa o Codex CLI usar seu próprio default
    defaultEmbedModel: null,
    cli: {
      bin: 'codex',
      buildArgs: (model, opts = {}, ctx = null) => {
        // Agent pode estar rodando fora de um checkout Git (por exemplo,
        // instalado como serviço). Sem esta flag o Codex encerra com código 1
        // antes de ler o prompt. O sandbox continua obrigatório e configurável
        // logo abaixo; isto só remove a pré-condição de repositório do CLI.
        const appServer = ctx?.transport === 'app-server'
        const { sandbox, approvalPolicy } = resolveCodexPermissions(opts.reportToolsOnly
          ? { ...opts, sandbox: 'read-only', approval_policy: 'never' }
          : opts, ctx?.sessionPolicy)
        const executionMode = resolveCodexExecutionMode(opts)
        const args = appServer ? ['app-server'] : ['exec', '--skip-git-repo-check']
        args.push('-c', `approval_policy=${tomlString(approvalPolicy)}`)
        if (appServer) args.push('-c', `sandbox_mode=${tomlString(sandbox)}`, '-c', 'approvals_reviewer="user"')
        else args.push('--sandbox', sandbox)
        // O modo padrão não permite uma segunda via de execução dentro do
        // Codex. Todas as ações passam pelo MCP do Runtime, que já produz os
        // recibos, eventos agent:tool-start/end e cards de governança canônicos.
        // `codex-native` é uma opção avançada explícita para manter as tools
        // internas do Codex e sua aprovação observada.
        if (executionMode === 'runtime-controlled' || opts.reportToolsOnly) {
          args.push('-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false')
        }
        // Pluga o MCP server do runtime nativamente (tool-calling do Codex),
        // determinístico a cada chamada — não depende do config.toml da conta.
        // opts.mcp:false desliga (ex.: benchmark do modelo cru). Ver comentário
        // em codexMcpArgs() e o gate `usesMcp` em runCliSlot (llm.js).
        // ctx.mcpEnv carrega a sessão (ver llm.js): sem ela o MCP server nasce
        // sem identidade e a governança barra qualquer escrita.
        if (opts.mcp !== false) args.push(...codexMcpArgs(ctx?.mcpEnv))
        if (opts.stream && !appServer) args.push('--json')
        if (sandbox === 'workspace-write' && typeof opts.network === 'boolean') {
          args.push('-c', `sandbox_workspace_write.network_access=${opts.network}`)
        }
        const writableDirs = [
          ...(Array.isArray(opts.add_dirs) ? opts.add_dirs : []),
          ctx?.workspaceDir,
        ]
        const dirs = [...new Set(writableDirs.filter(Boolean).map(String))]
        if (appServer) {
          args.push('-c', `sandbox_workspace_write.writable_roots=[${dirs.map(tomlString).join(',')}]`)
          if (model) args.push('-c', `model=${tomlString(model)}`)
        } else {
          for (const dir of dirs) args.push('--add-dir', dir)
          if (model) args.push('--model', model)
          args.push('-')
        }
        return args
      },
    },
  },

  // Antigravity CLI (Google) — mesmo desenho de assinatura do codex-cli: sem
  // chave de API, autenticação resolvida por um login manual no Terminal.
  // Os nomes de binário/subcomandos vivem em antigravity_cli.js porque ainda
  // não foram confirmados contra o CLI real; ajustar lá reflete aqui.
  'antigravity-cli': {
    mode: 'cli',
    defaultModel:      ANTIGRAVITY.defaultModel,
    defaultEmbedModel: null,
    cli: {
      bin: ANTIGRAVITY.bin,
      buildArgs: (model, opts = {}) => {
        const args = [...ANTIGRAVITY.execArgs]
        // Streaming só entra se o CLI expuser uma flag JSONL conhecida — sem
        // isso o Agent consome a saída inteira no fim (runCliSlot em llm.js).
        if (opts.stream && ANTIGRAVITY.streamFlag) args.push(ANTIGRAVITY.streamFlag)
        if (model) args.push('--model', model)
        args.push('-') // prompt pelo stdin
        return args
      },
    },
  },

  // Gemini CLI (Google) — assinatura/login OAuth do binário `gemini`, sem chave.
  // Flags conferidas contra o `gemini --help` instalado (ver gemini_cli.js):
  // headless com -p, cujo valor recebe o stdin prependado — por isso -p '' e o
  // prompt inteiro via stdin, mantendo a regra "prompt nunca em argv".
  'gemini-cli': {
    mode: 'cli',
    defaultModel:      GEMINI.defaultModel,
    defaultEmbedModel: null,
    cli: {
      bin: GEMINI.bin,
      buildArgs: (model, opts = {}) => {
        const args = ['-p', '']
        if (model) args.push('-m', model)
        // Aprovação de ferramentas: 'default' pergunta (inviável headless), então
        // quem quiser deixar o Gemini agir sozinho configura pool.cli.approval_mode.
        if (opts.approval_mode) {
          args.push('--approval-mode', String(opts.approval_mode))
          // Sem --skip-trust o CLI rebaixa o approval-mode para "default" em
          // pasta não confiada ("Approval mode overridden…"), e aí o turno
          // headless trava esperando aprovação que ninguém vai dar. Só entra
          // quando o approval_mode foi pedido explicitamente; pool.cli.skip_trust
          // false permite desligar.
          if (opts.skip_trust !== false) args.push('--skip-trust')
        }
        // -o fica em text de propósito: o parser de streaming do Agent entende os
        // formatos do claude/codex, não o stream-json do Gemini.
        return args
      },
    },
  },

  'opencode-cli': {
    mode: 'cli',
    defaultModel:      null,
    defaultEmbedModel: null,
    cli: {
      bin: 'opencode',
      buildArgs: (model, opts = {}) => {
        const args = ['run']
        if (opts.auto) args.push('--auto')
        if (model) args.push('--model', model)
        args.push('--format', 'json')
        args.push('-')
        return args
      },
    },
  },
}

/**
 * Retorna a definição do provider.
 * "generic" = qualquer API OpenAI-compatible com base_url customizado.
 */
function getProviderDef(name) {
  return PROVIDERS[name] ?? {
    chat:    (base) => `${base}`,
    embed:   (base) => `${base}/embeddings`,
    headers: (key)  => (key ? { Authorization: `Bearer ${key}` } : {}),
    defaultModel:      null,
    defaultEmbedModel: null,
  }
}

// ── Runtime override (via tool set_provider) ─────────────────────────────────

let _override = null // { provider?, model?, base_url?, api_key? }

export const setSlotOverride   = (opts) => { _override = opts ? { ..._override, ...opts } : null }
export const clearSlotOverride = ()     => { _override = null }
export const getSlotOverride   = ()     => _override

// ── Slot builder ─────────────────────────────────────────────────────────────

/**
 * Expande todos os pools habilitados em slots individuais.
 *
 * Ordem de prioridade:
 *   1. Runtime override (set_provider) → único slot, prioridade absoluta
 *   2. llm.pools[] habilitados → round-robin entre todos os slots
 *   3. Fallback legado openrouter.api_keys (retrocompatibilidade)
 *
 * @param   {object}  config  Conteúdo do agent.config.json
 * @param   {object}  [opts]
 * @param   {string}  [opts.onlyPool]  Se presente, constrói slots APENAS do pool
 *   cujo id ou name casa — e ignora o flag `enabled` (permite testar pools
 *   desabilitados, ex.: benchmark pinando provider). Também pula o fallback legado.
 * @returns {Slot[]}
 *
 * @typedef {{ id, poolName, provider, model, embedModel,
 *             url, embedUrl, headers, key, keyIndex }} Slot
 */
export function buildSlots(config, opts = {}) {
  config = normalizeConfig(config ?? {})
  const { onlyPool = null } = opts
  const slots = []

  // ── 1. Override de runtime ────────────────────────────────────────────────
  if (_override) {
    const { provider = 'openrouter', model, base_url, api_key } = _override
    const def = getProviderDef(provider)
    if (def.mode === 'cli') {
      slots.push({
        id:         'override[0]',
        poolName:   'override',
        provider,
        mode:       'cli',
        model:      model ?? def.defaultModel,
        embedModel: def.defaultEmbedModel,
        cli: { bin: def.cli.bin, buildArgs: def.cli.buildArgs, opts: {} },
        key:        null,
        keyIndex:   0,
      })
      return slots
    }

    slots.push({
      id:        'override[0]',
      poolName:  'override',
      provider,
      mode:      'http',
      model:     model     ?? def.defaultModel,
      embedModel: def.defaultEmbedModel,
      url:       def.chat(base_url ?? null),
      embedUrl:  def.embed ? def.embed(base_url ?? null) : null,
      headers:   { 'Content-Type': 'application/json', ...def.headers(api_key) },
      key:       api_key ?? null,
      keyIndex:  0,
    })
    return slots // override é exclusivo — não mistura com pools
  }

  // ── 2. Pools do config ────────────────────────────────────────────────────
for (const pool of (config?.llm?.pools ?? [])) {
  // Pin de pool (benchmark): filtra por id/name e ignora `enabled`.
  if (onlyPool != null) {
    const poolKey = pool.id ?? pool.name
    if (poolKey !== onlyPool && pool.name !== onlyPool && pool.id !== onlyPool) continue
  } else if (!pool.enabled) {
    continue
  }

  const providerName = pool.provider ?? 'openrouter'
  const def          = getProviderDef(providerName)
  const poolModel    = pool.model       ?? def.defaultModel
  // `id` é a identidade canônica do pool. `name` é apenas rótulo legado.
  // Preservar o id aqui permite ao catálogo reencontrar o pool e suas capacidades.
  const poolName     = pool.id ?? pool.name ?? `${providerName}-${slots.length}`
  const embedModel   = pool.embed_model ?? def.defaultEmbedModel

  // ── Providers "modo cli" — fan-out de pool.cli.accounts[], se presente ──
  // (ver docblock "Múltiplas contas no mesmo pool 'modo cli'" acima).
  // Sem accounts configuradas: 1 slot só (comportamento legado).
  if (def.mode === 'cli') {
    // Para o provider claude-cli, entram também as contas já logadas em perfis
    // do Terminal (packages/terminal/profiles/*), sem precisar registrar pela
    // tela — ver terminal_accounts.js. Não persistido no config: recalculado a
    // cada buildSlots(), então perfis novos entram na rotação automaticamente.
    const manualAccounts = Array.isArray(pool.cli?.accounts) ? pool.cli.accounts : []
    const withTerminal = providerName === 'claude-cli'
      ? mergeWithTerminalAccounts(manualAccounts)
      : providerName === 'codex-cli'
        ? mergeWithTerminalCodexAccounts(manualAccounts)
        : providerName === 'antigravity-cli'
          ? mergeWithTerminalAntigravityAccounts(manualAccounts)
          : providerName === 'gemini-cli'
            ? mergeWithTerminalGeminiAccounts(manualAccounts)
            : providerName === 'opencode-cli'
              ? mergeWithTerminalOpencodeAccounts(manualAccounts)
              : manualAccounts
    // Perfis pausados continuam reconhecidos e autenticados, mas não viram
    // slots de inferência. A lista usa o nome estável exibido pela tela Codex.
    const disabledAccounts = providerName === 'codex-cli'
      ? new Set(Array.isArray(pool.cli?.disabled_accounts) ? pool.cli.disabled_accounts : [])
      : new Set()
    const enabledAccounts = withTerminal.filter(account => !disabledAccounts.has(account?.name))
    // Sem conta descoberta/configurada, preserva o fallback histórico para o
    // CODEX_HOME do processo. Se havia contas e todas foram pausadas, não cria
    // um slot implícito que contornaria os switches.
    const accounts = enabledAccounts.length
      ? enabledAccounts
      : withTerminal.length
        ? []
        : [null]

    for (let ai = 0; ai < accounts.length; ai++) {
      const account   = accounts[ai]
      // Contas de perfil do Terminal foram logadas com HOME=<perfil> puro (sem
      // CLAUDE_CONFIG_DIR) — o Claude Code guarda o estado de "pasta confiada"
      // num <perfil>/.claude.json IRMÃO de <perfil>/.claude, então apontar
      // CLAUDE_CONFIG_DIR pra dentro de <perfil>/.claude não acha esse arquivo e
      // trata a pasta como nunca confiada. Contas manuais (agent.config.json)
      // foram criadas via CLAUDE_CONFIG_DIR=<dir> claude auth login, então tudo
      // já vive dentro de config_dir — aí CLAUDE_CONFIG_DIR é o jeito certo.
      const accountEnv = account?.source === 'terminal-profile'
        ? { HOME: account.home }
        : account?.config_dir
          ? providerName === 'codex-cli'
            ? { CODEX_HOME: account.config_dir }
            : providerName === 'antigravity-cli'
              ? { [ANTIGRAVITY.homeEnv]: account.config_dir }
              : providerName === 'gemini-cli'
                ? { HOME: account.home ?? dirname(account.config_dir) }
                : providerName === 'opencode-cli'
                  ? { HOME: account.home ?? dirname(account.config_dir) }
              : { CLAUDE_CONFIG_DIR: account.config_dir }
          : undefined
      const slotLabel  = accounts.length > 1 ? (account?.name ?? String(ai)) : '0'

      slots.push({
        id:         `${poolName}[${slotLabel}]`,
        poolName,
        provider:   providerName,
        mode:       'cli',
        model:      poolModel,
        embedModel, // ignorado — cli não suporta embeddings (ver getEmbedding em llm.js)
        cli: {
          bin:       def.cli.bin,
          buildArgs: def.cli.buildArgs,
          opts:      pool.cli ?? {},
          env:       accountEnv,       // isola qual conta/login o binário usa
          account:   account?.name ?? null,
        },
        key:        null,
        keyIndex:   ai,
        retry:      pool.retry ?? null,
        maxConcurrency: pool.maxConcurrency ?? (providerName === 'codex-cli' ? 0 : 1),
      })
    }
    continue
  }

  const poolBase = pool.base_url ?? null
  // Providers keyless (como Ollama) precisam de um slot mesmo quando o
  // config declara explicitamente `api_keys: []`. Antes, o array vazio
  // significava zero slots e o daemon funcionava no terminal, mas ficava
  // invisível para a Agent. A chave continua nula e não é enviada.
  // Um pool pode usar o transporte genérico contra um endpoint local que não
  // exige credencial (por exemplo, o Provider PyBot). Nesse caso a ausência de
  // chave é intencional e deve autenticar o acesso do mesmo modo que um
  // provider intrinsicamente keyless, sem inventar um Bearer token.
  const keyless = Boolean(def.keyless || pool.keyless === true)
  const rawKeys = keyless
    ? [null]
    : (pool.api_keys ?? (pool.api_key ? [pool.api_key] : [null]))

  for (let ki = 0; ki < rawKeys.length; ki++) {
    const entry = rawKeys[ki]
    const isObj = entry !== null && typeof entry === 'object'
    if (isObj && entry.enabled === false) continue

    // Extrai valores com fallbacks em cascata bem definidos
    const key      = isObj ? (entry.key      ?? null)      : entry
    const keyModel = isObj ? (entry.model    ?? poolModel) : poolModel
    const keyBase  = isObj ? (entry.base_url ?? poolBase)  : poolBase

    slots.push({
      id:        `${poolName}[${ki}]`,
      poolName,
      provider:  providerName,
      mode:      'http',
      model:     keyModel,
      embedModel,
      url:       def.chat(keyBase),   // Usa o "def" já resolvido acima
      embedUrl:  def.embed ? def.embed(keyBase) : null,
      // Raiz do provider, sem o caminho do endpoint: providers com mais de um
      // endpoint (ollama, que fala /api/chat além do /v1) remontam a URL a
      // partir daqui em vez de fazer string surgery em `url`.
      baseUrl:   keyBase,
      headers:   { 'Content-Type': 'application/json', ...def.headers(key) },
      key,
      // Providers sem api_key por natureza (daemon local) — o catálogo usa isso
      // pra não marcar o acesso como não-autenticado só por `key === null`.
      keyless,
      // Ajustes específicos do provider declarados no pool (ex.: options.num_ctx
      // do ollama). Opacos aqui — quem interpreta é o adapter do provider.
      providerOptions: pool.options ?? null,
      keyIndex:  ki,
      retry: pool.retry ?? null,
      maxConcurrency: isObj ? (entry.maxConcurrency ?? pool.maxConcurrency ?? 1) : (pool.maxConcurrency ?? 1),
    })
  }
}

  // ── 3. Fallback legado (openrouter.api_keys) ──────────────────────────────
  // Não aplica quando pinando um pool específico — ali o vazio é significativo.
  if (!slots.length && onlyPool == null) {
    const or   = config?.openrouter ?? {}
    const keys = Array.isArray(or.api_keys)
      ? or.api_keys
      : (or.api_key ? [or.api_key] : [])
    const def  = getProviderDef('openrouter')

    for (let ki = 0; ki < keys.length; ki++) {
      const key = keys[ki]
      slots.push({
        id:        `legacy[${ki}]`,
        poolName:  'legacy',
        provider:  'openrouter',
        mode:      'http',
        model:     or.default_model     ?? def.defaultModel,
        embedModel: or.embedding_model  ?? def.defaultEmbedModel,
        url:       def.chat(null),
        embedUrl:  def.embed(null),
        headers:   { 'Content-Type': 'application/json', ...def.headers(key) },
        key,
        keyIndex:  ki,
      })
    }
  }

  return slots
}

// ── State persistence ─────────────────────────────────────────────────────────

function loadState() {
  if (!existsSync(STATE_FILE)) return { index: 0, slots: {} }
  try   { return JSON.parse(readFileSync(STATE_FILE, 'utf8')) }
  catch { return { index: 0, slots: {} } }
}

function saveState(s) {
  const dir = join(PKG_DIR, '..', 'memory')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf8')
}

// ── Round-robin slot selection ────────────────────────────────────────────────

/**
 * Seleciona o próximo slot disponível (round-robin, pula desabilitados).
 * Se todos estiverem desabilitados, reseta o estado e retorna o primeiro.
 *
 * @param   {Slot[]} slots
 * @returns {Slot}
 */
/**
 * O slot está fora do rodízio AGORA?
 *
 * `disabled` sozinho é permanente (só volta com resetSlot manual) — correto pra
 * causa que não se resolve com o tempo, como login expirado. Já cota/limite de
 * uso de assinatura reabre sozinha na hora anunciada pelo próprio CLI, e essa
 * hora vai em `disabled_until`: passado o prazo, o slot volta à rotação sem
 * intervenção. Sem isso, três estouros de janela aposentavam as três contas do
 * Codex de vez.
 */
function isSlotBlocked(ss) {
  if (!ss?.disabled) return false
  if (!ss.disabled_until) return true // sem prazo = desabilitado de verdade
  return Date.parse(ss.disabled_until) > Date.now()
}

/** Zera o bloqueio de um slot cujo cooldown venceu (muta `state`). */
function expireCooldown(state, slotId) {
  const ss = state.slots[slotId]
  if (!ss?.disabled_until) return
  state.slots[slotId] = { ...ss, failures: 0, disabled: false, disabled_until: null }
  console.log(`[llm_keys] cooldown de "${slotId}" expirou — de volta ao rodízio.`)
}

export function getNextSlot(slots) {
  if (!slots.length) throw new Error('Nenhum slot LLM disponível.')

  const state = loadState()
  if (!state.slots) state.slots = {}

  // Reabilita, antes de escolher, todo slot cujo cooldown já venceu.
  for (const slot of slots) {
    const ss = state.slots[slot.id]
    if (ss?.disabled && ss.disabled_until && !isSlotBlocked(ss)) expireCooldown(state, slot.id)
  }

  // Se for a primeira execução do processo, puxa do arquivo. Depois, usa a RAM.
  if (memoryIndex === null) {
    memoryIndex = state.index ?? 0
  }

  const start = memoryIndex % slots.length

  for (let i = 0; i < slots.length; i++) {
    const idx  = (start + i) % slots.length
    const slot = slots[idx]
    const ss   = state.slots[slot.id] ?? { failures: 0, disabled: false }

    // Só avança se o slot não estiver bloqueado (desabilitado sem prazo, ou
    // ainda dentro de um cooldown de cota).
    if (!isSlotBlocked(ss)) {
      memoryIndex = (idx + 1) % slots.length // Atualiza a RAM imediatamente
      state.index = memoryIndex
      saveState(state) // Salva no arquivo em background
      return slot
    }
  }

  // Todos bloqueados: entra numa rodada de recuperação e sonda cada slot uma
  // vez, em round-robin. O chamador repete getNextSlot() até `slots.length`,
  // portanto nenhum provider fica escondido atrás do primeiro bloqueado. Se
  // algum voltou a funcionar, reportSlotSuccess() o reativa imediatamente e
  // as chamadas seguintes retornam ao fluxo normal (que pula os demais off).
  //
  // Antes este ramo escolhia sempre o menor disabled_until. Quando todos os
  // bloqueios eram permanentes (null), isso devolvia eternamente slots[0] e o
  // fallback nunca chegava às outras contas/providers.
  const recoveryIndex = memoryIndex % slots.length
  const recoverySlot = slots[recoveryIndex]
  const until = state.slots[recoverySlot.id]?.disabled_until
  console.warn(
    `[llm_keys] Todos os slots estão bloqueados. Sondando "${recoverySlot.id}"` +
    (until ? ` (libera em ${until}).` : ' (sem prazo de retomada).')
  )
  memoryIndex = (recoveryIndex + 1) % slots.length
  state.index = memoryIndex
  saveState(state)

  return recoverySlot
}

// ── Reporters ─────────────────────────────────────────────────────────────────

export function reportSlotSuccess(slotId) {
  const state = loadState()
  if (!state.slots) state.slots = {}
  state.slots[slotId] = {
    ...(state.slots[slotId] ?? {}),
    failures:       0,
    disabled:       false,
    disabled_until: null,
    last_success:   new Date().toISOString(),
  }
  saveState(state)
}

/**
 * Contabiliza uma falha do slot e o desabilita ao atingir MAX_FAILURES.
 *
 * @param {string}  slotId
 * @param {any}     error
 * @param {object}  [opts]
 * @param {boolean} [opts.forceDisable] - desabilita já na 1ª falha. Usado para
 *   causas que não se resolvem sozinhas (conta sem crédito/cota estourada):
 *   insistir mais 2 vezes só queima tempo e mantém o pool preso numa conta morta.
 * @param {string}  [opts.reason]       - causa classificada (ver cli_failures.js),
 *   registrada no estado para o status do pool mostrar POR QUE o slot caiu.
 * @param {number}  [opts.cooldownMs]   - se > 0, o slot volta sozinho ao rodízio
 *   após esse prazo (limite de uso por assinatura reabre; ver cooldownFor()).
 *   Sem cooldown, `disabled` continua valendo até um reset manual.
 */
export function reportSlotFailure(slotId, error, { forceDisable = false, reason = null, cooldownMs = 0 } = {}) {
  const state    = loadState()
  if (!state.slots) state.slots = {}
  const prev     = state.slots[slotId] ?? { failures: 0, disabled: false }
  const failures = (prev.failures ?? 0) + 1
  const disabled = forceDisable || failures >= MAX_FAILURES

  state.slots[slotId] = {
    ...prev,
    failures,
    disabled,
    disabled_until: (disabled && cooldownMs > 0)
      ? new Date(Date.now() + cooldownMs).toISOString()
      : null,
    last_reason:  reason,
    last_error:   String(error),
    last_failure: new Date().toISOString(),
  }
  saveState(state)
  return state.slots[slotId]
}

/**
 * @param {Slot}    slot
 * @param {string} [why] - motivo legível (ex.: "sem crédito"). Sem ele, assume
 *   o caso genérico de N falhas consecutivas.
 */
export async function notifySlotDisabled(slot, why = null) {
  try {
    const { sendProactive } = await import('../channels/channels.js')
    const cause = why ?? `${MAX_FAILURES} falhas`
    const account = slot.cli?.account ? ` | Conta: ${slot.cli.account}` : ''
    await sendProactive(
      `[Agent] Slot "${slot.id}" desabilitado — ${cause}.\n` +
      `Pool: ${slot.poolName} | Provider: ${slot.provider} | Model: ${slot.model}${account}`
    )
  } catch {}
}

// ── Status & reset ────────────────────────────────────────────────────────────

export function getSlotStatus(slots) {
  const state = loadState()
  return slots.map(slot => {
    const ss     = state.slots?.[slot.id] ?? { failures: 0, disabled: false }
    const masked = slot.key
      ? `${slot.key.slice(0, 8)}...${slot.key.slice(-4)}`
      : 'no-key'
    return {
      id:           slot.id,
      pool:         slot.poolName,
      provider:     slot.provider,
      model:        slot.model,
      key:          masked,
      failures:     ss.failures     ?? 0,
      // `disabled` cru é o registro; `blocked` é o que vale AGORA (um slot em
      // cooldown vencido aparece como disponível, que é como ele será tratado).
      disabled:     ss.disabled     ?? false,
      disabled_until: ss.disabled_until ?? null,
      blocked:      isSlotBlocked(ss),
      last_success: ss.last_success ?? null,
      last_failure: ss.last_failure ?? null,
      last_error:   ss.last_error   ?? null,
      last_reason:  ss.last_reason  ?? null,
      in_flight:    slotLeases.get(slot.id)?.active ?? 0,
      queued:       slotLeases.get(slot.id)?.queue.length ?? 0,
      max_concurrency: slot.maxConcurrency ?? 1,
    }
  })
}

export function resetSlot(slots, slotId) {
  const found = slots.find(s => s.id === slotId)
  if (!found) return { success: false, error: `Slot "${slotId}" não encontrado.` }
  const state = loadState()
  if (!state.slots) state.slots = {}
  state.slots[slotId] = { failures: 0, disabled: false, disabled_until: null }
  saveState(state)
  return { success: true, reset: slotId }
}

export function resetAllSlots() {
  saveState({ index: 0, slots: {} })
  return { success: true }
}

// ── Legacy compatibility ──────────────────────────────────────────────────────
// Mantém os exports antigos para não quebrar builtin_tools.js e health.

export const getKeys           = (config)       => buildSlots(config).map(s => s.key).filter(Boolean)
export const getNextKey        = (config)        => {
  const slots = buildSlots(config)
  const slot  = getNextSlot(slots)
  return { key: slot.key, index: slot.keyIndex ?? 0 }
}
export const reportKeySuccess  = (_key)          => {} // no-op — sistema novo usa slotId
export const reportKeyFailure  = (_key, _err)    => ({ failures: 1, disabled: false })
export const getKeysStatus     = (config)        => getSlotStatus(buildSlots(config))
export const resetKey          = (_cfg, _i)      => resetAllSlots()
export const resetAllKeys      = (_cfg)          => resetAllSlots()
export const notifyKeyDisabled = async (_i, _s)  => {}
