import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'memory', 'session_models.json')
let cache = null

function load() {
  if (cache) return cache
  try { cache = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {} } catch { cache = {} }
  return cache
}

function save(next) {
  const temporary = `${FILE}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(FILE), { recursive: true })
    writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8')
    renameSync(temporary, FILE)
  } catch (error) {
    try { unlinkSync(temporary) } catch {}
    throw error
  }
}

export function getModelOverride(sessionId) { return load()[sessionId] ?? null }
export function setModelOverride(sessionId, model) {
  if (!sessionId) throw new Error('sessionId é obrigatório')
  const next = { ...load() }
  if (model && model !== 'auto') next[sessionId] = String(model)
  else delete next[sessionId]
  save(next)
  cache = next
  return getModelOverride(sessionId)
}
