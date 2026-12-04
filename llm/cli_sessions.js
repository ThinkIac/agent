// cli_sessions.js — Sessão Claude Code NATIVA e persistente por sessão de chat.
//
// PROBLEMA que este módulo resolve (ver diagnóstico da integração claude-cli):
// até aqui, cada turno do chat spawnava um `claude -p -` novo e STATELESS, com
// todo o histórico da Agent re-achatado (e re-podado pelo contextRefiner) no
// stdin. O Claude Code perdia o próprio estado nativo entre turnos — TODOs,
// cache de arquivos lidos, plan mode, compactação — que é justamente o que o
// torna capaz quando rodado direto no terminal. Resultado: multi-turno degrada.
//
// SOLUÇÃO: amarrar cada sessão de chat da Agent a uma sessão Claude Code real,
// identificada por um UUID estável. No 1º turno passamos `--session-id <uuid>`
// (semeando a sessão com o histórico que a Agent já tem); nos turnos seguintes
// passamos `--resume <uuid>` e mandamos SÓ a mensagem nova — o Claude mantém seu
// próprio contexto nativo. O transcript canônico passa a viver no `.jsonl` do
// Claude (em ~/.claude/projects/... por conta/cwd); a Agent vira espelho p/ UI.
//
// Também fixamos um CWD determinístico por sessão (workspace dedicado), pra as
// tools de shell/arquivo do Claude não rodarem do cwd imprevisível do processo
// Node da Agent (que herdava CLAUDE.md/skills de repos aleatórios — ver nota em
// llm_keys.js buildArgs).
//
// O mapa é persistido em disco (memory/cli_sessions.json) pra sobreviver a
// restart do servidor — o `.jsonl` do Claude sobrevive em disco do mesmo jeito,
// então `--resume` continua válido depois de reiniciar.

import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { userInfo } from 'node:os'

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
// Caminhos sobrescrevíveis por env (deploy pode relocar; testes isolam o store).
const STORE_FILE = process.env.AGENT_CLI_SESSIONS_FILE
  || join(PKG_DIR, '..', 'memory', 'cli_sessions.json')
// Workspace por sessão: cwd determinístico onde Bash/Read/Write/Edit do Claude
// operam. Fica FORA da árvore do repositório de propósito: o Claude Code resolve
// o "projeto" subindo a árvore a partir do cwd, então um workspace dentro do
// repo faria ele herdar o CLAUDE.md/skills/settings de apps/thinkiac (e cuspir o
// aviso "workspace has not been trusted" em todo turno) — justamente o cwd
// imprevisível que esta feature veio eliminar. userInfo().homedir vem do passwd,
// não do env: HOME é trocado por perfil de conta e aponta pra dentro do repo.
const WORKSPACE_ROOT = process.env.AGENT_CLI_WORKSPACE_ROOT
  || join(userInfo().homedir, '.agent', 'cli-workspaces')

// map em memória: `${provider}:${sessionId}` -> record. Espelha o STORE_FILE.
/** @type {Map<string, {uuid:string, cwd:string, createdAt:string, lastUsed:string, turns:number}>} */
let store = null

function keyOf(provider, sessionId) {
  return `${provider}:${sessionId}`
}

function load() {
  if (store) return store
  store = new Map()
  try {
    if (existsSync(STORE_FILE)) {
      const raw = JSON.parse(readFileSync(STORE_FILE, 'utf8'))
      for (const [k, v] of Object.entries(raw || {})) {
        if (v && typeof v.uuid === 'string') store.set(k, v)
      }
    }
  } catch (e) {
    // Store corrompido não pode derrubar o chat — começa vazio e sobrescreve.
    console.warn(`[cli_sessions] falha ao ler ${STORE_FILE}, começando vazio: ${e.message}`)
  }
  return store
}

function persist() {
  try {
    const dir = dirname(STORE_FILE)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const obj = {}
    for (const [k, v] of load()) obj[k] = v
    writeFileSync(STORE_FILE, JSON.stringify(obj, null, 2))
  } catch (e) {
    // Persistência é best-effort: se falhar, o mapa em memória ainda serve o
    // resto do processo (só não sobrevive a restart). Não derruba o turno.
    console.warn(`[cli_sessions] falha ao gravar ${STORE_FILE}: ${e.message}`)
  }
}

function sanitize(sessionId) {
  return String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'default'
}

/**
 * Garante o cwd (workspace) determinístico de uma sessão e o cria em disco.
 * @returns {string} caminho absoluto do workspace
 */
export function ensureSessionWorkspace(sessionId) {
  const cwd = join(WORKSPACE_ROOT, sanitize(sessionId))
  try {
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true })
  } catch (e) {
    console.warn(`[cli_sessions] não consegui criar workspace ${cwd}: ${e.message}`)
  }
  return cwd
}

/**
 * Registro da sessão CLI de (provider, sessionId), criando um se não existir.
 * @param {string} provider  ex.: 'claude-cli'
 * @param {string} sessionId sessão de chat da Agent
 * @returns {{ uuid:string, cwd:string, isNew:boolean, turns:number }}
 *   isNew=true no 1º uso (usar `--session-id`); false depois (usar `--resume`).
 */
export function ensureCliSession(provider, sessionId) {
  const m = load()
  const key = keyOf(provider, sessionId)
  const cwd = ensureSessionWorkspace(sessionId)
  const existing = m.get(key)
  // A sessão nativa do Claude é escopada ao cwd (o .jsonl vive sob o projeto
  // daquele diretório). Se o WORKSPACE_ROOT mudou (ex.: migração pra fora do
  // repo), o UUID antigo é irretomável daqui: recomeça limpo em vez de emitir
  // um `--resume` fadado a falhar.
  if (existing && existing.uuid && existing.cwd && existing.cwd !== cwd) {
    m.delete(key)
  } else if (existing && existing.uuid) {
    if (!existing.cwd) existing.cwd = cwd
    return { uuid: existing.uuid, cwd: existing.cwd, isNew: false, turns: existing.turns || 0 }
  }
  const rec = {
    uuid: randomUUID(),
    cwd,
    createdAt: new Date().toISOString(),
    lastUsed: new Date().toISOString(),
    turns: 0,
  }
  m.set(key, rec)
  persist()
  return { uuid: rec.uuid, cwd: rec.cwd, isNew: true, turns: 0 }
}

/** Marca um turno concluído (lastUsed/turns) pra observabilidade. */
export function touchCliSession(provider, sessionId) {
  const m = load()
  const rec = m.get(keyOf(provider, sessionId))
  if (!rec) return
  rec.lastUsed = new Date().toISOString()
  rec.turns = (rec.turns || 0) + 1
  persist()
}

/**
 * "Novo chat": esquece o UUID atual pra o próximo turno começar uma sessão
 * Claude Code limpa. O workspace em disco é preservado (histórico de arquivos).
 * @returns {boolean} true se havia sessão registrada
 */
export function resetCliSession(provider, sessionId) {
  const m = load()
  const key = keyOf(provider, sessionId)
  if (!m.has(key)) return false
  m.delete(key)
  persist()
  return true
}

/** Metadados da sessão CLI, ou null. Não cria nada. */
export function peekCliSession(provider, sessionId) {
  const m = load()
  return m.get(keyOf(provider, sessionId)) || null
}

// ── Serialização por sessão ──────────────────────────────────────────────────
// `--resume <uuid>` sobre a mesma sessão de dois turnos concorrentes corromperia
// o transcript nativo. Serializamos as chamadas por sessão: um turno espera o
// anterior terminar. Encadeamento de promises por chave (simples e suficiente
// pra chat, onde turnos concorrentes na mesma sessão são raros).
const locks = new Map() // key -> Promise da última operação em voo

/**
 * Roda `fn` com exclusão mútua sobre (provider, sessionId).
 * @template T
 * @param {string} provider
 * @param {string} sessionId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withCliSessionLock(provider, sessionId, fn) {
  const key = keyOf(provider, sessionId)
  const prev = locks.get(key) || Promise.resolve()
  // A próxima operação só roda depois que a anterior liquidar (sucesso OU erro).
  const run = prev.then(() => fn(), () => fn())
  // O elo do lock nunca rejeita (senão a fila inteira quebraria); o valor/erro
  // real vai por `run` pra quem chamou.
  const link = run.then(() => {}, () => {})
  locks.set(key, link)
  // Quando esta for a última da fila, remove a chave pra o Map não crescer.
  link.then(() => { if (locks.get(key) === link) locks.delete(key) })
  return run
}
