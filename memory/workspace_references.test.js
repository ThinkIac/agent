import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { getDefaultContainer } from 'logos'

test('learns workspace vocabulary, resolves scope and revalidates renamed directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'memory-references-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const require = createRequire(import.meta.url)
  const Scriba = require('scriba').default
  const scriba = new Scriba()
  scriba.addTenant({
    id: 'memory', path: join(root, 'memory.sqlite'),
    schema: fileURLToPath(new URL('../../memory/schema.prisma', import.meta.url)), watchSchema: false,
  })
  const database = new Proxy({}, { get: (_, model) => scriba.entity(model, 'memory') })
  getDefaultContainer().state('external-api').set('db', { getProxy: () => database })

  const { learnWorkspaceReferences, recallWorkspaceReferences, recallWorkspaceLearning } = await import('./workspace_references.js')
  const shell = 'packages/shell/views/InputBar.svelte'
  const agent = 'packages/agent/views/InputBar2.svelte'
  for (const [scope, path] of [['shell', shell], ['agent', agent]]) {
    await mkdir(join(root, 'packages', scope, 'views'), { recursive: true })
    await writeFile(join(root, path), '')
  }
  const learn = ({ request, scope, path = null, explicit = false, turnId }) => learnWorkspaceReferences({
    root, request, response: path ? 'Alterei ' + path : 'Entendido.',
    turnId, sessionId: 'first-session',
    extract: async () => [{ term: 'InputBar', scope, path, explicit }],
  })
  const definition = { request: 'Quando digo InputBar, falo do componente do Shell.', scope: 'shell', explicit: true, turnId: 'one' }
  await learn(definition)
  await learn(definition)
  assert.match(recallWorkspaceReferences(root, 'Ajuste a inputbar'), /packages\/shell\/views\/InputBar.svelte/)
  assert.equal(recallWorkspaceReferences(root, 'Ajuste a InputBar do Agent'), '')
  assert.equal(recallWorkspaceReferences(root, 'Ajuste InputBars'), '')
  assert.equal(recallWorkspaceReferences(join(root, 'other'), 'Ajuste InputBar'), '')

  const scoped = { request: 'Ajuste a InputBar do Agent', scope: 'agent', path: agent, turnId: 'two' }
  await learn(scoped)
  await learn(scoped)
  assert.equal(recallWorkspaceReferences(root, scoped.request), '')
  await learn({ ...scoped, turnId: 'three' })
  assert.match(recallWorkspaceReferences(root, scoped.request), /InputBar2.svelte/)
  assert.match(recallWorkspaceReferences(root, 'Ajuste a InputBar'), /packages\/shell/)
  assert.equal(database.entity.count({ type: 'workspace-reference' }), 1)
  assert.equal(database.relation.count({ type: 'part_of' }), 2)

  await rename(join(root, 'packages/shell/views'), join(root, 'packages/shell/components'))
  assert.match(recallWorkspaceReferences(root, 'Ajuste a InputBar'), /packages\/shell\/components\/InputBar.svelte/)

  await learn({ ...scoped, request: 'Agora quando digo InputBar, falo do Agent.', explicit: true, turnId: 'four' })
  assert.match(recallWorkspaceReferences(root, 'Ajuste a InputBar'), /InputBar2.svelte/)
  assert.match(recallWorkspaceReferences(root, 'Ajuste a InputBar do Shell'), /packages\/shell\/components/)

  const before = database.entity.findOne({ type: 'workspace-reference' }).summary
  await learn({ ...scoped, request: 'InputBar do Agent com token secreto', explicit: true, turnId: 'five' })
  assert.equal(database.entity.findOne({ type: 'workspace-reference' }).summary, before)

  const implicit = 'Ajuste a Barra Principal'
  const infer = turnId => learnWorkspaceReferences({
    root, request: implicit, response: 'Alterei ' + agent, turnId,
    sessionId: 'second-session',
    extract: async () => [{ term: 'Barra Principal', scope: 'agent', path: agent }],
  })
  await infer('six')
  assert.equal(recallWorkspaceReferences(root, implicit), '')
  await infer('seven')
  assert.match(recallWorkspaceReferences(root, implicit), /InputBar2.svelte/)

  const learnRecord = (turnId, proposal, request = proposal.evidence) => learnWorkspaceReferences({
    root, subject: 'owner', request, response: 'Entendido.', turnId, sessionId: 'learning-session',
    extract: async () => [proposal],
  })
  const recall = request => recallWorkspaceLearning(root, 'owner', request)
  const preference = {
    kind: 'preference', key: 'response-length', topic: null, value: 'concise',
    evidence: 'Prefiro respostas curtas.', explicit: true,
  }
  await learnRecord('eight', preference)
  assert.match(recall('O que mudou?'), /respostas curtas/)
  assert.equal(recallWorkspaceLearning(root, 'another-user', 'O que mudou?'), '')
  assert.equal(recallWorkspaceLearning(join(root, 'other'), 'owner', 'O que mudou?'), '')
  await learnRecord('nine', { ...preference, evidence: 'Agora prefiro respostas detalhadas.', value: 'detailed' })
  assert.match(recall('O que mudou?'), /respostas detalhadas/)
  assert.doesNotMatch(recall('O que mudou?'), /respostas curtas/)
  await learnRecord('ten', { ...preference, evidence: 'Prefiro que a resposta inventada apareça.' }, 'Prefiro o formato atual.')
  assert.doesNotMatch(recall('O que mudou?'), /inventada/)
  await learnRecord('secret', { ...preference, evidence: 'Prefiro manter a senha junto da resposta.' })
  assert.doesNotMatch(recall('O que mudou?'), /senha/)

  const decision = {
    kind: 'decision', key: 'state-storage', topic: 'Shell', value: 'local-storage',
    evidence: 'Adotamos armazenamento local como padrão no Shell.',
  }
  await learnRecord('eleven', decision)
  await learnRecord('eleven', decision)
  assert.doesNotMatch(recall('Ajuste o Shell'), /armazenamento local/)
  await learnRecord('twelve', { ...decision, evidence: 'No Shell, o padrão continua sendo armazenamento local.' })
  assert.match(recall('Ajuste o Shell'), /armazenamento local/)
  assert.doesNotMatch(recall('Ajuste o Agent'), /armazenamento local/)

  const relation = {
    kind: 'relation', from: agent, to: 'packages/shell', predicate: 'depends_on',
    evidence: 'InputBar2 depende do Shell.', explicit: true,
  }
  await learnRecord('thirteen', relation)
  await learnRecord('thirteen', relation)
  assert.match(recall('Ajuste o Shell'), /InputBar2\.svelte → depends_on → packages\/shell/)
  assert.equal(database.relation.count({ type: 'depends_on' }), 1)
  await rename(join(root, 'packages/agent/views'), join(root, 'packages/agent/components'))
  assert.doesNotMatch(recall('Ajuste o Shell'), /depends_on/)
})
