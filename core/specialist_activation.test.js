import assert from 'node:assert/strict'
import test from 'node:test'
import { createSpecialistActivation, specialistAppendix, specialistEvidencePrompt } from './specialist_activation.js'
import { classifySpecialists, specialistDecisionModels } from '../../classification/specialist-decider.mjs'

const files = 'pilot:files'
const github = 'pkg:github'
const tools = ['filemanage_list', 'github_list_branches']
const requirements = { override: 'session-model@session-pool' }
const config = mode => ({ agent: { specialistActivation: { mode } } })
const output = { facts: ['verified'], references: [], missing: [], blockers: [] }

function harness(mode, decision = { status: 'ok', selected: [files, github] }) {
  const calls = []
  const decisions = []
  const activation = createSpecialistActivation({
    config: config(mode),
    classify: async ({ candidates }) => {
      assert.deepEqual(candidates.map(profile => profile.id), [files, github])
      return decision
    },
    resolveSessionModel: async received => {
      assert.deepEqual(received, requirements)
      return { ok: true, selected: { id: received.override } }
    },
    invoke: async payload => {
      calls.push(payload)
      return { success: true, output }
    },
    onDecision: value => decisions.push(value),
  })
  return { activation, calls, decisions }
}

test('default mode appends the active specialist instructions and creates no separate runner', () => {
  assert.equal(createSpecialistActivation({ config: {} }), null)
  assert.equal(specialistAppendix({ name: 'Arquivos', ownPrompt: 'Inspecione o caminho.' }),
    '## Especialista ativo: Arquivos\n\nInspecione o caminho.')
})

test('observation only classifies', async () => {
  const { activation, calls, decisions } = harness('shadow')
  assert.deepEqual(await activation.prepare('publicar um diretório', requirements, tools), [])
  assert.deepEqual(calls, [])
  assert.deepEqual(decisions[0].selected, [files, github])
})

test('automatic activation forwards File evidence and inherits the effective model', async () => {
  const { activation, calls } = harness('automatic')
  const results = await activation.prepare('publicar um diretório', requirements, tools)
  assert.deepEqual(results.map(result => result.specialistId), [files, github])
  assert.deepEqual(calls.map(call => call.tool_names), [['filemanage_list'], ['github_list_branches']])
  assert.ok(calls.every(call => call.requirements.override === requirements.override))
  assert.match(calls[1].prompt, /verified/)
})

test('failed classification leaves the direct consultation available and deduplicates requests', async () => {
  const { activation, calls } = harness('automatic', { status: 'failed', selected: [] })
  assert.deepEqual(await activation.prepare('publicar um diretório', requirements, tools), [])
  const input = { specialistId: github, question: 'Qual é o branch?' }
  await Promise.all([activation.consult(input, requirements, tools), activation.consult(input, requirements, tools)])
  assert.equal(calls.length, 1)
  assert.throws(() => activation.consult(input, requirements, ['filemanage_list']), /elegível/)
})

test('Decider validates typed probabilities and rejects an incomplete batch', async () => {
  const candidates = [{ id: files, description: 'local files' }, { id: github, description: 'GitHub' }]
  const options = {
    config: { llm: { pools: [{ enabled: true, provider: 'openrouter', api_key: 'test-key' }] } },
    model: specialistDecisionModels[0].id,
    message: 'look at this local folder',
    candidates,
  }
  const decisions = { specialist_0: { type: 'noul', noul: 0.9 }, specialist_1: { type: 'noul', noul: 0.4 } }
  const result = await classifySpecialists({ ...options, fetchImpl: async (url, request) => {
    assert.equal(url, 'https://openrouter.ai/api/alpha/decisions')
    assert.equal(Object.keys(JSON.parse(request.body).questions).length, 2)
    return { ok: true, json: async () => ({ answers: decisions }) }
  } })
  assert.deepEqual(result, { status: 'ok', selected: [files] })
  const incomplete = await classifySpecialists({ ...options, fetchImpl: async () => ({
    ok: true, json: async () => ({ answers: { specialist_0: decisions.specialist_0 } }),
  }) })
  assert.deepEqual(incomplete, { status: 'failed', selected: [] })
})

test('explicit profile provider and fallback take precedence over the session model', async () => {
  const calls = []
  const activation = createSpecialistActivation({
    config: config('on-demand'),
    resolveProfile: () => ({ model: 'primary', provider: 'profile-pool', fallbackModel: 'fallback' }),
    resolveSessionModel: () => assert.fail('profile already declares a model'),
    invoke: async ({ requirements: { override } }) => {
      calls.push(override)
      if (calls.length === 1) throw new Error('provider unavailable')
      return { success: true, output }
    },
  })
  const result = await activation.consult({ specialistId: github, question: 'Qual é o branch?' }, requirements, tools)
  assert.deepEqual(calls, ['primary@profile-pool', 'fallback@profile-pool'])
  assert.deepEqual(result.evidence, output)
})

test('on-demand classifies without adding evidence to the prompt and runs only an explicit consultation', async () => {
  const { activation, calls, decisions } = harness('on-demand', { status: 'ok', selected: [files] })
  const initialEvidence = await activation.prepare('publique ./docs', requirements, tools)
  assert.equal(specialistEvidencePrompt(initialEvidence), '')
  assert.equal(specialistAppendix(null), '')
  assert.deepEqual(decisions[0].selected, [files])
  assert.deepEqual(calls, [])
  assert.deepEqual(activation.schema(tools).input_schema.properties.specialistId.enum, [files, github])
  await activation.consult({ specialistId: github, question: 'Qual branch devo usar?' }, requirements, tools)
  assert.equal(calls.length, 1)
  assert.match(calls[0].prompt, /Qual branch devo usar/)
  assert.doesNotMatch(calls[0].prompt, /publique/)
})

test('automatic mode passes only selected evidence to the Agent prompt', async () => {
  const { activation, calls } = harness('automatic', { status: 'ok', selected: [files] })
  const evidence = await activation.prepare('publique ./docs', requirements, tools)
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /Sua entrega se limita à especialidade deste perfil/)
  assert.deepEqual(calls[0].tool_names, ['filemanage_list'])
  const prompt = specialistEvidencePrompt(evidence)
  assert.match(prompt, /Evidências dos especialistas/)
  assert.match(prompt, /pilot:files.*verified/)
  assert.doesNotMatch(prompt, /pkg:github|Especialista ativo/)
})
