// session_channel.js — canal de entrega de mensagens numa sessão de chat.
//
// É o "como um agente de fora fala dentro de uma sessão do Agent": um Flow,
// uma tarefa de Engineer, ou um subprocesso do Claude Code via a tool MCP
// say_to_user (ver llm/mcp_server.js e routes/session_channel.js).
//
// A entrega tem duas metades, e as duas importam:
//
//   1. PERSISTIR (memory/session.pushMessage) — o piso garantido. Mesmo com a
//      aba fechada, sem WS, ou com o front numa versão diferente, a mensagem
//      está no histórico e aparece quando a sessão for aberta.
//   2. AO VIVO (routes/chat.emit → core/chat_bus.publish) — render imediato
//      pelos MESMOS eventos de turno que o chat real usa, então a mensagem
//      entra na conversa sem nenhum caso especial no front.
//
// Best-effort por decisão: nunca lança. Quem chama (um flow no meio de um run,
// um subprocesso terminando uma tarefa) não deve morrer porque a entrega
// cosmética falhou — o retorno { persisted, live } diz o que de fato aconteceu.
//
// O import de routes/chat.js é dinâmico e tardio de propósito: chat.js importa
// core/agent.js, que importa meio runtime — carregar isso no topo criaria um
// ciclo de import para quem só quer mandar uma mensagem.

import { randomUUID } from 'crypto'
import { pushMessage, pushMessageAsync } from '../memory/session.js'

// ── Token da ponte HTTP ──────────────────────────────────────────────────────
//
// As rotas /agent/session/* precisam ficar FORA do gate de cookie do
// packages/auth: quem as chama é um subprocesso (mcp_server.js), que não tem —
// e não teria como ter — sessão de navegador. Mas "fora do gate de cookie" não
// pode virar "aberto": qualquer processo local conseguiria escrever mensagens
// na conversa do usuário. Então elas autenticam por conta própria, com um
// segredo compartilhado, do mesmo jeito que /billing/proxy/ já faz.
//
// O segredo é gerado em memória, sob demanda, e vive só enquanto o servidor
// vive: quem consegue lê-lo é exatamente quem o runtime spawnou (recebe por
// env AGENT_SESSION_TOKEN). Reboot rotaciona de graça, e nada vai pro disco.
let _bridgeToken = null

export function getBridgeToken() {
  if (!_bridgeToken) _bridgeToken = randomUUID()
  return _bridgeToken
}

/** true se `token` é o segredo desta instância. Comparação sobre o valor já gerado. */
export function isValidBridgeToken(token) {
  return Boolean(token) && token === getBridgeToken()
}

/**
 * Entrega `content` na sessão `sessionId`.
 *
 * @param {string} sessionId - id da sessão de chat (o real, o mesmo que o front usa)
 * @param {string} content   - texto da mensagem (Markdown, como qualquer mensagem do chat)
 * @param {'assistant'|'user'} [role] - de quem é a fala; default 'assistant'
 * @returns {Promise<{ persisted: boolean, live: boolean }>}
 */
export async function sendToSession(sessionId, content, role = 'assistant') {
  const sid = String(sessionId || 'default')
  const text = content == null ? '' : String(content)
  const kind = role === 'user' ? 'user' : 'assistant'
  const out = { persisted: false, live: false }

  try {
    pushMessage(sid, { role: kind, content: text })
    out.persisted = true
  } catch { /* segue pro render ao vivo — uma metade ainda é melhor que nenhuma */ }

  try {
    const chat = await import('../routes/chat.js')
    if (typeof chat.emit === 'function') {
      chat.beginEventCycle?.(sid)
      if (kind === 'user') {
        chat.emit(sid, 'user_message', { text, session_id: sid })
      } else {
        // A persistência antecede o evento ao vivo. commit cria o checkpoint
        // de replay e done garante que loading/streaming sempre terminem.
        chat.emit(sid, 'start', { session_id: sid })
        chat.emit(sid, 'token', { text, session_id: sid })
        chat.emit(sid, 'commit', {})
        chat.emit(sid, 'done', { response: text, session_id: sid })
      }
      out.live = true
    }
  } catch { /* persistência já cobriu o piso */ }

  return out
}

// Mensagem autônoma durante um turno. O stream principal conserva seu cursor
// e só publica done quando a resposta principal termina.
export async function sendDuringTurn(sessionId, content, signal, options = {}) {
  const { emit } = await import('../routes/chat.js')
  if (signal?.aborted) return
  const message = { role: 'assistant', content, ...(options.kind === 'progress' ? { kind: 'progress', ...(typeof options.title === 'string' ? { progressTitle: options.title.replace(/\s+/g, ' ').trim().slice(0, 60) } : {}) } : {}), turnUpdateId: randomUUID(), createdAt: new Date().toISOString() }
  await pushMessageAsync(sessionId, message)
  emit(sessionId, 'assistant_message', message)
}
