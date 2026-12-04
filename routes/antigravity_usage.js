// Estado de login das contas Antigravity por perfil do Terminal, sem ler tokens
// nem consultar endpoints privados de billing.
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mergeWithTerminalAntigravityAccounts } from '../llm/terminal_accounts.js'
import { ANTIGRAVITY, hasAntigravityCredential } from '../llm/antigravity_cli.js'

const CONFIG_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent.config.json')

export async function antigravityUsage() {
  /**
   * @register_router antigravity-usage
   * @method GET
   * @description Estado de login e habilitação das contas Antigravity por perfil do Terminal.
   */
  let manual = [], disabled = new Set(), executionMode = 'api-controlled', gatewayEnabled = false
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    const cliPool = (cfg.llm?.pools ?? []).find(p => p.provider === ANTIGRAVITY.provider)
    const openaiPool = (cfg.llm?.pools ?? []).find(p => p.id === ANTIGRAVITY.openaiPoolId)
    manual = cliPool?.cli?.accounts ?? []
    disabled = new Set(Array.isArray(cliPool?.cli?.disabled_accounts) ? cliPool.cli.disabled_accounts : [])
    executionMode = cliPool?.cli?.execution_mode === 'antigravity-native' ? 'antigravity-native' : 'api-controlled'
    gatewayEnabled = Boolean(openaiPool?.enabled)
  } catch { /* config ausente — segue só com descoberta de perfis */ }

  const accounts = mergeWithTerminalAntigravityAccounts(manual).map(a => ({
    name: a.name,
    source: a.source ?? 'manual',
    logged_in: hasAntigravityCredential(a.config_dir),
    enabled: !disabled.has(a.name),
  }))
  return {
    success: true,
    accounts,
    logged_in: accounts.filter(a => a.logged_in).length,
    active_in_pool: accounts.filter(a => a.logged_in && a.enabled).length,
    execution_mode: executionMode,
    gateway_enabled: gatewayEnabled,
    quota_available: false,
    updatedAt: Math.floor(Date.now() / 1000),
    message: 'Login reconhecido via Terminal. O Agent nunca lê tokens OAuth.',
  }
}
