// pending_questions.js — Registro de perguntas pendentes por sessão.
//
// É a metade "espera" do canal de sessão (core/session_channel.js faz a metade
// "entrega"). Usado por askInSession em routes/session_channel.js (POST
// /agent/session/ask, e o alias legado /agent/engineer/ask), chamada pela
// tool MCP ask_user rodando dentro do subprocesso do Claude Code — ver
// llm/mcp_server.js — pra que qualquer execução em background (chat delegado,
// run_claude, tarefa de Engineer, Flow) possa pausar, mandar uma pergunta pro
// canal real do usuário, e retomar só quando a resposta chegar — sem travar o
// processo principal do Agent (cli_exec.js já resolve a parte de spawn não-
// bloqueante; isso aqui é o "onde a resposta entra de volta").
//
// Integração: routes/chat.js (chatStream) e hooks/index.js (hook `chat`) —
// os dois pontos de entrada de mensagem pra sessões do Agent — checam
// hasPendingQuestion(sessionId) ANTES de rotear pro runAgent normal; se
// houver pergunta pendente, a mensagem recebida vira a resposta em vez de
// iniciar um novo turno do agente.
//
// Escopo: cobre sessões do Agent (routes/chat.js, hook `chat`). NÃO cobre
// os bots de WhatsApp de packages/whatsapp-manager e packages/evolution-manager
// — eles têm loops de agente próprios (dispatchEvent('llm:call', ...)),
// independentes do runAgent/sessionId do Agent, então uma pergunta feita a
// partir de uma sessão desses bots não tem hoje um lugar pra "voltar".
// Integrar esse caminho é uma decisão à parte — precisa saber qual desses
// bots é o canal real que se quer usar antes de tocar no loop deles.

const pending = new Map() // sessionId -> { resolve, reject, question, createdAt, timeoutHandle }

export function hasPendingQuestion(sessionId) {
  return pending.has(sessionId)
}

export function peekPendingQuestion(sessionId) {
  const p = pending.get(sessionId)
  return p ? { question: p.question, createdAt: p.createdAt } : null
}

/**
 * Registra uma pergunta pendente pra `sessionId` e devolve uma Promise que
 * resolve com o texto de resposta (via resolvePendingQuestion) ou rejeita
 * por timeout/cancelamento. Só uma pergunta pendente por vez por sessão.
 *
 * @param {string} sessionId
 * @param {string} question
 * @param {{ timeoutMs?: number }} opts - default 30min; 0/null/Infinity = sem teto
 */
export function registerPendingQuestion(sessionId, question, { timeoutMs = 30 * 60_000 } = {}) {
  if (pending.has(sessionId)) {
    throw new Error(`Já existe uma pergunta pendente pra sessão "${sessionId}".`)
  }

  return new Promise((resolve, reject) => {
    const hasTimeout = timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0
    const timeoutHandle = hasTimeout
      ? setTimeout(() => {
          pending.delete(sessionId)
          reject(new Error(`Usuário não respondeu em ${Math.round(timeoutMs / 60000)}min.`))
        }, timeoutMs)
      : null

    pending.set(sessionId, {
      resolve, reject, question,
      createdAt: new Date().toISOString(),
      timeoutHandle,
    })
  })
}

/**
 * Resolve a pergunta pendente de `sessionId` com o texto de resposta.
 * @returns {boolean} true se havia pergunta pendente (e foi resolvida)
 */
export function resolvePendingQuestion(sessionId, answerText) {
  const p = pending.get(sessionId)
  if (!p) return false
  pending.delete(sessionId)
  if (p.timeoutHandle) clearTimeout(p.timeoutHandle)
  p.resolve(answerText)
  return true
}

/** Cancela a pergunta pendente de `sessionId` (rejeita a Promise). */
export function cancelPendingQuestion(sessionId, reason = 'cancelado') {
  const p = pending.get(sessionId)
  if (!p) return false
  pending.delete(sessionId)
  if (p.timeoutHandle) clearTimeout(p.timeoutHandle)
  p.reject(new Error(reason))
  return true
}
