import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { parse } from 'svelte/compiler';
import * as state from '../../shell/views/lib/chat_state.js';
import { copyMessageTiming } from '../../shell/views/lib/message_time.js';
import { normalizeMessageMetadata } from '../core/message_metadata.js';
import { insertAssistantUpdate } from '../../shell/views/lib/turn_update.js';
import { createSessionActivationGuard } from '../../shell/views/lib/session_activation.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function functions(source, names) {
    const nodes = parse(source).instance.content.body;
    return names.map(name => {
        const node = nodes.find(item => item.type === 'FunctionDeclaration' && item.id.name === name);
        assert.ok(node, name);
        return source.slice(node.start, node.end);
    }).join('\n');
}
function chat(source) {
    const context = vm.createContext({
        ...state, copyMessageTiming, insertAssistantUpdate, console,
        history: [], cursorMap: {}, retiredEpochs: new Map(), loadingMap: {}, busyOffers: new Map(),
        sessionId: 's1', activeIsApp: false, listRef: null,
        processAssistantMessage: m => m, offerBusyActivity() {}, finishFloating() {}, markChatUnread() {},
        agentRuntime: { resourceUrl: p => p }, busEmitLocal() {}, window: { location: { origin: '', pathname: '' } },
    });
    context.updateSessionHistory = (sid, update) => {
        context.history = update(context.history);
        if (context.sessionCache) context.sessionCache[sid] = context.history;
    };
    vm.runInContext(functions(source, ['contentToString', 'attachmentUrl', 'attachmentFromRef', 'extractAttachmentRefs',
        'mergeAttachments', 'mergeAssistantGroup', 'sanitizeHistoryMessages', 'ensureStreamingAssistant',
        'insertTurnMessage', 'settleQueuedMessage', 'applyChatEvent']), context);
    return context;
}

for (const surface of ['../../shell/views/Index.svelte', '../views/Home.svelte']) {
    const source = read(surface);
    test(`${surface}: actions remain on the same turn around queued input`, () => {
        const c = chat(source);
        let seq = 0;
        const emit = (event, data) => c.applyChatEvent('s1', event, data, ++seq, 'turn-1');
        emit('start', {});
        emit('step', { label: 'read', toolCallId: 'call-1' });
        emit('queued', { text: 'sim', messageId: 'input-1' });
        emit('token', { text: 'Resposta' });
        emit('step', { toolCallId: 'call-1', result: 'arquivo lido' });
        emit('user_message', { text: 'sim', messageId: 'input-1' });
        emit('user_message', { text: 'sim', messageId: 'input-2' });
        emit('user_message', { text: 'sim', messageId: 'input-2' });
        emit('done', { response: 'Concluído' });
        const assistants = c.history.filter(m => m.role === 'assistant');
        assert.equal(assistants.length, 1);
        assert.equal(assistants[0].steps[0].result, 'arquivo lido');
        assert.equal(assistants[0].content, 'Concluído');
        assert.equal(assistants[0].streaming, false);
        assert.equal(c.history.filter(m => m.role === 'user').length, 2);
        assert.ok(c.history.every(m => !m.queued));
        c.applyChatEvent('s1', 'start', {}, ++seq, 'turn-2');
        c.applyChatEvent('s1', 'token', { text: 'novo' }, ++seq, 'turn-2');
        c.applyChatEvent('s1', 'done', { response: 'atrasado' }, ++seq, 'turn-1');
        assert.equal(c.history.at(-1).content, 'novo');
        assert.equal(c.history.at(-1).streaming, true);
    });

    test(`${surface}: reload keeps turn identity, preambles, results and old queue envelopes`, () => {
        const c = chat(source);
        const result = c.sanitizeHistoryMessages([
            { id: 'u1', role: 'user', content: 'início' },
            { id: 'a1', role: 'assistant', turnId: 't1', content: 'Vou ler', tool_calls: [{ id: 'call', function: { name: 'read' }, result: 'conteúdo' }] },
            { id: 'u2', role: 'user', content: { message: 'sim', metadata: {} } },
            { id: 'a2', role: 'assistant', turnId: 't1', content: 'Conclusão' },
            { id: 'a3', role: 'assistant', turnId: 't2', content: 'Outro turno' },
        ]);
        assert.equal(result.filter(m => m.role === 'assistant').length, 2);
        assert.equal(result.find(m => m.id === 'u2').content, 'sim');
        const turn = result.find(m => m.turnId === 't1');
        assert.equal(turn.id, 'turn:t1');
        assert.equal(turn.steps[0].reasoning, 'Vou ler');
        assert.equal(turn.steps[0].result, 'conteúdo');
        assert.equal(turn.content, 'Conclusão');
    });
}

test('progress between a call and its result preserves the call owner and queued input', () => {
    const c = chat(read('../../shell/views/Index.svelte'));
    let seq = 0;
    const emit = (event, data) => c.applyChatEvent('s1', event, data, ++seq, 't1');
    emit('start', {});
    emit('step', { label: 'read', toolCallId: 'call-1' });
    emit('queued', { text: 'nova instrução', messageId: 'u2' });
    emit('assistant_message', { id: 'update', turnUpdateId: 'up1', turnId: 't1', content: 'progresso' });
    emit('step', { toolCallId: 'call-1', result: 'retorno' });
    emit('done', { response: 'conclusão' });
    assert.equal(c.history[0].steps[0].result, 'retorno');
    assert.equal(c.history.at(-1).content, 'nova instrução');
    assert.equal(new Set(c.history.map(state.messageKey)).size, c.history.length);
});

test('late initial history incorporates accepted input and concurrent tokens', async () => {
    const source = read('../../shell/views/Index.svelte');
    const c = chat(source), request = deferred();
    Object.assign(c, { sessionCache: {}, isMobile: false, historyTruncated: false,
        sessionActivation: createSessionActivationGuard(), localStorage: {},
        activeAgentId: 'agent', readSessionAgent: () => 'agent', tick: async () => {},
        discardResolvedGovernanceCard: async () => {}, reconcileSession() {},
        api: () => request.promise,
    });
    c.agentRuntime.activateAgent = () => {}; c.agentRuntime.send = () => {};
    vm.runInContext(functions(source, ['historyPath', 'activateSession']), c);
    const activation = c.activateSession('s1');
    c.applyChatEvent('s1', 'start', {}, 1, 't1');
    c.applyChatEvent('s1', 'user_message', { text: 'sim', messageId: 'u2' }, 2, 't1');
    c.applyChatEvent('s1', 'token', { text: 'ao vivo' }, 3, 't1');
    request.resolve([{ id: 'old', role: 'user', content: 'anterior' }]);
    await activation;
    assert.equal(c.history.length, 3);
    assert.equal(c.history[0].content, 'anterior');
    assert.equal(c.history.find(m => m.id === 'u2').content, 'sim');
    assert.equal(c.history.at(-1).content, 'ao vivo');
});

test('inactive reconciliation acknowledges an echo even when its live confirmation was lost', async () => {
    const source = read('../../shell/views/Index.svelte');
    const c = chat(source);
    const echo = { id: 'u1', role: 'user', content: 'resposta', _localEchoContent: 'resposta' };
    c.history = state.ensureAssistant([echo], 't1');
    Object.assign(c, { sessionCache: { s1: c.history }, reconcileGeneration: {},
        isMobile: false, localStorage: {}, readSessionAgent: () => 'agent', floatingPanels: [], tick: async () => {},
        apiForAgent: async (_agent, path) => path.endsWith('/status') ? { active: false } : [
            { id: 'u1', role: 'user', content: 'resposta' },
            { id: 'a1', role: 'assistant', turnId: 't1', content: 'concluído' },
        ],
    });
    c.loadingMap.s1 = true;
    vm.runInContext(functions(source, ['historyPath', 'reconcileSession']), c);
    await c.reconcileSession('s1');
    assert.equal(c.history.length, 2);
    assert.equal(c.history[0]._localEchoContent, undefined);
    assert.equal(c.history[1].streaming, false);
    assert.equal(c.loadingMap.s1, false);
});

test('history route attaches tool results by call id before slicing the UI history', async () => {
    const source = read('../routes/sessions.js');
    const rows = [
        { role: 'assistant', content: '', tool_calls: [{ id: 'call-1' }, { id: 'call-2' }] },
        { role: 'tool', tool_call_id: 'call-2', content: 'segundo' },
        { role: 'tool', tool_call_id: 'call-1', content: 'primeiro' },
        { role: 'assistant', content: 'conclusão' },
    ];
    const c = vm.createContext({ SESSION_DIR: '/sessions', path: { join: (...p) => p.join('/') },
        fs: { readFile: async () => JSON.stringify({ messages: rows }) }, $: async () => {},
    });
    vm.runInContext(source.slice(source.indexOf('async function getHistory('), source.indexOf('function normaliseSearchText(')), c);
    const result = await c.getHistory({ params: { sessionId: 's1' }, query: { limit: 'all' } });
    assert.equal(result.length, 2);
    assert.equal(result[0].tool_calls[0].result, 'primeiro');
    assert.equal(result[0].tool_calls[1].result, 'segundo');
    assert.ok(result.every(item => item.id));
});

test('failed model persistence cannot acknowledge or change the in-memory model', () => {
    const source = read('../core/session_model.js');
    let fail = true, disk = '{}';
    const c = vm.createContext({ FILE: '/model.json', randomUUID: () => 'test', dirname: () => '/',
        existsSync: () => true, readFileSync: () => disk, mkdirSync() {}, unlinkSync() {}, renameSync() {},
        writeFileSync: (_path, data) => { if (fail) throw Error('disk full'); disk = data; },
    });
    vm.runInContext(source.slice(source.indexOf('let cache = null')).replaceAll('export ', ''), c);
    assert.throws(() => c.setModelOverride('s1', 'new'), /disk full/);
    assert.equal(c.getModelOverride('s1'), null);
    fail = false;
    assert.equal(c.setModelOverride('s1', 'new'), 'new');
    assert.equal(JSON.parse(disk).s1, 'new');
});

test('snapshot acknowledges input by identity and keeps concurrent tokens and sends', () => {
    const old = { id: 'old', role: 'user', content: 'sim' };
    const pending = { id: 'new', role: 'user', content: 'sim', _localEchoContent: 'sim' };
    const before = [old, pending, { id: 'turn:t1', role: 'assistant', streaming: true, content: 'a' }];
    const streaming = { ...before[2], content: 'ab' };
    const current = [...before.slice(0, 2), streaming];
    const result = state.mergeHistorySnapshot([{ ...old }, { id: 'new', role: 'user', content: 'sim' },
        { id: 'turn:t1', role: 'assistant', content: 'a' }], current, before);
    assert.equal(result.length, 3);
    assert.equal(result[1]._localEchoContent, undefined);
    assert.equal(result[2].content, 'ab');
    assert.equal(state.mergeHistorySnapshot([], current, before), current);
});

for (const surface of ['../../shell/views/InputBar.svelte', '../views/InputBar2.svelte']) {
    test(`${surface}: late model GET and POST cannot overwrite another session`, async () => {
        const pending = [];
        const request = (url, options) => { const d = deferred(); pending.push({ ...d, url, options }); return d.promise; };
        const c = vm.createContext({ sessionId: 'A', modelLoadedFor: 'A', modelSaving: false,
            modelOverride: 'auto', modelOptions: [], modelRequestGeneration: 0,
            agentRuntime: { request }, fetch: request, unwrapRouteData: x => x, shortModelLabel: x => x.id,
            closeSelectedSection() {}, console,
        });
        vm.runInContext(functions(read(surface), ['fetchModel', 'selectModel']), c);
        const getA = c.fetchModel('A');
        c.sessionId = c.modelLoadedFor = 'B';
        const getB = c.fetchModel('B');
        pending[1].resolve({ ok: true, json: async () => ({ model: 'model-B' }) });
        await getB;
        pending[0].resolve({ ok: true, json: async () => ({ model: 'old-A' }) });
        await getA;
        assert.equal(c.modelOverride, 'model-B');
        const saveB = c.selectModel('new-B');
        c.sessionId = c.modelLoadedFor = 'A'; c.modelSaving = false;
        const newA = c.fetchModel('A');
        pending[3].resolve({ ok: true, json: async () => ({ model: null }) });
        await newA;
        pending[2].resolve({ ok: true, json: async () => ({ model: 'new-B' }) });
        await saveB;
        assert.equal(c.modelOverride, 'auto');
        assert.equal(pending.filter(item => item.options?.method === 'POST').length, 1);
    });
}

function backend() {
    const source = read('../routes/chat.js');
    const c = vm.createContext({ submissionChains: new Map(), normalizeMessageMetadata,
        randomUUID: state.newMessageId, activeSessions: new Set(), messages: [], events: [],
        eventState: { current: () => ({ epoch: 't1' }) },
        queue: { enqueue: () => 1 }, hasPendingQuestion: () => false,
        resolvePendingQuestion: () => {}, startTurn: async () => {},
    });
    c.getMessages = () => c.messages;
    c.pushMessageAsync = async (_sid, message) => { c.messages.push(message); };
    c.emit = (_sid, event, data) => { c.events.push({ event, data }); return { epoch: 't1' }; };
    vm.runInContext(source.slice(source.indexOf('export async function submitChatMessage('), source.indexOf('export async function chatSend(')).replace('export ', ''), c);
    return c;
}

test('pending answer is persisted and published before resolving the question; retries are idempotent', async () => {
    const c = backend();
    c.hasPendingQuestion = () => true;
    c.resolvePendingQuestion = () => {
        assert.equal(c.messages[0].content, 'resposta');
        assert.equal(c.events[0].data.messageId, 'answer-1');
    };
    const input = { message: 'resposta', session_id: 's1', metadata: { messageId: 'answer-1' } };
    assert.equal((await c.submitChatMessage(input)).forwarded, true);
    assert.equal((await c.submitChatMessage(input)).duplicate, true);
    assert.equal(c.messages.length, 1);
});

test('queued submission preserves text and identity before acknowledging HTTP', async () => {
    const c = backend(); c.activeSessions.add('s1');
    let queued;
    c.queue.enqueue = (_sid, envelope) => { queued = envelope; return 1; };
    const result = await c.submitChatMessage({ message: 'sim', session_id: 's1', metadata: { messageId: 'queue-1' } });
    assert.equal(result.queued, true);
    assert.equal(c.messages[0].content, 'sim');
    assert.equal(queued.metadata.messageId, 'queue-1');
    assert.equal(queued.persisted, true);
});

test('simultaneous submissions start exactly one turn', async () => {
    const c = backend(); const gate = deferred(); let starts = 0;
    c.startTurn = async () => { starts++; await gate.promise; c.activeSessions.add('s1'); };
    const a = c.submitChatMessage({ message: 'one', session_id: 's1' });
    const b = c.submitChatMessage({ message: 'two', session_id: 's1' });
    gate.resolve();
    const results = await Promise.all([a, b]);
    assert.equal(starts, 1);
    assert.equal(results[1].queued, true);
});

test('queue drain handles legacy strings and envelopes without saving objects as content', async () => {
    const source = read('../core/agent.js');
    const body = source.slice(source.indexOf('    const queuedMessages = drainQueue(sessionId)'), source.indexOf('    // ─── ReAct Recursivo'));
    const messages = [], progress = [];
    const c = vm.createContext({ sessionId: 's1', normalizeMessageMetadata, supervisor: { user() {} },
        drainQueue: () => ['legado', { message: 'objeto', metadata: { messageId: 'q1' } }, { message: 'persistido', persisted: true }],
        pushMessage: async (_sid, message) => messages.push(message), onProgress: data => progress.push(data),
    });
    await vm.runInContext(`(async () => { ${body} })()`, c);
    assert.deepEqual(messages.map(m => m.content), ['legado', 'objeto']);
    assert.equal(progress.length, 3);
    assert.equal(progress[1].messageId, 'q1');
});
