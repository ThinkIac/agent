import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-deletion-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const agent = join(root, 'agent')
  const files = {
    'agent/utils/config_store.js': 'export const createConfigStore = () => ({})',
    'agent/host/agent_host.js': 'export const eventCall = async () => {}',
    'agent/core/agent.js': 'export const activeSessions = new Set()',
    'agent/core/chat_bus.js': 'export const notifySessionsUpdated = () => {}',
    'agent/llm/cli_sessions.js': 'export const resetCliSession = () => {}',
    'agent/core/message_feedback.js': 'export const applyAssistantFeedback = null, buildFeedbackMemory = null, persistFeedbackMemory = null',
    'memory/lib/graph.js': 'export const remember = null, recall = null, forget = null, getFactsText = null, getScheduledTasks = null, consolidate = null',
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  for (const [file, source] of Object.entries(files)) {
    await mkdir(join(root, file, '..'), { recursive: true })
    await writeFile(join(root, file), source)
  }
  for (const file of ['routes/sessions.js', 'memory/session.js', 'memory/session-writer.js', 'core/runtime_execution_context.js']) {
    await mkdir(join(agent, file, '..'), { recursive: true })
    await copyFile(new URL('../' + file, import.meta.url), join(agent, file))
  }
  await mkdir(join(root, 'agent-evidence'))
  for (const file of ['index.js', 'preferences.js']) {
    await copyFile(new URL('../../agent-evidence/' + file, import.meta.url), join(root, 'agent-evidence', file))
  }
  const directory = join(agent, 'sessions')
  await mkdir(directory)
  const load = file => import(pathToFileURL(join(agent, file)).href)
  return { directory, routes: await load('routes/sessions.js'), memory: await load('memory/session.js') }
}

test('DELETE descarta o cache e impede que gravações posteriores recriem a sessão', async t => {
  const { directory, routes, memory } = await fixture(t)
  const id = 'open-tab'
  for (let index = 0; index < 16; index++) {
    memory.pushMessage(id, { role: 'user', content: 'histórico original' })
  }
  const summary = Promise.withResolvers()
  const compression = memory.compressIfNeeded(id, () => summary.promise)
  assert.equal((await routes.deleteSession({ params: { sessionId: id } })).success, true)
  assert.deepEqual(memory.getMessages(id), [])
  await memory.pushMessageAsync(id, { role: 'assistant', content: 'turno em andamento' })
  memory.saveSessionState(id)
  summary.resolve({ choices: [{ message: { content: 'resumo atrasado' } }] })
  await compression
  await assert.rejects(readFile(join(directory, id + '.json')), { code: 'ENOENT' })
  assert.deepEqual(await routes.listSessions({}), [])
})

test('DELETE remove o arquivo legado de ID vazio sem atingir outras sessões', async t => {
  const { directory, routes, memory } = await fixture(t)
  const legacy = join(directory, '.json')
  await memory.pushMessageAsync('', { role: 'user', content: 'ID ausente' })
  await assert.rejects(readFile(legacy), { code: 'ENOENT' })
  await writeFile(legacy, '{"id":"","messages":[]}')
  memory.pushMessage('default', { role: 'user', content: 'preservar' })
  assert.ok((await routes.listSessions({})).some(session => session.id === ''))
  assert.equal((await routes.deleteLegacyEmptySession()).success, true)
  memory.saveSessionState('')
  await assert.rejects(readFile(legacy), { code: 'ENOENT' })
  assert.deepEqual((await routes.listSessions({})).map(session => session.id), ['default'])
})

test('limpar o histórico mantém a sessão disponível para o próximo turno', async t => {
  const { routes, memory } = await fixture(t)
  const id = 'clearable'
  memory.pushMessage(id, { role: 'user', content: 'anterior' })
  assert.equal(await routes.clearSession({ params: { sessionId: id } }), true)
  assert.deepEqual(memory.getMessages(id), [])
  await memory.pushMessageAsync(id, { role: 'user', content: 'novo' })
  const history = await routes.getHistory({ params: { sessionId: id }, query: {} })
  assert.deepEqual(history.map(message => message.content), ['novo'])
})

test('mensagens antigas de fila são recuperadas com texto e identidade', async t => {
  const { directory, memory } = await fixture(t)
  await writeFile(join(directory, 'legacy-queue.json'), JSON.stringify({ messages: [
    { role: 'user', content: { message: 'sim', metadata: { messageId: 'legacy-input' } } },
  ] }))
  const message = memory.getMessages('legacy-queue')[0]
  assert.equal(message.content, 'sim')
  assert.equal(message.id, 'legacy-input')
  assert.equal(message.metadata.messageId, 'legacy-input')
})

test('persistência mantém a identidade do turno e desfaz mensagem cujo checkpoint falhou', async t => {
  const { directory, memory } = await fixture(t)
  const context = await import(pathToFileURL(join(directory, '../core/runtime_execution_context.js')).href)
  await context.withRuntimeExecutionContext({ sessionId: 'turn-id', turnId: 't1' }, () =>
    memory.pushMessageAsync('turn-id', { role: 'assistant', content: 'resposta' }))
  const persisted = JSON.parse(await readFile(join(directory, 'turn-id.json'), 'utf8'))
  assert.equal(persisted.messages[0].turnId, 't1')
  assert.ok(persisted.messages[0].id)
  const { SessionWriter } = await import(pathToFileURL(join(directory, '../memory/session-writer.js')).href)
  t.mock.method(SessionWriter.prototype, 'write', async () => { throw Error('disk full') })
  await assert.rejects(memory.pushMessageAsync('failed-input', { role: 'user', content: 'não confirmado' }), /disk full/)
  assert.deepEqual(memory.getMessages('failed-input'), [])
})
