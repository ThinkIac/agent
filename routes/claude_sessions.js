// routes/claude_sessions.js — Lista as SESSÕES do Claude Code (CLI) de todas as
// contas conhecidas (perfis do Terminal + contas manuais de Claude Accounts) e
// permite reabrir cada uma no terminal, no perfil/conta e diretório certos.
//
// Uma "sessão" é um transcript do Claude Code: <config_dir>/projects/<cwd
// encodado>/<uuid>.jsonl. Cada linha é um evento JSON; a primeira linha do tipo
// `user` carrega o `cwd` real e o texto da primeira mensagem (vira o título). O
// resume é `claude --resume <uuid>` rodado NO cwd original — por isso o comando
// de abertura sempre faz `cd <cwd>` antes.
//
// Fluxo de "abrir no terminal":
//   1. A view (packages/claude/views/Widget.svelte) chama POST claude-sessions/open
//      { sessionId } — o backend valida o uuid contra a varredura real, monta o
//      comando de launch (nunca confia num cwd vindo do cliente) e enfileira.
//   2. A view dispara open:app -> terminal (traz o app pra frente).
//   3. O terminal (packages/terminal/views/Index.svelte) consome GET
//      claude-sessions/pending, abre uma aba no profileId indicado e injeta o
//      initCommand. Consumo é one-shot (a fila esvazia no GET).
//
// Toda leitura de disco é read-only e nunca lê credencial — só os transcripts.

import { readFileSync, readdirSync, existsSync, statSync, openSync, readSync, closeSync } from 'fs'
import { join, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import { spawnSync } from 'child_process'
import { discoverTerminalProfileAccounts } from '../llm/terminal_accounts.js'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_FILE = join(PKG_DIR, 'agent.config.json')

const UUID_RE = /^[0-9a-fA-F-]{16,64}$/
const HEAD_BYTES = 64 * 1024 // basta pra achar a 1ª msg user (cwd + título)
const MAX_SESSIONS = 300      // teto de payload; ordenado por mtime desc

// Fila de aberturas pendentes (in-memory; processo único, admin único). O
// terminal esvazia no GET /pending.
const pendingOpens = []

// ── Helpers ──────────────────────────────────────────────────────────────────

function expandHome(p) {
  if (!p) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

/** Aspas seguras pra um argumento de shell (paths podem ter espaço). */
function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

/** Contas manuais registradas em agent.config.json (pool claude-cli). */
function manualAccounts() {
  try {
    const config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    const pools = config?.llm?.pools ?? []
    const pool = pools.find(p => p.provider === 'claude-cli') ?? null
    const accts = pool?.cli?.accounts ?? []
    return accts.map(a => ({
      name: a.name,
      config_dir: expandHome(a.config_dir),
      kind: 'manual',
      profileId: null,
      source: 'manual',
    }))
  } catch {
    return []
  }
}

/**
 * Todas as contas com sessões: perfis do Terminal (resume via HOME=<perfil>) +
 * contas manuais (resume via CLAUDE_CONFIG_DIR=<dir>). Deduplicado por
 * config_dir; a manual prevalece (permite override explícito).
 */
function allAccounts() {
  const terminal = discoverTerminalProfileAccounts().map(a => ({
    name: a.name,                              // "terminal:<perfil>"
    config_dir: a.config_dir,                  // <home>/.claude
    kind: 'terminal',
    profileId: a.name.startsWith('terminal:') ? a.name.slice('terminal:'.length) : a.name,
    source: 'terminal-profile',
  }))
  const manual = manualAccounts()
  const seen = new Set(manual.map(a => a.config_dir))
  return [...manual, ...terminal.filter(a => !seen.has(a.config_dir))]
}

/** Lê só o começo do arquivo (não carrega transcripts de MBs inteiros). */
function readHead(file) {
  let fd
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.allocUnsafe(HEAD_BYTES)
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0)
    return buf.toString('utf8', 0, n)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

function firstText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
    }
  }
  return ''
}

/**
 * Extrai metadados de um transcript sem parsear ele todo: cwd real + título (1ª
 * mensagem de usuário). Devolve null se não houver conteúdo de usuário (sessões
 * vazias/só queue-operation ficam de fora).
 */
function extractMeta(file) {
  const head = readHead(file)
  if (!head) return null
  let cwd = null
  let title = null
  let summary = null
  for (const line of head.split('\n')) {
    if (!line.trim()) continue
    let obj
    try { obj = JSON.parse(line) } catch { continue }
    if (obj.type === 'summary' && typeof obj.summary === 'string' && !summary) summary = obj.summary
    if (obj.type === 'user' && obj.message) {
      if (!cwd && typeof obj.cwd === 'string') cwd = obj.cwd
      const text = firstText(obj.message.content).trim()
      // Ignora comandos/meta-mensagens do próprio CLI como título.
      if (!title && text && !text.startsWith('<') && !text.startsWith('Caveat:')) {
        title = text
      }
      if (cwd && title) break
    }
  }
  if (!cwd) return null // sem cwd não dá pra retomar no lugar certo
  return { cwd, title: (title || summary || '').slice(0, 120) }
}

/** Varre os transcripts .jsonl em <config_dir>/projects de uma conta. */
function scanAccount(account) {
  const projectsDir = join(account.config_dir, 'projects')
  if (!existsSync(projectsDir)) return []
  const out = []
  let dirs
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }) } catch { return [] }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const projDir = join(projectsDir, d.name)
    let files
    try { files = readdirSync(projDir) } catch { continue }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const id = basename(f, '.jsonl')
      if (!UUID_RE.test(id)) continue
      const file = join(projDir, f)
      let mtime, size
      try { const st = statSync(file); mtime = st.mtimeMs; size = st.size } catch { continue }
      const meta = extractMeta(file)
      if (!meta) continue
      // Sem título de verdade = ruído (sessões que só rodaram um slash command
      // como /usage, /cost etc. têm apenas mensagens <local-command-*> e nenhum
      // prompt real → título vazio). Não listar.
      if (!meta.title) continue
      out.push({
        id,
        cwd: meta.cwd,
        title: meta.title,
        mtime,
        size,
        account: account.name,
        accountKind: account.kind,
        profileId: account.profileId,
        config_dir: account.config_dir,
      })
    }
  }
  return out
}

// Rotear os launches pelo `think agent:claude[:agents]` (em vez do binário
// `claude` cru) é o que faz a sessão herdar os MCPs do runtime ThinkIac: o
// wrapper injeta --mcp-config e resolve a conta logada (ver packages/agent/
// commands.js). O binário `claude` cru abriria SEM o MCP.
//
// Dois detalhes que o wrapper resolve e por isso NÃO usamos mais `cd <cwd> &&`:
//   - Descoberta do pacote: o `think` sobe a árvore procurando `packages/`. O
//     PTY já nasce no HOME do perfil (packages/terminal/profiles/<id>, dentro
//     de apps/thinkiac) — então ele acha o pacote `agent` sem `cd`.
//   - cwd do resume: passamos --dir <cwd> pro wrapper rodar o `claude` no
//     projeto original (o `--resume` filtra sessões pelo cwd); dar `cd` antes
//     mudaria o cwd do PRÓPRIO `think` e furaria a descoberta acima.
function thinkClaude(subcmd, params) {
  return `think agent:${subcmd} --params ${shq(JSON.stringify(params))}`
}

/** Monta o comando de launch (server-side; nunca confia em cwd do cliente). */
function buildLaunch(session) {
  const params = { dir: session.cwd, claude_args: `--resume ${session.id}` }
  const cmd = thinkClaude('claude', params)
  let initCommand
  let profileId
  if (session.accountKind === 'terminal') {
    // Perfil do Terminal já sobe com HOME=<perfil> — o wrapper detecta essa
    // conta sozinho (currentHomeAccount); não setar CLAUDE_CONFIG_DIR (quebraria
    // a "pasta confiada"; ver terminal_accounts.js).
    profileId = session.profileId || 'default'
    initCommand = cmd
  } else {
    // Conta manual: logou via CLAUDE_CONFIG_DIR=<dir>; o wrapper honra essa var.
    profileId = 'default'
    initCommand = `CLAUDE_CONFIG_DIR=${shq(session.config_dir)} ${cmd}`
  }
  return { profileId, initCommand, label: session.title }
}

function scanAll() {
  const sessions = []
  for (const account of allAccounts()) {
    sessions.push(...scanAccount(account))
  }
  sessions.sort((a, b) => b.mtime - a.mtime)
  return sessions.slice(0, MAX_SESSIONS)
}

// ── Detecção de sessões "rodando" (background agents / abertas) ────────────────
// `claude agents --json` lista as sessões ATIVAS da conta (interativas +
// background) sem exigir TTY. Uma sessão que já está aberta numa aba ou rodando
// como background agent aparece aqui — é o que causa o "já está rodando em
// background, abra via agents". Usamos isso pra: (1) marcar as sessões rodando na
// lista e (2) rotear o clique pro `claude agents` (anexa) em vez de tentar um
// `--resume` que o CLI recusaria.

const AGENTS_TIMEOUT_MS = 8000
const ACTIVE_CACHE_MS = 5000

/** Env pra rodar o `claude` na conta certa (mesma lógica do buildLaunch). */
function agentsEnv(account) {
  const env = { ...process.env }
  if (account.kind === 'terminal') {
    // config_dir = <home>/.claude → HOME = <home> (isola a "pasta confiada").
    env.HOME = dirname(account.config_dir)
    delete env.CLAUDE_CONFIG_DIR
  } else {
    env.CLAUDE_CONFIG_DIR = account.config_dir
  }
  return env
}

/** Sessões ativas (uuid) de uma conta via `claude agents --json`. Best-effort. */
function listActiveAgents(account) {
  try {
    const res = spawnSync('claude', ['agents', '--json'], {
      env: agentsEnv(account),
      encoding: 'utf8',
      timeout: AGENTS_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (res.status !== 0 || !res.stdout) return []
    const arr = JSON.parse(res.stdout)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

// Classifica o estado de um agent do `claude agents --json` em uma das duas
// situações "ativas" que a UI distingue:
//   - 'working'  → tá processando agora (state "working" / status "busy").
//   - 'input'    → tá vivo mas parado esperando algo (state "blocked" etc.) →
//                  precisa de atenção do usuário ("request input").
// Sessões que NEM aparecem no `claude agents` são consideradas 'ready' (prontas)
// pela camada de cima — não passam por aqui.
function agentState(a) {
  const state = String(a?.state || '').toLowerCase()
  const status = String(a?.status || '').toLowerCase()
  if (state === 'working' || status === 'busy' || status === 'running') return 'working'
  return 'input'
}

/** Ids (uuid + id curto) das sessões ativas de uma conta. */
function activeIdsForAccount(account) {
  const ids = new Set()
  for (const a of listActiveAgents(account)) {
    if (a?.sessionId) ids.add(a.sessionId)
    if (a?.id) ids.add(a.id)
  }
  return ids
}

// Cache curto do estado ativo de TODAS as contas (o scan de agents sobe um
// processo `claude` por conta — caro; a lista/badge chama isso a cada refresh).
// Guarda tanto o conjunto de ids ativos quanto o mapa id→estado ('working' |
// 'input'). Não confundir com o open, que revalida a conta específica na hora.
let _activeCache = { ts: 0, ids: [], states: {} }
function refreshActive() {
  const now = Date.now()
  if (now - _activeCache.ts < ACTIVE_CACHE_MS) return _activeCache
  const ids = new Set()
  const states = {}
  for (const account of allAccounts()) {
    for (const a of listActiveAgents(account)) {
      const st = agentState(a)
      for (const key of [a?.sessionId, a?.id]) {
        if (!key) continue
        ids.add(key)
        // 'working' ganha de 'input' se o mesmo id aparecer de duas formas.
        if (states[key] !== 'working') states[key] = st
      }
    }
  }
  _activeCache = { ts: now, ids: [...ids], states }
  return _activeCache
}
function activeSessionIds() {
  return refreshActive().ids
}

/** Launch que abre o gerenciador de agents (anexa a sessão que já roda). */
function buildAgentsLaunch(session) {
  const cmd = thinkClaude('claude:agents', { dir: session.cwd })
  let initCommand, profileId
  if (session.accountKind === 'terminal') {
    profileId = session.profileId || 'default'
    initCommand = cmd
  } else {
    profileId = 'default'
    initCommand = `CLAUDE_CONFIG_DIR=${shq(session.config_dir)} ${cmd}`
  }
  return { profileId, initCommand, label: `Agents · ${session.title}` }
}

// ── Rotas ────────────────────────────────────────────────────────────────────

export async function listClaudeSessions(req, res) {
  /**
   * @register_router claude-sessions
   * @method GET
   */
  try {
    const sessions = scanAll().map(s => ({
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      mtime: s.mtime,
      account: s.account,
      accountKind: s.accountKind,
      profileId: s.profileId,
    }))
    return { success: true, sessions }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

export async function openClaudeSession(req, res) {
  /**
   * @register_router claude-sessions/open
   * @method POST
   */
  const { sessionId, configDir } = req.body ?? {}
  if (!sessionId || !UUID_RE.test(sessionId)) {
    return { success: false, error: 'sessionId inválido' }
  }
  try {
    // Revarre e casa pelo uuid (+ config_dir se informado, pra desempatar o
    // mesmo uuid em duas contas). O launch sai daqui, do dado real do disco.
    const wantDir = configDir ? expandHome(configDir) : null
    const match = scanAll().find(s => s.id === sessionId && (!wantDir || s.config_dir === wantDir))
    if (!match) return { success: false, error: 'sessão não encontrada' }

    // Se a sessão já está rodando (aberta numa aba ou background agent), um
    // `--resume` seria recusado pelo CLI ("já rodando em background"). Nesse
    // caso abrimos o `claude agents` na conta certa pra o usuário anexar.
    const account = { kind: match.accountKind, config_dir: match.config_dir }
    const isRunning = activeIdsForAccount(account).has(match.id)

    const launch = isRunning ? buildAgentsLaunch(match) : buildLaunch(match)
    pendingOpens.push({ ...launch, ts: Date.now() })
    return {
      success: true,
      action: isRunning ? 'agents' : 'resume',
      launch: { profileId: launch.profileId, label: launch.label },
    }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

export async function activeClaudeSessions(req, res) {
  /**
   * @register_router claude-sessions/active
   * @method GET
   */
  // Ids das sessões atualmente ativas + o estado de cada uma ('working' |
  // 'input'). A view usa pra classificar (em trabalho / request input) e pra
  // marcar o badge. Best-effort + cache curto.
  try {
    const { ids, states } = refreshActive()
    return { success: true, active: ids, states }
  } catch (e) {
    return { success: false, error: e.message, active: [], states: {} }
  }
}

export async function launchClaudeCommand(req, res) {
  /**
   * @register_router claude-sessions/launch
   * @method POST
   */
  // Botões do widget: abre uma sessão nova (`claude`) ou o gerenciador de
  // background agents (`claude agents`) numa aba do Terminal (perfil default).
  const { kind } = req.body ?? {}
  // `think agent:claude[:agents]` em vez do binário cru → herda os MCPs do
  // runtime ThinkIac (--mcp-config + conta logada; ver buildLaunch acima). Sem
  // --dir: a sessão nova abre no cwd do perfil default, que é o esperado aqui.
  const commands = {
    new: { initCommand: 'think agent:claude', label: 'Nova sessão' },
    agents: { initCommand: 'think agent:claude:agents', label: 'Agents' },
  }
  const cfg = commands[kind]
  if (!cfg) return { success: false, error: 'kind inválido (use "new" ou "agents")' }
  pendingOpens.push({ profileId: 'default', ...cfg, ts: Date.now() })
  return { success: true }
}

export async function pendingClaudeSessions(req, res) {
  /**
   * @register_router claude-sessions/pending
   * @method GET
   */
  // Consumo one-shot: devolve e esvazia. Quem chama (o terminal) abre uma aba
  // por item.
  const items = pendingOpens.splice(0, pendingOpens.length)
  return { success: true, opens: items }
}
