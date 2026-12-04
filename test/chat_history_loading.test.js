import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [home, sessions] = await Promise.all([
    readFile(new URL("../views/Home.svelte", import.meta.url), "utf8"),
    readFile(new URL("../routes/sessions.js", import.meta.url), "utf8"),
]);

// A resposta de uma sessão que deixou de estar ativa não pode sobrescrever o
// chat atualmente aberto; o histórico completo é solicitado para reabrir um
// chat sem perder as mensagens mais antigas.
assert.match(home, /let sessionActivation = 0;/);
assert.match(home, /const activation = \+\+sessionActivation;/);
assert.match(home, /if \(activation !== sessionActivation \|\| sessionId !== sid\) return;/);
assert.match(home, /function historyPath\(sid\).*limit=all/s);
assert.match(home, /api\(historyPath\(sid\), "GET"\)/);
assert.match(home, /activateSession\(newId, newHistory\)/);
assert.match(home, /const data = prefetchedHistory \?\? await api\(historyPath\(sid\), "GET"\)/);

// Uma resposta vazia não é confiável como cache: a próxima abertura deve
// tentar reidratar do servidor novamente.
assert.match(home, /if \(loadedHistory\.length > 0\) sessionCache\[sid\] = loadedHistory;/);
assert.match(home, /else delete sessionCache\[sid\];/);

// A reconciliação troca o snapshot de forma atômica: uma leitura vazia
// transitória não apaga steps e mensagens que continuam visíveis no cache.
assert.match(home, /if \(refreshed\.length > 0\) sessionCache\[sid\] = refreshed;/);

// A barra móvel ocupa seu próprio espaço no layout; uma pseudo-camada sobre o
// chat esconderia a primeira mensagem ao voltar para o topo.
assert.doesNotMatch(home, /\.chat-panel::before/);

// O endpoint mantém compatibilidade com limites numéricos e aceita a leitura
// integral solicitada pela interface.
assert.match(sessions, /requestedLimit === "all"/);
assert.match(sessions, /return limit === null \? filtered : filtered\.slice\(-limit\);/);

// Tool calls sem preâmbulo textual são as etapas ReAct canônicas. O endpoint
// precisa entregá-las ao MessageList para que uma reconciliação não reduza a
// timeline a zero, deixando apenas a resposta final sumarizada.
assert.match(sessions, /Array\.isArray\(m\.tool_calls\)/);
assert.match(sessions, /m\.tool_calls\.length === 0/);
assert.doesNotMatch(sessions, /assistant' && !m\.content\) return false/);

console.log("chat history loading: ok");
