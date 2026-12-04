import { saveConfig as persistAgentConfig, normalizeConfig } from '../utils/config.js'
// Registro e estado das contas do Antigravity CLI (`agy`). A autenticação é sempre
// feita no Terminal; este módulo nunca lê o conteúdo do arquivo de credencial — só
// checa que ele existe. Layout do CLI é configurável em llm/antigravity_cli.js.
import { readFileSync } from 'fs'
import { join, dirname, resolve, isAbsolute } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'
import { clearConfigCache } from '../utils/config.js'
import { mergeWithTerminalAntigravityAccounts } from '../llm/terminal_accounts.js'
import { ANTIGRAVITY, antigravityHomeFromConfigDir, antigravityLoginCommand, hasAntigravityCredential } from '../llm/antigravity_cli.js'
import { buildSlots } from '../llm/llm_keys.js'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_FILE = join(PKG_DIR, 'agent.config.json')
const POOL_NAME = ANTIGRAVITY.pool
const NAME_RE = /^[a-z0-9_-]+$/i
const VALID_MODES = new Set(['api-controlled', 'runtime-controlled', 'antigravity-native'])

const load = () => normalizeConfig(JSON.parse(readFileSync(CONFIG_FILE, 'utf8')))
function save(config) { persistAgentConfig(config); clearConfigCache() }
function expandHome(p) { return p === '~' ? homedir() : p?.startsWith('~/') ? join(homedir(), p.slice(2)) : p }
function status(dir) { return hasAntigravityCredential(expandHome(dir)) ? 'logged_in' : 'pending_login' }
function normalizeMode(value) {
  return value === 'antigravity-native' ? 'antigravity-native' : 'api-controlled'
}

function poolFor(config, create = false) {
  config.llm ??= {}; config.llm.pools ??= []
  let pool = config.llm.pools.find(p => p.name === POOL_NAME) ?? config.llm.pools.find(p => p.provider === ANTIGRAVITY.provider)
  if (!pool && create) {
    pool = { name: POOL_NAME, provider: ANTIGRAVITY.provider, model: null, enabled: false,
      cli: { timeout_ms: null, execution_mode: 'api-controlled', accounts: [] },
      _comment: `Contas do Antigravity CLI (perfis do Terminal + manuais). O consumo padrão acontece via pool HTTP OpenAI-compatible (${ANTIGRAVITY.openaiPoolId}).` }
    config.llm.pools.push(pool)
  }
  if (pool) { pool.cli ??= {}; pool.cli.accounts ??= [] }
  return pool
}

function openaiPoolFor(config) {
  return (config.llm?.pools ?? []).find(p => p.id === ANTIGRAVITY.openaiPoolId || p.name === ANTIGRAVITY.openaiPoolName) ?? null
}

function state(config) {
  const pool = poolFor(config)
  const openaiPool = openaiPoolFor(config)
  const disabledAccounts = new Set(Array.isArray(pool?.cli?.disabled_accounts) ? pool.cli.disabled_accounts : [])
  const accounts = mergeWithTerminalAntigravityAccounts(pool?.cli?.accounts ?? []).map(a => ({
    name: a.name,
    home: a.home ?? antigravityHomeFromConfigDir(expandHome(a.config_dir)),
    config_dir: a.config_dir,
    source: a.source ?? 'manual',
    status: status(a.config_dir),
    enabled: !disabledAccounts.has(a.name),
    login_command: antigravityLoginCommand(expandHome(a.config_dir)),
  }))
  const fallbackProviders = [...new Set(buildSlots(config)
    .filter(slot => slot.provider !== ANTIGRAVITY.provider && slot.poolName !== ANTIGRAVITY.openaiPoolId)
    .map(slot => slot.provider))]
  return {
    success: true,
    pool_enabled: Boolean(openaiPool?.enabled || pool?.enabled),
    cli_pool_enabled: !!pool?.enabled,
    openai_pool_enabled: !!openaiPool?.enabled,
    execution_mode: normalizeMode(pool?.cli?.execution_mode),
    model: openaiPool?.model ?? pool?.model ?? null,
    accounts,
    cli_binary: ANTIGRAVITY.bin,
    fallback_providers: fallbackProviders,
  }
}

export async function listAntigravityAccounts() {
  /**
   * @register_router antigravity-accounts
   * @method GET
   * @description Contas do Antigravity CLI (perfis do Terminal + manuais), modo de execução e estado do pool.
   */
  try { return state(load()) } catch (e) { return { success: false, error: e.message } }
}

export async function addAntigravityAccount(req) {
  /**
   * @register_router antigravity-accounts
   * @method POST
   * @description Registra uma conta manual. Body: { name, config_dir? }.
   */
  const { name, config_dir } = req.body ?? {}
  if (!name || !NAME_RE.test(name)) return { success: false, error: 'name inválido' }
  try {
    const config = load(), pool = poolFor(config, true)
    if (pool.cli.accounts.some(a => a.name === name)) return { success: false, error: 'Conta já registrada.' }
    const defaultHome = join(homedir(), `.antigravity-${name}`)
    const rawDir = config_dir?.trim() ? expandHome(config_dir.trim()) : join(defaultHome, ANTIGRAVITY.homeDirName)
    if (!isAbsolute(rawDir) || resolve(rawDir) === '/' || resolve(rawDir).startsWith('/etc') || resolve(rawDir).startsWith('/usr')) return { success: false, error: 'config_dir inválido.' }
    pool.cli.accounts.push({ name, config_dir: rawDir }); save(config); return state(config)
  } catch (e) { return { success: false, error: e.message } }
}

export async function removeAntigravityAccount(req) {
  /**
   * @register_router antigravity-accounts/:name
   * @method DELETE
   * @description Remove uma conta manual (perfis do Terminal não são removíveis daqui).
   */
  try {
    const config = load(), pool = poolFor(config)
    if (!pool) return { success: false, error: `Pool ${ANTIGRAVITY.provider} não existe.` }
    const before = pool.cli.accounts.length
    pool.cli.accounts = pool.cli.accounts.filter(a => a.name !== req.params?.name)
    if (before === pool.cli.accounts.length) return { success: false, error: 'Conta não encontrada.' }
    pool.cli.disabled_accounts = (pool.cli.disabled_accounts ?? []).filter(name => name !== req.params?.name)
    if (!pool.cli.accounts.length && !mergeWithTerminalAntigravityAccounts([]).length) pool.enabled = false
    save(config); return state(config)
  } catch (e) { return { success: false, error: e.message } }
}

export async function toggleAntigravityAccount(req) {
  /**
   * @register_router antigravity-accounts/:name/status
   * @method PATCH
   * @description Liga/pausa uma conta específica na rotação do Antigravity. Body: { enabled: boolean }.
   */
  try {
    const config = load(), pool = poolFor(config, true)
    const name = req.params?.name
    const account = mergeWithTerminalAntigravityAccounts(pool.cli.accounts).find(item => item.name === name)
    if (!account) return { success: false, error: 'Perfil não encontrado.' }
    const disabled = new Set(Array.isArray(pool.cli.disabled_accounts) ? pool.cli.disabled_accounts : [])
    if (req.body?.enabled === false) disabled.add(name)
    else disabled.delete(name)
    pool.cli.disabled_accounts = [...disabled]
    save(config)
    return state(config)
  } catch (e) { return { success: false, error: e.message } }
}

export async function setAntigravityExecutionMode(req) {
  /**
   * @register_router antigravity-accounts/execution-mode
   * @method PATCH
   * @description Define o modo de execução: 'api-controlled' (padrão) ou 'antigravity-native' (próprio harness).
   */
  const raw = req.body?.execution_mode
  if (!VALID_MODES.has(raw)) {
    return { success: false, error: 'execution_mode inválido.' }
  }
  try {
    const config = load(), pool = poolFor(config, true)
    pool.cli.execution_mode = normalizeMode(raw)
    save(config)
    return state(config)
  } catch (e) { return { success: false, error: e.message } }
}

export async function toggleAntigravityPool(req) {
  /**
   * @register_router antigravity-accounts/pool
   * @method PATCH
   * @description Liga/desliga o pool Antigravity (preferindo antigravity-openai quando presente). Body: { enabled: boolean }.
   */
  try {
    const config = load(), pool = poolFor(config, true)
    const openaiPool = openaiPoolFor(config)
    const wantEnabled = !!req.body?.enabled
    if (wantEnabled && !mergeWithTerminalAntigravityAccounts(pool.cli.accounts).some(a => status(a.config_dir) === 'logged_in')) {
      return { success: false, error: 'Faça login em um perfil do Terminal antes de habilitar o provider.' }
    }
    if (openaiPool) {
      openaiPool.enabled = wantEnabled
      pool.enabled = false
    } else {
      pool.enabled = wantEnabled
    }
    save(config); return state(config)
  } catch (e) { return { success: false, error: e.message } }
}
