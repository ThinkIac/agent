// Sessões locais do Antigravity (`agy`): lê cache/conversation_metadata.json (formato
// nativo rápido do `agy`) com fallback para rollouts JSONL legados. O arquivo de
// credencial nunca é aberto. Abrir/lançar só enfileira um comando consumido pelo Terminal.
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import { discoverTerminalAntigravityAccounts } from '../llm/terminal_accounts.js'
import { ANTIGRAVITY, antigravityHomeFromConfigDir, resolveAntigravityBin } from '../llm/antigravity_cli.js'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG = join(PKG_DIR, 'agent.config.json')
const ID_RE = /^[a-zA-Z0-9_-]{8,128}$/
const pending = []
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

function accounts() {
  let manual = []
  try {
    manual = (JSON.parse(readFileSync(CONFIG, 'utf8')).llm?.pools ?? [])
      .find(p => p.provider === ANTIGRAVITY.provider)?.cli?.accounts ?? []
  } catch { /* config ausente/inválido */ }
  const terminal = discoverTerminalAntigravityAccounts()
  const known = new Set(manual.map(a => a.config_dir))
  return [
    ...manual.map(a => ({ ...a, home: a.home ?? antigravityHomeFromConfigDir(a.config_dir), kind: 'manual', profileId: null })),
    ...terminal.filter(a => !known.has(a.config_dir)).map(a => ({ ...a, kind: 'terminal', profileId: a.name.slice('terminal:'.length) })),
  ]
}

function scanMetadataCache(account) {
  const metaFile = join(account.config_dir, 'cache', 'conversation_metadata.json')
  if (!existsSync(metaFile)) return []
  try {
    const parsed = JSON.parse(readFileSync(metaFile, 'utf8'))
    const conversations = parsed?.conversations ?? {}
    const out = []
    for (const [key, entry] of Object.entries(conversations)) {
      const summary = entry?.summary ?? {}
      if (entry?.is_internal || summary.Internal) continue
      const id = String(summary.ID || key || '').trim()
      if (!ID_RE.test(id)) continue
      const title = String(summary.Title || summary.Preview || '').trim().slice(0, 120)
      if (!title) continue
      const uri = Array.isArray(summary.WorkspaceURIs) ? String(summary.WorkspaceURIs[0] || '') : ''
      const cwd = uri.startsWith('file://') ? decodeURIComponent(uri.slice('file://'.length)) : (account.home || '')
      const updated = Date.parse(entry?.last_modified_time || summary.UpdatedAt || '') || 0
      out.push({
        id,
        cwd,
        title,
        preview: String(summary.Preview || '').trim().slice(0, 180),
        mtime: updated,
        account: account.name,
        accountKind: account.kind,
        profileId: account.profileId,
        config_dir: account.config_dir,
        home: account.home,
      })
    }
    return out
  } catch {
    return []
  }
}

function walkLegacy(dir, out = []) {
  let xs; try { xs = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const x of xs) {
    const p = join(dir, x.name)
    if (x.isDirectory()) walkLegacy(p, out)
    else if (x.isFile() && x.name.endsWith('.jsonl')) out.push(p)
  }
  return out
}

function metaLegacy(file, account) {
  let text; try { text = readFileSync(file, 'utf8').slice(0, 128 * 1024) } catch { return null }
  let cwd = null, title = null, id = null
  for (const line of text.split('\n')) {
    try {
      const o = JSON.parse(line); const p = o.payload ?? o
      id ??= p.id ?? p.session_id ?? p.sessionId ?? p.threadId
      cwd ??= p.cwd ?? p.workspace ?? p.workingDirectory
      const content = p.message?.content ?? p.text ?? p.input ?? p.content
      const candidate = typeof content === 'string'
        ? content
        : Array.isArray(content) ? content.find(x => typeof x === 'string' || x?.text)?.text : null
      if (!title && candidate && !candidate.startsWith('<')) title = candidate.trim().slice(0, 120)
    } catch { /* linha não-JSON */ }
  }
  id ??= basename(file, '.jsonl').replace(/^rollout-/, '')
  if (!ID_RE.test(String(id)) || !title) return null
  let mtime = 0; try { mtime = statSync(file).mtimeMs } catch { /* arquivo sumiu */ }
  return {
    id: String(id), cwd: cwd || account.home || '', title, mtime, account: account.name,
    accountKind: account.kind, profileId: account.profileId, config_dir: account.config_dir, home: account.home,
  }
}

function scan() {
  const byId = new Map()
  for (const a of accounts()) {
    for (const item of scanMetadataCache(a)) {
      if (!byId.has(item.id)) byId.set(item.id, item)
    }
    const legacySessionsDir = join(a.config_dir, 'sessions')
    if (existsSync(legacySessionsDir)) {
      for (const file of walkLegacy(legacySessionsDir)) {
        const item = metaLegacy(file, a)
        if (item && !byId.has(item.id)) byId.set(item.id, item)
      }
    }
  }
  return [...byId.values()]
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 300)
}

export async function listAntigravitySessions() {
  /**
   * @register_router antigravity-sessions
   * @method GET
   * @description Sessões locais encontradas nas contas do Antigravity.
   */
  try { return { success: true, sessions: scan() } } catch (e) { return { success: false, error: e.message } }
}

export async function openAntigravitySession(req) {
  /**
   * @register_router antigravity-sessions/open
   * @method POST
   * @description Enfileira a retomada de uma sessão no Terminal. Body: { sessionId }.
   */
  const id = req.body?.sessionId
  if (!ID_RE.test(String(id || ''))) return { success: false, error: 'sessionId inválido' }
  const s = scan().find(x => x.id === id)
  if (!s) return { success: false, error: 'sessão não encontrada' }
  const profileId = s.accountKind === 'terminal' ? (s.profileId || 'default') : 'default'
  const bin = shq(resolveAntigravityBin(s.home))
  const env = s.accountKind === 'manual' ? `${ANTIGRAVITY.homeEnv}=${shq(s.home || s.config_dir)} ` : ''
  const resume = ANTIGRAVITY.resumeArgs(s.id).map(shq).join(' ')
  pending.push({ profileId, label: s.title, initCommand: `cd ${shq(s.cwd || '.')} && ${env}${bin} ${resume}`, ts: Date.now() })
  return { success: true }
}

export async function launchAntigravitySession(req) {
  /**
   * @register_router antigravity-sessions/launch
   * @method POST
   * @description Enfileira uma sessão nova no Terminal. Body: { kind: 'new', profileId?: string }.
   */
  if (req.body?.kind !== 'new') return { success: false, error: 'kind inválido' }
  const list = accounts()
  const requested = String(req.body?.profileId || '').replace(/^terminal:/, '')
  const chosen = (requested && list.find(a => a.profileId === requested)) || list.find(a => a.kind === 'terminal') || null
  const profileId = chosen?.profileId || requested || 'default'
  const bin = shq(resolveAntigravityBin(chosen?.home))
  pending.push({ profileId, label: 'Nova sessão Antigravity', initCommand: bin, ts: Date.now() })
  return { success: true, profileId }
}

export async function pendingAntigravitySessions() {
  /**
   * @register_router antigravity-sessions/pending
   * @method GET
   * @description Consumido pelo Terminal: drena os comandos enfileirados.
   */
  return { success: true, opens: pending.splice(0, pending.length) }
}
