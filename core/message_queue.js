// message_queue.js — fila de mensagens do usuário enviadas enquanto o agente
// ainda responde (input não-bloqueante). Drenada no início de cada iteração do
// agentLoop (mensagem entra na PRÓXIMA chamada ao LLM) e pelo runner de turno
// ao terminar (mensagens tardias iniciam novo turno).
//
// Separado de pending_questions.js de propósito: pergunta pendente é uma
// promise que alguém está aguardando; a fila são turnos/iterações futuras.

const queues = new Map() // sessionId → string[]

export function enqueue(sessionId, text) {
  if (!queues.has(sessionId)) queues.set(sessionId, [])
  queues.get(sessionId).push(text)
  return queues.get(sessionId).length
}

export function drain(sessionId) {
  const q = queues.get(sessionId)
  if (!q || q.length === 0) return []
  queues.delete(sessionId)
  return q
}

export function clear(sessionId) {
  queues.delete(sessionId)
}

export function size(sessionId) {
  return queues.get(sessionId)?.length ?? 0
}
