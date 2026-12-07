import { promises as fs } from 'fs';
import { createHash, randomUUID } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { gunzip } from 'zlib';
import { promisify } from 'node:util';
const unzip = promisify(gunzip);

import { eventCall as $ } from '../host/agent_host.js';
import { activeSessions } from '../core/agent.js';
import { notifySessionsUpdated } from '../core/chat_bus.js';
import { resetCliSession } from '../llm/cli_sessions.js';
import { persistClearedSession, removeSession, setAssistantFeedback } from '../memory/session.js';
import { removeSessionEvidence } from '../../agent-evidence/index.js';
import { evidenceDir } from '../../agent-evidence/preferences.js';

async function discardEvidence(sessionId) {
    try { await removeSessionEvidence(evidenceDir, sessionId); }
    catch { console.warn('[Agent] Não foi possível excluir as evidências da sessão.'); }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSION_DIR = path.resolve(__dirname, '../sessions');
const ARCHIVE_DIR = path.resolve(__dirname, '../session-archives');
const ARCHIVE_PATH_RE = /^[A-Za-z0-9_-]{1,200}\/\d+\.json\.gz$/;

async function loadArchivedSession(archive) {
    if (!archive?.path || !ARCHIVE_PATH_RE.test(archive.path)) throw new Error('ponteiro de arquivo compactado inválido');
    const filePath = path.join(ARCHIVE_DIR, archive.path);
    const compressed = await fs.readFile(filePath);
    const checksum = createHash('sha256').update(compressed).digest('hex');
    if (archive.checksum && checksum !== archive.checksum) throw new Error('checksum do arquivo compactado não confere');
    return JSON.parse((await unzip(compressed)).toString('utf8'));
}

async function removeArchivedSession(sessionId, archive) {
    const safeId = String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);
    if (!archive?.path || !ARCHIVE_PATH_RE.test(archive.path) || !archive.path.startsWith(`${safeId}/`)) return;
    try { await fs.unlink(path.join(ARCHIVE_DIR, archive.path)); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

// Cache de metadados por mtime: arquivos de sessão podem passar de 2MB e a
// lista relia+parseava todos a cada chamada. Só reparseia quando o mtime muda.
const metaCache = new Map(); // fileName → { mtimeMs, meta }

let listing = null;
async function listSessions(req) {
    /**
     * @register_router sessions/list
     * @method GET
     */
    if (!listing) {
        const current = readSessionList().finally(() => { if (listing === current) listing = null; });
        listing = current;
    }
    const result = await listing;
    if (result.error) return result;
    return req?.query?.includeStatus === '1' ? result : result.sessions;
}

async function readSessionList() {
    try {
        await fs.mkdir(SESSION_DIR, { recursive: true });

        const files = await fs.readdir(SESSION_DIR);
        const jsonFiles = new Set(files.filter(f => f.endsWith('.json')));

        for (const cached of metaCache.keys()) {
            if (!jsonFiles.has(cached)) metaCache.delete(cached);
        }

        const sessions = [];
        let skipped = 0;
        const pendingFiles = [...jsonFiles];
        let nextFile = 0;
        await Promise.all(Array.from({ length: Math.min(8, pendingFiles.length) }, async () => {
        while (nextFile < pendingFiles.length) {
            const fileIndex = nextFile++;
            const file = pendingFiles[fileIndex];
            // Falha em um arquivo (corrompido, deletado no meio) não pode
            // derrubar a lista inteira — pula e segue.
            try {
                const filePath = path.join(SESSION_DIR, file);
                const stat = await fs.stat(filePath);

                let entry = metaCache.get(file);
                if (!entry || entry.mtimeMs !== stat.mtimeMs) {
                    const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
                    entry = {
                        mtimeMs: stat.mtimeMs,
                        meta: {
                            id: data.id ?? file.replace(/\.json$/, ''),
                            created_at: data.created_at,
                            updated_at: stat.mtime.toISOString(),
                            message_count: data.messages?.length ?? 0,
                            title: data.title ?? null,
                            summary: data.summary ?? null,
                            fileName: file
                        }
                    };
                    metaCache.set(file, entry);
                }
                sessions[fileIndex] = { ...entry.meta, active: activeSessions.has(entry.meta.id) };
            } catch (err) {
                skipped++;
                await $('session:error', `listSessions: skipping ${file}: ${err.message}`);
            }
        }

        }));

        return {
            sessions: sessions.filter(Boolean).sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')),
            partial: skipped > 0
        };
    } catch (err) {
        await $('session:error', err.message);
        return { error: 'Unable to read the session list.', code: 'session_list_unavailable' };
    }
}

async function getHistory(req, res, ctx) {
    /**
     * @register_router sessions/:sessionId/history
     * @method GET
     */
    const { params, query } = req;
    const sessionId = params?.sessionId;
    const requestedLimit = query?.limit;
    const limit = requestedLimit === "all"
        ? null
        : Math.max(1, Math.min(1000, Number.parseInt(requestedLimit, 10) || 100));

    if (!sessionId) return { message: "sessionId is required" };

    try {
        const filePath = path.join(SESSION_DIR, `${sessionId}.json`);
        const content = await fs.readFile(filePath, 'utf8');
        const data = JSON.parse(content);

        // Um stub mantém mensagens recentes para o chat ativo. Para o histórico,
        // reidrata o original validado e acrescenta qualquer turno posterior.
        let messages = data.messages || [];
        if (data.archive) {
            const archived = await loadArchivedSession(data.archive);
            messages = [...(archived.messages || []), ...(data.messages || [])];
        }

        // Filtra apenas o necessário para o front. Mensagens assistant com
        // tool_calls e conteúdo vazio são parte do protocolo, não ruído: o
        // MessageList usa esses registros para reconstruir as etapas ReAct ao
        // reabrir/reconciliar a sessão.
        // Copy calls before enriching them; leave the persisted LLM protocol intact.
        const calls = new Map();
        messages = messages.map((message, index) => {
            const copy = { ...message, id: message.id ?? message.metadata?.messageId ?? `legacy:${sessionId}:${index}` };
            if (Array.isArray(message.tool_calls)) copy.tool_calls = message.tool_calls.map(call => {
                const cloned = { ...call };
                if (call.id) calls.set(call.id, cloned);
                return cloned;
            });
            if (message.role === 'tool' && calls.has(message.tool_call_id)) {
                calls.get(message.tool_call_id).result = message.content;
            }
            return copy;
        });

        const filtered = messages.filter(m => {
            if (m.role === 'tool') return false;          // resultados de tool calls
            if (m.role === 'assistant' && !m.content
                && (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0)) return false;
            return true;
        });

        return limit === null ? filtered : filtered.slice(-limit);
    } catch (err) {
        await $('session:error', err.message);
        return null;
    }
}

function normaliseSearchText(value) {
    return String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLocaleLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function trigrams(value) {
    const compact = `  ${value.replace(/\s+/g, ' ').trim()}  `;
    const grams = new Set();
    for (let index = 0; index <= compact.length - 3; index += 1) {
        grams.add(compact.slice(index, index + 3));
    }
    return grams;
}

// Pontua as correspondências mais úteis primeiro: frase literal, cobertura dos
// termos e, por último, trigramas para tolerar acentos, plural e pequenos erros.
function similarityScore(query, text) {
    const haystack = normaliseSearchText(text);
    if (!query || !haystack) return 0;

    const terms = [...new Set(query.split(' ').filter(term => term.length > 1))];
    const matchedTerms = terms.filter(term => haystack.includes(term));
    const phrase = haystack.includes(query);
    const coverage = terms.length ? matchedTerms.length / terms.length : 0;
    const queryGrams = trigrams(query);
    const textGrams = trigrams(haystack);
    let shared = 0;
    for (const gram of queryGrams) if (textGrams.has(gram)) shared += 1;
    const dice = queryGrams.size + textGrams.size
        ? (2 * shared) / (queryGrams.size + textGrams.size)
        : 0;

    // Uma busca de uma palavra não deve trazer tudo por uma vaga coincidência
    // de trigramas. Duas letras também exigem correspondência literal.
    if (!phrase && coverage === 0 && (query.length < 4 || dice < 0.18)) return 0;
    return (phrase ? 1000 : 0) + coverage * 500 + dice * 100;
}

function searchSnippet(text, query) {
    const source = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!source) return '';
    const normalisedSource = normaliseSearchText(source);
    const firstTerm = query.split(' ').find(Boolean) || '';
    const position = normalisedSource.indexOf(firstTerm);
    // A posição normalizada pode divergir ao remover acentos, mas continua uma
    // âncora suficientemente próxima para um trecho curto e legível.
    const start = Math.max(0, position - 72);
    const end = Math.min(source.length, start + 200);
    return `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`;
}

async function searchSessions(req, res, ctx) {
    /**
     * @register_router sessions/search
     * @method GET
     */
    const query = normaliseSearchText(req.query?.q);
    if (query.length < 2) return [];

    try {
        const files = (await fs.readdir(SESSION_DIR)).filter(file => file.endsWith('.json'));
        const results = await Promise.all(files.map(async file => {
            try {
                const filePath = path.join(SESSION_DIR, file);
                const [content, stat] = await Promise.all([fs.readFile(filePath, 'utf8'), fs.stat(filePath)]);
                const data = JSON.parse(content);
                let messages = data.messages || [];
                if (data.archive) {
                    const archived = await loadArchivedSession(data.archive);
                    messages = [...(archived.messages || []), ...messages];
                }

                const fields = [data.title, data.summary, ...messages.map(message => message?.content)];
                let bestScore = 0;
                let bestText = '';
                for (const field of fields) {
                    const score = similarityScore(query, field);
                    if (score > bestScore) {
                        bestScore = score;
                        bestText = field;
                    }
                }
                if (!bestScore) return null;

                return {
                    id: data.id ?? file.replace(/\.json$/, ''),
                    created_at: data.created_at,
                    updated_at: stat.mtime.toISOString(),
                    message_count: messages.length,
                    title: data.title ?? null,
                    summary: data.summary ?? null,
                    match: searchSnippet(bestText, query),
                    score: bestScore,
                    active: activeSessions.has(data.id ?? file.replace(/\.json$/, '')),
                };
            } catch (error) {
                await $('session:error', `searchSessions: skipping ${file}: ${error.message}`);
                return null;
            }
        }));

        return results
            .filter(Boolean)
            .sort((a, b) => b.score - a.score || (b.updated_at || '').localeCompare(a.updated_at || ''))
            .slice(0, 100);
    } catch (error) {
        await $('session:error', `searchSessions: ${error.message}`);
        return [];
    }
}

async function getSessionStatus(req, res, ctx) {
    /**
     * @register_router sessions/:sessionId/status
     * @method GET
     */
    const { params } = req;
    const sessionId = params?.sessionId;

    if (!sessionId) {
        return { error: "sessionId is required" };
    }

    return {
        active: activeSessions.has(sessionId),
        sessionId,
    };
}

async function saveFeedback(sessionId, assistantOrdinal, feedback) {
    if (!sessionId) throw new Error('sessionId is required');
    return setAssistantFeedback(sessionId, assistantOrdinal, feedback);
}

async function setMessageFeedback(req, res, ctx) {
    /**
     * @register_router sessions/:sessionId/feedback
     * @method POST
     */
    try {
        const sessionId = req.params?.sessionId;
        const { assistant_ordinal, value, reason, comment } = req.body ?? {};
        const feedback = await saveFeedback(sessionId, assistant_ordinal, { value, reason, comment });
        return { success: true, feedback };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

async function clearSession(req, res, ctx) {
    /**
     * @register_router sessions/:sessionId/clear
     * @method GET
     */
    const { params, query } = req;
    const sessionId = params?.sessionId;

    try {
        const filePath = path.join(SESSION_DIR, `${sessionId}.json`);
        const content = await fs.readFile(filePath, 'utf8');
        const data = JSON.parse(content);

        await removeArchivedSession(sessionId, data.archive);

        data.messages = [];
        data.summary = null;
        data.archive = null;
        data.compactedAt = null;
        data.evidenceGeneration = randomUUID();
        // O título descrevia a conversa que acabou de ser apagada.
        data.title = null;
        data.title_message_count = 0;

        if (!persistClearedSession({ ...data, id: sessionId })) return false;
        await discardEvidence(sessionId);
        // "Limpar chat" também esquece a sessão Claude Code nativa: o próximo
        // turno começa uma sessão limpa em vez de dar --resume num contexto que
        // o usuário acabou de apagar (ver llm/cli_sessions.js).
        resetCliSession('claude-cli', sessionId);
        notifySessionsUpdated('cleared', sessionId);
        return true;
    } catch (err) {
        await $('session:error', err.message);

        return false;
    }
}

async function deleteSession(req, res, ctx) {
    /**
     * @register_router sessions/:sessionId
     * @method DELETE
     */
    const sessionId = req.params?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId || /[/\\\0]/.test(sessionId)) {
        return { success: false, message: "Invalid sessionId" };
    }

    return deleteStoredSession(sessionId);
}

async function deleteLegacyEmptySession() {
    /**
     * @register_router sessions/legacy/empty
     * @method DELETE
     */
    return deleteStoredSession('');
}

async function deleteStoredSession(sessionId) {
    try {
        const filePath = path.join(SESSION_DIR, `${sessionId}.json`);
        const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
        await removeArchivedSession(sessionId, data.archive);
        removeSession(sessionId);
        await discardEvidence(sessionId);
        metaCache.delete(path.basename(filePath));
        // Deixe consultas iniciadas após o DELETE lerem o diretório novamente.
        listing = null;
        resetCliSession('claude-cli', sessionId);
        notifySessionsUpdated('deleted', sessionId);

        return { success: true, message: `Session ${sessionId} deleted successfully` };
    } catch (err) {
        await $('session:error', err.message);
        
        return { success: false, error: err.message };
    }
}

// ── Configuração do título automático ────────────────────────────────────────
// Mora AQUI e não no index.js do pacote de propósito: o logos escaneia todos os
// .js, mas descarta em silêncio as rotas de um arquivo que estoura ao carregar —
// e o index.js estoura (utils/stream.js importa named exports do 'logos', que é
// CJS). Por isso as rotas declaradas lá nunca sobem. Ver core/session_title_settings.js.

async function getTitleConfig(req, res, ctx) {
    /**
     * @register_router sessions/title-config
     * @method GET
     */
    try {
        const { getTitleSettings } = await import('../core/session_title_settings.js');
        return getTitleSettings();
    } catch (err) {
        await $('session:error', `getTitleConfig: ${err.message}`);
        return { error: err.message };
    }
}

async function setTitleConfig(req, res, ctx) {
    /**
     * @register_router sessions/title-config
     * @method POST
     */
    try {
        const { saveTitleSettings } = await import('../core/session_title_settings.js');
        return saveTitleSettings(req.body ?? {});
    } catch (err) {
        // Erro aqui é payload inválido (modelo fora das pools, `every` fora de
        // faixa) — devolve a mensagem pra tela mostrar o motivo.
        await $('session:error', `setTitleConfig: ${err.message}`);
        return { error: err.message };
    }
}

export {
    listSessions, searchSessions, getHistory, getSessionStatus, clearSession, deleteSession, deleteLegacyEmptySession,
    getTitleConfig, setTitleConfig, setMessageFeedback
};
