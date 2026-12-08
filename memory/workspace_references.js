import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { db } from '../../memory/lib/db.js'
import { findOrCreateEntity, relate } from '../../memory/lib/graph.js'

const aliasType = 'workspace-reference'
const componentType = 'workspace-component'
const packageType = 'workspace-package'
const termPattern = /^[\p{L}][\p{L}\p{N}_-]{1,39}(?: [\p{L}][\p{L}\p{N}_-]{1,39}){0,3}$/u
const sourcePattern = /^packages\/([a-z0-9-]+)\/(?:[\w-]+\/)*[\w.-]+\.(?:svelte|vue|jsx|tsx|js|ts|mjs|css)$/u
const sensitive = /(?:(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)[\w-]+|Bearer\s+\S+|\b(?:token|password|senha|secret|api[_-]?key|credentials?|credenciais?)\b|[A-Za-z0-9]{32,})/i
const ignored = new Set(['node_modules', 'dist', 'build', 'data', 'coverage', 'vendor'])
const normalize = value => value.normalize('NFC').toLowerCase()
const hash = value => createHash('sha256').update(value).digest('hex')
const words = value => normalize(value).match(/[\p{L}\p{N}_-]+/gu) || []
const mentions = (text, term) => (' ' + words(text).join(' ') + ' ').includes(' ' + words(term).join(' ') + ' ')

function readState(entity, fallback) {
  try { return JSON.parse(entity?.summary) ?? fallback } catch { return fallback }
}

export function referenceWorkspace(cwd, defaultRoot) {
  try {
    const dir = realpathSync(cwd || defaultRoot)
    const root = realpathSync(defaultRoot)
    if (dir === root) return root
    try { if (statSync(join(dir, 'packages')).isDirectory() && !root.startsWith(dir + sep)) return dir } catch {}
    return dir.startsWith(root + sep) || root.startsWith(dir + sep) ? root : null
  } catch { return null }
}

function verified(root, path) {
  if (!sourcePattern.test(path) || sensitive.test(path)) return false
  try {
    const full = resolve(root, path)
    return realpathSync(full) === full && statSync(full).isFile()
  } catch { return false }
}

function findSource(root, scope, matches) {
  if (!/^[a-z0-9-]+$/.test(scope)) return null
  const dirs = ['packages/' + scope]
  const found = []
  let budget = 3000
  while (dirs.length && budget > 0) {
    const dir = dirs.pop()
    let entries
    try {
      const full = resolve(root, dir)
      if (realpathSync(full) !== full) continue
      entries = readdirSync(full, { withFileTypes: true })
    } catch { continue }
    for (const entry of entries) {
      if (--budget < 0) break
      const path = dir + '/' + entry.name
      if (entry.isDirectory() && /^[\w-]+$/.test(entry.name) && !ignored.has(entry.name)) dirs.push(path)
      if (entry.isFile() && matches(entry.name) && verified(root, path)) found.push(path)
      if (found.length > 1) return null
    }
  }
  return budget > 0 ? found[0] || null : null
}

function qualifier(root, request, term) {
  const text = words(request).join(' ')
  const key = words(term).join(' ')
  const connectors = '(?:do|da|de|no|na|em|of|in|from)'
  const after = (' ' + text + ' ').match(new RegExp(' ' + key + ' ' + connectors + ' ([a-z0-9-]+) '))
  const before = (' ' + text + ' ').match(new RegExp(' ([a-z0-9-]+) ' + key + ' '))
  for (const scope of [after?.[1], before?.[1]]) {
    if (!scope) continue
    try { if (statSync(join(root, 'packages', scope)).isDirectory()) return scope } catch {}
  }
  return null
}

const durableCue = /\b(?:prefir[oa]|prefer\p{L}*|sempre|nunca|decid\p{L}*|adot\p{L}*|padroniz\p{L}*|padrão|doravante|evit\p{L}*|depend\p{L}*|integra\p{L}*|substitui\p{L}*|always|never|decid\w*|default|standardiz\w*)\b|a partir de agora|daqui em diante|faz parte|pertence|part of/iu
const predicates = new Set(['part_of', 'depends_on', 'uses', 'replaces', 'integrates_with'])
const learningType = 'workspace-learning'
const learningSlug = /^[a-z0-9-]{2,60}$/

function learningKey(root, subject) {
  return hash(JSON.stringify([root, subject]))
}

function endpoint(root, path) {
  if (typeof path !== 'string' || sensitive.test(path)) return null
  const scope = /^packages\/([a-z0-9-]+)$/.exec(path)?.[1]
  if (scope) {
    try {
      const full = resolve(root, path)
      if (realpathSync(full) === full && statSync(full).isDirectory()) {
        return { label: scope, path, name: hash(root) + '/' + scope, type: packageType }
      }
    } catch {}
    return null
  }
  if (!verified(root, path)) return null
  const label = basename(path).replace(/\.[^.]+$/, '')
  const scopeName = sourcePattern.exec(path)[1]
  return { label, path, name: hash(root) + '/' + scopeName + '/' + basename(path), type: componentType }
}

async function learnWorkspaceRecord({ root, subject, request, sessionId, turnId }, proposal) {
  const { kind, key, topic, value, evidence, explicit, from, to, predicate } = proposal
  if (typeof evidence !== 'string' || evidence.length < 8 || evidence.length > 240 ||
    sensitive.test(evidence) || !request.includes(evidence) || /[\r\n]/.test(evidence)) return

  let record
  let endpoints
  if (kind === 'relation') {
    const left = endpoint(root, from)
    const right = endpoint(root, to)
    if (!left || !right || left.name === right.name || !predicates.has(predicate)) return
    if ([left, right].some(item => item.type === componentType &&
      findSource(root, sourcePattern.exec(item.path)[1], name => name === basename(item.path)) !== item.path)) return
    if (![left, right].every(item => mentions(evidence, item.label) || evidence.includes(item.path))) return
    endpoints = [left, right]
    record = { kind, key: JSON.stringify([left.name, predicate, right.name]), from, to, predicate }
  } else {
    if (!['preference', 'decision'].includes(kind) ||
      ![key, value].every(item => typeof item === 'string' && learningSlug.test(item) && !sensitive.test(item))) return
    const communication = kind === 'preference' && topic === null
    if (!communication && (typeof topic !== 'string' || !termPattern.test(topic) || !mentions(evidence, topic))) return
    record = { kind, key: JSON.stringify([topic ? normalize(topic) : null, key]), topic, value, evidence }
  }

  const entity = await findOrCreateEntity({ name: learningKey(root, subject), type: learningType })
  const state = readState(entity, { records: [] })
  const sameSlot = entry => entry.kind === kind && entry.key === record.key
  const previous = state.records.find(entry => sameSlot(entry) && entry.value === record.value)
  const active = state.records.find(entry => sameSlot(entry) && entry.confirmed)
  if (active && active !== previous && explicit !== true) return
  const confirmed = explicit === true || Boolean(previous?.confirmed || (previous && previous.turnId !== turnId))
  if (confirmed && endpoints) {
    const [left, right] = endpoints
    await relate(left.name, predicate, right.name, { fromType: left.type, toType: right.type })
  }
  if (previous?.turnId === turnId) return
  const current = readState(entity, { records: [] }).records
  const records = current.filter(entry => !(sameSlot(entry) && (confirmed || entry.value === record.value)))
  entity.summary = JSON.stringify({ records: [{ ...record, confirmed, turnId, sessionId }, ...records].slice(0, 120) })
}

export function recallWorkspaceLearning(root, subject, request) {
  if (!root || !subject || typeof request !== 'string') return ''
  const entity = db.entity.findOne({ name: learningKey(root, subject), type: learningType })
  const lines = []
  for (const record of readState(entity, { records: [] }).records) {
    if (!record.confirmed) continue
    if (record.kind === 'relation') {
      const left = endpoint(root, record.from)
      const right = endpoint(root, record.to)
      if (!left || !right || ![left, right].some(item => mentions(request, item.label))) continue
      lines.push(`${record.from} → ${record.predicate} → ${record.to}`)
    } else if (record.topic === null || mentions(request, record.topic)) {
      lines.push(`${record.kind === 'preference' ? 'Preferência' : 'Decisão'}: ${JSON.stringify(record.evidence)}`)
    }
    if (lines.length === 6) break
  }
  return lines.length ? '\n\n[Memória aprendida. Use como contexto. O pedido atual tem prioridade.]\n' + lines.join('\n') : ''
}

export async function learnWorkspaceReferences({ root, request, response, turnId, sessionId, subject, extract }) {
  if (!root || !turnId || typeof request !== 'string' || request.length > 4000 || sensitive.test(request)) return
  if (typeof response !== 'string') return
  const evidencePaths = [...new Set((request + '\n' + response.slice(0, 12000)).match(/packages\/[a-z0-9-]+\/[\w./-]+\.(?:svelte|vue|jsx|tsx|js|ts|mjs|css)\b/g) || [])]
    .filter(path => verified(root, path)).slice(0, 12)
  // Keep extraction focused on turns with a durable cue or a workspace reference.
  if (!(subject && durableCue.test(request)) && !evidencePaths.length && !words(request).some(word => {
    if (!/^[a-z0-9-]+$/.test(word)) return false
    try { return statSync(join(root, 'packages', word)).isDirectory() } catch { return false }
  })) return

  const proposals = await extract({ request, evidencePaths, learnDurableRecords: Boolean(subject) })
  if (!Array.isArray(proposals)) return
  const workspace = hash(root)
  for (const proposal of proposals.slice(0, 4).filter(item => item && typeof item === 'object')) {
    if (proposal.kind && proposal.kind !== 'reference') {
      if (subject) await learnWorkspaceRecord({ root, subject, request, sessionId, turnId }, proposal)
      continue
    }
    const { term, scope, path, explicit } = proposal
    if (typeof term !== 'string' || !termPattern.test(term) || sensitive.test(term) || !mentions(request, term)) continue
    if (typeof scope !== 'string' || !/^[a-z0-9-]+$/.test(scope) || sensitive.test(scope)) continue
    const declaredScope = qualifier(root, request, term)
    if (declaredScope && declaredScope !== scope) continue
    const userDefined = explicit === true && mentions(request, scope)
    const source = typeof path === 'string' && evidencePaths.includes(path) && sourcePattern.exec(path)?.[1] === scope
      ? path : (userDefined || declaredScope) && findSource(root, scope, name => normalize(name.replace(/\.[^.]+$/, '')) === normalize(term))
    if (!source) continue

    const key = workspace + '/' + normalize(term)
    const componentName = workspace + '/' + scope + '/' + basename(source)
    const component = await findOrCreateEntity({ name: componentName, type: componentType })
    await relate(componentName, 'part_of', workspace + '/' + scope, { fromType: componentType, toType: packageType })
    const alias = await findOrCreateEntity({ name: key, type: aliasType })
    const state = readState(alias, { entries: [] })
    const previous = state.entries.find(entry => entry.scope === scope && entry.componentId === component.id)
    const distinctTurn = previous && previous.turnId !== turnId
    const confirmed = Boolean(userDefined || previous?.confirmed || distinctTurn)
    // Ambiguous inferences remain scoped. Only explicit definitions can replace a default.
    const isDefault = userDefined || Boolean(previous?.isDefault) || Boolean(confirmed && !declaredScope && !state.entries.some(entry => entry.isDefault))
    const current = { term, scope, path: source, componentId: component.id, sessionId, turnId, confirmed, isDefault, source: userDefined ? 'user' : previous?.source || 'inferred' }
    if (previous && JSON.stringify(previous) === JSON.stringify(current)) continue
    const entries = state.entries.filter(entry => entry !== previous && !(confirmed && entry.scope === scope && (userDefined || !entry.confirmed)))
    if (isDefault) entries.forEach(entry => { entry.isDefault = false })
    alias.summary = JSON.stringify({ entries: [current, ...entries].slice(0, 12) })
  }
}

export function recallWorkspaceReferences(root, request) {
  if (!root || typeof request !== 'string' || request.length > 4000) return ''
  const workspace = hash(root)
  const tokens = words(request)
  const matches = []
  const names = new Set()
  for (let index = 0; index < tokens.length; index++) {
    for (let size = Math.min(4, tokens.length - index); size > 0; size--) {
      const term = tokens.slice(index, index + size).join(' ')
      if (termPattern.test(term)) names.add(workspace + '/' + term)
    }
  }

  const keys = [...names]
  for (let index = 0; index < keys.length && matches.length < 5; index += 250) {
    const aliases = db.entity.query({ name: { $in: keys.slice(index, index + 250) }, type: aliasType })
    for (const alias of aliases) {
      const entries = readState(alias, { entries: [] }).entries.filter(entry => entry.confirmed)
      const scope = qualifier(root, request, alias.name.slice(workspace.length + 1))
      const candidates = scope ? entries.filter(entry => entry.scope === scope) : entries.filter(entry => entry.isDefault)
      if (candidates.length !== 1) continue
      const entry = candidates[0]
      const path = verified(root, entry.path) ? entry.path : findSource(root, entry.scope, name => name === basename(entry.path))
      if (path) matches.push(entry.term + ' → ' + entry.scope + ' · ' + path)
      if (matches.length >= 5) break
    }
  }
  return matches.length ? '\n\n[Referências aprendidas no workspace]\n' + matches.join('\n') : ''
}
