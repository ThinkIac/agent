// antigravity_cli.js — ÚNICO ponto de verdade sobre o formato do Antigravity CLI (`agy`).
//
// Layout verificado contra o binário real `agy` (Google Antigravity CLI):
//   - binário `agy` em `<home>/.local/bin/agy` (instalação por perfil) ou no PATH;
//   - estado isolado por `$HOME` em `<home>/.gemini/antigravity-cli`;
//   - login OAuth gravado em `<configDir>/antigravity-oauth-token` (nunca lido, só
//     checado por existência — mantendo `auth.json` como fallback legado);
//   - metadados de sessões em `<configDir>/cache/conversation_metadata.json` e
//     transcritos em `<configDir>/brain/<id>/.system_generated/logs/transcript.jsonl`;
//   - modo headless NDJSON bidirecional em `--input-format stream-json --output-format stream-json`.

import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PROFILES_DIR = join(PKG_DIR, '..', 'terminal', 'profiles')

export const ANTIGRAVITY = {
  /** Nome do pool/provider "modo cli" legado no agent.config.json. */
  pool: 'antigravity-cli',
  provider: 'antigravity-cli',

  /** Pool HTTP OpenAI-compatible padrão gerenciado por packages/antigravity. */
  openaiPoolId: 'antigravity-openai',
  openaiPoolName: 'Antigravity (OpenAI API)',
  defaultGatewayUrl: `http://127.0.0.1:${process.env.ANTIGRAVITY_API_PORT || 8082}/v1`,

  /** Binário do CLI. */
  bin: process.env.AGENT_ANTIGRAVITY_BIN || 'agy',

  /** Env var que isola a conta (o `agy` deriva `.gemini/antigravity-cli` de `$HOME`). */
  homeEnv: process.env.AGENT_ANTIGRAVITY_HOME_ENV || 'HOME',

  /** Pasta de estado dentro de um `$HOME` (perfil do Terminal). */
  homeDirName: process.env.AGENT_ANTIGRAVITY_DIR || '.gemini/antigravity-cli',
  legacyHomeDirName: '.antigravity',

  /** Arquivo cuja simples existência indica "login feito". Conteúdo nunca é lido. */
  credentialFile: process.env.AGENT_ANTIGRAVITY_CRED || 'antigravity-oauth-token',
  legacyCredentialFile: 'auth.json',

  /** Subpasta com sessões/artefatos locais. */
  sessionsDirName: process.env.AGENT_ANTIGRAVITY_SESSIONS || 'brain',

  /** Modelo default do slot. */
  defaultModel: process.env.AGENT_ANTIGRAVITY_MODEL || 'gemini-4-carbon-medium',

  /** Execução headless via NDJSON no stdin/stdout (prompt nunca vai em argv). */
  execArgs: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'],

  /** Subcomando de login interativo no Terminal. */
  loginArgs: ['acp', '--login'],

  /** Como retomar uma conversa existente pelo id no Terminal. */
  resumeArgs: (id) => ['--conversation', id],

  /** Streaming já está embutido em execArgs (`--output-format stream-json`). */
  streamFlag: process.env.AGENT_ANTIGRAVITY_STREAM_FLAG || null,
}

/** Deriva o diretório `$HOME` a partir do `config_dir` da conta. */
export function antigravityHomeFromConfigDir(configDir) {
  if (!configDir) return null
  const normalized = String(configDir).replace(/\/+$/, '')
  if (normalized.endsWith('/.gemini/antigravity-cli')) return dirname(dirname(normalized))
  if (normalized.endsWith('/.antigravity')) return dirname(normalized)
  return normalized
}

/** Checa apenas a existência do marcador de login (nunca lê o conteúdo). */
export function hasAntigravityCredential(configDir) {
  if (!configDir) return false
  return (
    existsSync(join(configDir, ANTIGRAVITY.credentialFile)) ||
    existsSync(join(configDir, ANTIGRAVITY.legacyCredentialFile))
  )
}

/**
 * Resolve o caminho executável do `agy` para um perfil:
 * 1) Override explícito `AGENT_ANTIGRAVITY_BIN` (se caminho absoluto existente);
 * 2) `<home>/.local/bin/agy` do próprio perfil;
 * 3) `<outro-perfil>/.local/bin/agy` (permite criar novos perfis sem reinstalar o binário);
 * 4) `ANTIGRAVITY.bin` (`agy`) no `$PATH` do sistema.
 */
export function resolveAntigravityBin(home = null, profilesDir = DEFAULT_PROFILES_DIR) {
  if (process.env.AGENT_ANTIGRAVITY_BIN) return process.env.AGENT_ANTIGRAVITY_BIN
  if (home) {
    const localBin = join(home, '.local', 'bin', 'agy')
    if (existsSync(localBin)) return localBin
  }
  if (profilesDir && existsSync(profilesDir)) {
    try {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const candidate = join(profilesDir, entry.name, '.local', 'bin', 'agy')
        if (existsSync(candidate)) return candidate
      }
    } catch { /* fallback para PATH */ }
  }
  return ANTIGRAVITY.bin
}

/** Comando de login pra exibir na UI de uma conta ainda não autenticada. */
export function antigravityLoginCommand(configDir) {
  const home = antigravityHomeFromConfigDir(configDir) || configDir
  const bin = resolveAntigravityBin(home)
  const sub = ANTIGRAVITY.loginArgs.length ? ` ${ANTIGRAVITY.loginArgs.join(' ')}` : ''
  return `${ANTIGRAVITY.homeEnv}=${home} ${bin}${sub}`
}
