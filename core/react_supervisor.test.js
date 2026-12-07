import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableRunStore } from './durable_runs.js'
import { createReactSupervisor, supervisorPolicy, validateSupervisorDecision } from './react_supervisor.js'

const guide = context => ({ decision: 'guide', text: 'Confira a causa antes de repetir.', expires_after_steps: 2,
  evidence_event_ids: [context.events.at(-1).id], memory_candidate: null })
function setup(options = {}) {
  let calls = 0
  const instance = createReactSupervisor({ runId: 'run-a', sessionId: 'session-a',
    invoke: async ({ context }) => { calls++; return guide(context) }, ...options })
  return { instance, calls: () => calls }
}
const fail = supervisor => supervisor.tool({ name: 'read', input: { path: 'x' }, ok: false, category: 'network' })

test('new message receives a visible reply once, independently of internal guidance', async () => {
  const replies = []
  const { instance } = setup({ respond: text => replies.push(text), invoke: ({ context }) => ({
    ...guide(context), decision: 'continue', text: '', reply: 'Recebi a correção do caminho.',
  }) })
  instance.user('Use outro caminho')
  assert.equal(await instance.review({ iteration: 2, newInstruction: true }), false)
  assert.deepEqual(replies, ['Recebi a correção do caminho.'])
  assert.match(instance.context(2), /já comunicada/)
  await instance.review({ iteration: 3, newInstruction: true })
  assert.equal(replies.length, 1)
  const resumed = setup({ initialState: instance.snapshot(), respond: text => replies.push(text) }).instance
  await resumed.review({ iteration: 4, newInstruction: true })
  assert.equal(replies.length, 1)
  instance.user('Nova instrução')
  assert.equal(instance.context(4), '')
})

test('observe, unrelated triggers and missing latest user evidence do not publish replies', async () => {
  for (const scenario of ['observe', 'tool', 'old-evidence']) {
    const replies = []
    const { instance } = setup({
      config: { agent: { supervisor: { mode: scenario === 'observe' ? 'observe' : 'guide' } } },
      respond: text => replies.push(text),
      invoke: ({ context }) => ({ ...guide(context), reply: 'Resposta',
        evidence_event_ids: [context.events[0].id] }),
    })
    instance.user('Primeira mensagem')
    if (scenario === 'old-evidence') instance.user('Correção mais recente')
    fail(instance); fail(instance)
    await instance.review({ iteration: 2, newInstruction: scenario !== 'tool' })
    assert.equal(replies.length, 0)
  }
})

test('reply failure preserves guidance; stale and timed out decisions publish nothing', async () => {
  const { instance } = setup({ respond: () => { throw new Error('offline') },
    invoke: ({ context }) => ({ ...guide(context), reply: 'Recebido' }) })
  instance.user('Correção')
  assert.equal(await instance.review({ iteration: 2, newInstruction: true }), true)
  assert.match(instance.context(2), /Confira/)
  assert.equal(instance.snapshot().audit.some(item => item.status === 'reply_unavailable'), true)
  assert.equal(instance.snapshot().failures, 0)
  assert.equal(instance.snapshot().lastReply, null)
  let finish
  const replies = []
  const stale = setup({ respond: text => replies.push(text), invoke: ({ context }) => new Promise(resolve => {
    finish = () => resolve({ ...guide(context), reply: 'Resposta atrasada' })
  }) }).instance
  stale.user('Pedido')
  const pending = stale.review({ iteration: 1, newInstruction: true })
  await Promise.resolve()
  stale.user('Novo pedido')
  finish()
  await pending
  assert.deepEqual(replies, [])
})

test('enabled by default; disabled mode makes no calls or writes', async () => {
  assert.equal(supervisorPolicy().enabled, true)
  let writes = 0
  const { instance, calls } = setup({ config: { agent: { supervisor: { enabled: false } } }, save: () => writes++ })
  instance.user('correção'); fail(instance); fail(instance)
  await instance.review({ iteration: 2, newInstruction: true })
  assert.equal(instance.context(2), ''); assert.equal(calls(), 0); assert.equal(writes, 0)
})

test('equivalent failures trigger once, cooldown and expiry work', async () => {
  const { instance, calls } = setup()
  fail(instance); fail(instance)
  assert.equal(await instance.review({ iteration: 2 }), true)
  assert.match(instance.context(2), /Confira a causa/)
  assert.equal(await instance.review({ iteration: 3 }), false)
  assert.equal(await instance.review({ iteration: 4 }), false)
  assert.equal(calls(), 1)
  assert.equal(instance.context(5), '')
})

test('successful repeated polling does not trigger supervision', async () => {
  const { instance, calls } = setup()
  for (let i = 0; i < 8; i++) {
    instance.tool({ name: 'poll', input: {}, ok: true })
    await instance.review({ iteration: i })
  }
  assert.equal(calls(), 0)
})

test('user correction bypasses cooldown and invalidates prior guidance', async () => {
  const { instance, calls } = setup()
  fail(instance); fail(instance); await instance.review({ iteration: 2 })
  instance.user('Use outro caminho')
  assert.equal(instance.context(2), '')
  assert.equal(await instance.review({ iteration: 3, newInstruction: true }), true)
  assert.equal(calls(), 2)
})

test('late response cannot override newer user instruction', async () => {
  let finish
  const { instance } = setup({ invoke: ({ context }) => new Promise(resolve => { finish = () => resolve(guide(context)) }) })
  fail(instance); fail(instance)
  const pending = instance.review({ iteration: 2 })
  await Promise.resolve()
  instance.user('Novo objetivo')
  finish()
  assert.equal(await pending, false)
  assert.equal(instance.context(2), '')
  assert.equal(instance.snapshot().audit.at(-1).status, 'stale')
})

test('timeout, invalid JSON and provider failure preserve execution and trip circuit breaker', async () => {
  for (const invoke of [() => new Promise(() => {}), () => 'invalid', () => { throw new Error('provider') }]) {
    const { instance } = setup({ config: { agent: { supervisor: { timeoutMs: 10 } } }, invoke })
    for (let i = 0; i < 4; i++) {
      instance.user(`Correction ${i}`)
      assert.equal(await instance.review({ iteration: i, newInstruction: true }), false)
    }
    assert.equal(instance.snapshot().calls, 3)
    assert.equal(instance.context(5), '')
  }
})

test('schema rejects fabricated evidence, tool-sourced memory and unknown decisions', () => {
  const events = [{ id: 1, kind: 'tool' }]
  assert.equal(validateSupervisorDecision({ ...guide({ events }), decision: 'execute' }, events), null)
  assert.equal(validateSupervisorDecision({ ...guide({ events }), evidence_event_ids: [9] }, events), null)
  assert.equal(validateSupervisorDecision({ ...guide({ events }), memory_candidate: { text: 'regra', source_event_id: 1 } }, events), null)
  assert.equal(validateSupervisorDecision({ ...guide({ events }), permissions: ['all'] }, events), null)
})

test('memory remains a pending candidate with user provenance, never an active rule', async () => {
  const { instance } = setup({ invoke: ({ context }) => ({ decision: 'suggest_memory', text: '',
    evidence_event_ids: [context.events[0].id], memory_candidate: { text: 'Evite travessões', source_event_id: context.events[0].id } }) })
  instance.user('Prefiro respostas sem travessões')
  await instance.review({ iteration: 1, newInstruction: true })
  const candidate = instance.snapshot().candidates[0]
  assert.equal(candidate.status, 'pending_review')
  assert.equal(candidate.sourceText, 'Prefiro respostas sem travessões')
  assert.equal(candidate.runId, 'run-a')
  assert.equal(instance.context(1), '')
})

test('observe mode records recommendations without changing context', async () => {
  const { instance } = setup({ config: { agent: { supervisor: { mode: 'observe' } } } })
  fail(instance); fail(instance)
  assert.equal(await instance.review({ iteration: 2 }), false)
  assert.equal(instance.context(2), '')
  assert.equal(instance.snapshot().audit.at(-1).status, 'observed')
})

test('durable state resumes budgets and guidance within scope, isolates runs and sessions', async () => {
  const { instance } = setup()
  fail(instance); fail(instance); await instance.review({ iteration: 2 })
  const initialState = instance.snapshot()
  const resumed = setup({ initialState }).instance
  assert.match(resumed.context(3), /Confira/)
  assert.equal(resumed.snapshot().calls, 1)
  for (const scope of [{ runId: 'other' }, { sessionId: 'other' }]) {
    const isolated = setup({ initialState, ...scope }).instance
    assert.equal(isolated.context(3), '')
    assert.equal(isolated.snapshot().calls, 0)
  }
})

test('final review is bounded and does not create endless reconsideration', async () => {
  const { instance, calls } = setup()
  instance.tool({ name: 'check', input: {}, ok: true })
  assert.equal(await instance.review({ iteration: 2, finalText: 'Concluído' }), true)
  assert.equal(await instance.review({ iteration: 3, finalText: 'Nova resposta' }), false)
  assert.equal(calls(), 1)
})

test('redacts credentials and does not persist raw tool arguments or output', async () => {
  const { instance } = setup()
  instance.user('api_key=sk-secret123456')
  instance.tool({ name: 'read', input: { password: 'private', path: '/private/path' }, ok: false })
  const state = JSON.stringify(instance.snapshot())
  assert.doesNotMatch(state, /sk-secret|private\/path|"private"/)
})

test('durable run reload retains budget and delivers intervention once despite repeated projection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'react-supervisor-'))
  try {
    const store = new DurableRunStore({ dir })
    const run = store.start({ sessionId: 'session-a', message: 'Verifique o arquivo' })
    const options = { runId: run.id, sessionId: run.sessionId,
      save: state => store.update(run.id, current => ({ ...current, supervisor: state })) }
    const { instance } = setup(options)
    fail(instance); fail(instance)
    await instance.review({ iteration: 2 })
    instance.context(2)
    const restarted = new DurableRunStore({ dir }).get(run.id)
    const resumed = setup({ ...options, initialState: restarted.supervisor }).instance
    resumed.context(3)
    assert.equal(resumed.snapshot().audit.filter(item => item.status === 'applied').length, 1)
    assert.equal(store.get(run.id).supervisor.calls, 1)
    resumed.context(6)
    assert.equal(store.get(run.id).supervisor.active.length, 0)
    assert.equal(store.get(run.id).supervisor.audit.at(-1).status, 'expired')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
