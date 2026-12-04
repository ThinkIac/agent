// terminal_accounts.js — descobre contas Claude Code já autenticadas nos perfis
// isolados do package `terminal` (packages/terminal/profiles/<perfil>/.claude), sem
// exigir registro manual pela tela Claude Accounts.
//
// Cada perfil de Terminal é um $HOME isolado (ver packages/terminal/index.js) — se
// `claude auth login` já rodou lá (dentro do terminal real da UI, ou via
// CLAUDE_CONFIG_DIR=<perfil>/.claude claude auth login), as credenciais ficam em
// <perfil>/.claude/.credentials.json. Essa checagem é read-only (só existência do
// arquivo, nunca conteúdo) — mesmo padrão de accountStatus() em routes/claude_accounts.js.

import { existsSync, readdirSync, readFileSync } from 'fs'
import { join, dirname } from 'path'
import { ANTIGRAVITY, hasAntigravityCredential, resolveAntigravityBin } from './antigravity_cli.js'
import { GEMINI } from './gemini_cli.js'
import { OPENCODE } from './opencode_cli.js'
import { fileURLToPath } from 'url'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const TERMINAL_PROFILES_DIR = join(PKG_DIR, '..', 'terminal', 'profiles')

// Mesma regra de packages/terminal/index.js — profileId vira caminho de diretório.
const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/

/** Lista perfis do Terminal que já têm login do Claude Code feito (conta ativa). */
export function discoverTerminalProfileAccounts() {
  if (!existsSync(TERMINAL_PROFILES_DIR)) return []

  let entries
  try {
    entries = readdirSync(TERMINAL_PROFILES_DIR, { withFileTypes: true })
  } catch {
    return []
  }

  return entries
    .filter(d => d.isDirectory() && PROFILE_NAME_RE.test(d.name))
    .map(d => {
      const home = join(TERMINAL_PROFILES_DIR, d.name)
      return {
        name: `terminal:${d.name}`,
        // config_dir só serve pra checar login (.credentials.json). Pra USAR a
        // conta, quem consome isto deve setar HOME=home (nunca CLAUDE_CONFIG_DIR
        // pra este subdiretório) — o login foi feito com HOME=<perfil> puro, e o
        // Claude Code guarda o estado de "pasta confiada"/onboarding num
        // <perfil>/.claude.json IRMÃO desta pasta, não dentro dela. Apontar
        // CLAUDE_CONFIG_DIR aqui faz o Claude Code procurar esse companheiro em
        // <perfil>/.claude/.claude.json (que não existe) e agir como se a pasta
        // nunca tivesse sido confiada — reaparece como se fosse a primeira vez.
        config_dir: join(home, '.claude'),
        home,
        source: 'terminal-profile',
      }
    })
    .filter(a => existsSync(join(a.config_dir, '.credentials.json')))
}

/**
 * Junta contas registradas manualmente (tela Claude Accounts / agent.config.json)
 * com as auto-descobertas nos perfis do Terminal, sem duplicar por config_dir.
 * Em conflito, a conta manual prevalece (permite override explícito).
 */
export function mergeWithTerminalAccounts(manualAccounts = []) {
  const discovered = discoverTerminalProfileAccounts()
  if (!discovered.length) return manualAccounts

  const known = new Set(manualAccounts.map(a => a.config_dir))
  return [...manualAccounts, ...discovered.filter(a => !known.has(a.config_dir))]
}

// Codex usa $CODEX_HOME quando definido e, caso contrário, ~/.codex. Como o
// Terminal troca HOME por perfil, cada perfil já possui naturalmente uma conta
// Codex isolada em <perfil>/.codex. A checagem é propositalmente só de
// existência: auth.json nunca é lido, copiado ou devolvido pela API.
export function discoverTerminalCodexAccounts() {
  if (!existsSync(TERMINAL_PROFILES_DIR)) return []
  let entries
  try { entries = readdirSync(TERMINAL_PROFILES_DIR, { withFileTypes: true }) } catch { return [] }

  return entries
    .filter(d => d.isDirectory() && PROFILE_NAME_RE.test(d.name))
    .map(d => {
      const home = join(TERMINAL_PROFILES_DIR, d.name)
      const config_dir = join(home, '.codex')
      return { name: `terminal:${d.name}`, config_dir, home, source: 'terminal-profile' }
    })
    .filter(a => existsSync(join(a.config_dir, 'auth.json')))
}

export function mergeWithTerminalCodexAccounts(manualAccounts = []) {
  const discovered = discoverTerminalCodexAccounts()
  const known = new Set(manualAccounts.map(a => a.config_dir))
  return [...manualAccounts, ...discovered.filter(a => !known.has(a.config_dir))]
}

/**
 * Modelos que o próprio Codex CLI anunciou para contas autenticadas do
 * Terminal. O cache é apenas um catálogo público da CLI: nunca lemos nem
 * expomos auth.json. Falhas e caches ausentes deixam a lista vazia para que o
 * catálogo estático configurado no Agent continue funcionando.
 */
export function discoverTerminalCodexModels(accounts = discoverTerminalCodexAccounts()) {
  const byId = new Map()
  for (const account of accounts) {
    try {
      const cache = JSON.parse(readFileSync(join(account.config_dir, 'models_cache.json'), 'utf8'))
      for (const item of Array.isArray(cache?.models) ? cache.models : []) {
        const id = String(item?.slug ?? '').trim()
        if (!id || byId.has(id)) continue
        byId.set(id, {
          id,
          name: String(item.display_name ?? id),
          purpose: {
            name: 'Codex CLI',
            description: String(item.description ?? '').trim(),
          },
        })
      }
    } catch {
      // Um cache em atualização não pode derrubar a descoberta das outras contas.
    }
  }
  return [...byId.values()]
}

// O Antigravity CLI (`agy`) isola contas por $HOME em <perfil>/.gemini/antigravity-cli
// (mantendo fallback legado para <perfil>/.antigravity). A checagem é só de
// existência do arquivo de credencial — o conteúdo nunca é aberto.
export function discoverTerminalAntigravityAccounts(profilesDir = TERMINAL_PROFILES_DIR) {
  if (!existsSync(profilesDir)) return []
  let entries
  try { entries = readdirSync(profilesDir, { withFileTypes: true }) } catch { return [] }

  return entries
    .filter(d => d.isDirectory() && PROFILE_NAME_RE.test(d.name))
    .map(d => {
      const home = join(profilesDir, d.name)
      const primaryDir = join(home, ANTIGRAVITY.homeDirName)
      const legacyDir = join(home, ANTIGRAVITY.legacyHomeDirName || '.antigravity')
      const config_dir = hasAntigravityCredential(primaryDir)
        ? primaryDir
        : hasAntigravityCredential(legacyDir)
          ? legacyDir
          : primaryDir
      return {
        name: `terminal:${d.name}`,
        config_dir,
        home,
        bin: resolveAntigravityBin(home, profilesDir),
        source: 'terminal-profile',
      }
    })
    .filter(a => hasAntigravityCredential(a.config_dir))
}

export function mergeWithTerminalAntigravityAccounts(manualAccounts = [], profilesDir = TERMINAL_PROFILES_DIR) {
  const discovered = discoverTerminalAntigravityAccounts(profilesDir)
  const known = new Set(manualAccounts.map(a => a.config_dir))
  return [...manualAccounts, ...discovered.filter(a => !known.has(a.config_dir))]
}

// Gemini CLI: estado em <HOME>/.gemini, sem env var de home própria — o
// isolamento por perfil vem do HOME que o Terminal já troca. Login OAuth grava
// oauth_creds.json; a checagem é só de existência, o arquivo nunca é lido.
export function discoverTerminalGeminiAccounts() {
  if (!existsSync(TERMINAL_PROFILES_DIR)) return []
  let entries
  try { entries = readdirSync(TERMINAL_PROFILES_DIR, { withFileTypes: true }) } catch { return [] }

  return entries
    .filter(d => d.isDirectory() && PROFILE_NAME_RE.test(d.name))
    .map(d => {
      const home = join(TERMINAL_PROFILES_DIR, d.name)
      return { name: `terminal:${d.name}`, config_dir: join(home, GEMINI.homeDirName), home, source: 'terminal-profile' }
    })
    .filter(a => existsSync(join(a.config_dir, GEMINI.credentialFile)))
}

export function mergeWithTerminalGeminiAccounts(manualAccounts = []) {
  const discovered = discoverTerminalGeminiAccounts()
  const known = new Set(manualAccounts.map(a => a.config_dir))
  return [...manualAccounts, ...discovered.filter(a => !known.has(a.config_dir))]
}

// OpenCode CLI: estado em <HOME>/.local/share/opencode/auth.json.
// O Terminal troca HOME por perfil, então cada perfil tem contas OpenCode isoladas.
// `auth.json` contém as credenciais dos providers em formato JSON.
export function discoverTerminalOpencodeAccounts() {
  if (!existsSync(TERMINAL_PROFILES_DIR)) return []
  let entries
  try { entries = readdirSync(TERMINAL_PROFILES_DIR, { withFileTypes: true }) } catch { return [] }

  return entries
    .filter(d => d.isDirectory() && PROFILE_NAME_RE.test(d.name))
    .map(d => {
      const home = join(TERMINAL_PROFILES_DIR, d.name)
      const authFile = join(home, OPENCODE.dataDir, OPENCODE.credentialFile)
      return { name: `terminal:${d.name}`, config_dir: authFile, home, source: 'terminal-profile' }
    })
    .filter(a => existsSync(a.config_dir))
}

export function mergeWithTerminalOpencodeAccounts(manualAccounts = []) {
  const discovered = discoverTerminalOpencodeAccounts()
  const known = new Set(manualAccounts.map(a => a.config_dir))
  return [...manualAccounts, ...discovered.filter(a => !known.has(a.config_dir))]
}
