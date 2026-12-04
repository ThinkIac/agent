// routes/session_channel.js — ponte HTTP entre um agente externo e uma sessão
// de chat do Agent. É o par de rotas que as tools MCP estáticas say_to_user e
// ask_user (llm/mcp_server.js) chamam.
//
// Por que HTTP e não chamada de função: o mcp_server.js é spawnado como
// `node mcp_server.js` PELO binário `claude` (via --mcp-config), num processo
// Node separado do servidor principal do Agent — não compartilha memória nem
// módulos. A única forma de "voltar" pro processo onde vivem o histórico da
// sessão, o hub WS e o registro de perguntas pendentes é a rede.
//
// As duas rotas são o mesmo canal com bloqueios diferentes:
//
//   POST /agent/session/say  → fala e volta na hora (não bloqueia).
//   POST /agent/session/ask  → fala, registra a pergunta como pendente e
//                               deixa o request pendurado até a resposta
//                               chegar (via routes/chat.js ou o hook `chat`,
//                               que chamam resolvePendingQuestion) ou estourar
//                               o timeout. É assim que o agente "pausa e
//                               espera" sem travar o processo principal.

import { sendToSession, isValidBridgeToken } from '../core/session_channel.js'
import { registerPendingQuestion } from '../core/pending_questions.js'
import { sendProactive } from '../channels/channels.js'

// Estas rotas estão na allowlist do gate de auth (packages/auth/index.js) porque
// o chamador é um subprocesso sem cookie de sessão — então a autenticação é
// aqui, pelo token de processo. Sem ele, qualquer processo local escreveria na
// conversa do usuário. Ver o docblock do token em core/session_channel.js.
export function authorizeBridge(req, res) {
  const header = String(req.headers?.authorization ?? '')
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers?.['x-agent-session-token']
  if (isValidBridgeToken(token)) return true
  res.status(403).json({ success: false, error: 'Token da ponte de sessão ausente ou inválido (AGENT_SESSION_TOKEN).' })
  return false
}

/**
 * Núcleo do ask, compartilhado com routes/engineer.js (/agent/engineer/ask,
 * mantida por compatibilidade). Publica a pergunta na própria sessão — é o que
 * dá contexto pro usuário: ele vê a pergunta na conversa e responde ali mesmo,
 * como responderia a qualquer mensagem.
 *
 * @returns {Promise<string>} o texto da resposta do usuário
 */
export async function askInSession(sessionId, question, { timeoutMs } = {}) {
  // Registra ANTES de publicar: se já houver pergunta pendente nessa sessão,
  // isso lança, e é melhor lançar do que jogar uma pergunta órfã na conversa.
  const promise = registerPendingQuestion(sessionId, question, {
    timeoutMs: timeoutMs ?? undefined, // undefined → default de 30min
  })

  // Fire-and-forget nos dois canais: a entrega da pergunta não deve atrasar
  // nem derrubar a espera pela resposta (que é a Promise acima).
  sendToSession(sessionId, question, 'assistant').catch(() => {})
  sendProactive(
    `Pergunta da sessão "${sessionId}":\n\n${question}\n\n(Responda normalmente pelo chat — a resposta volta pra tarefa em andamento.)`
  ).catch(() => {})

  return await promise
}

export async function sessionSay(req, res) {
  /**
   * @register_router session/say
   * @method POST
   * @description Entrega uma mensagem numa sessão de chat (persistida + ao vivo) e responde na hora. Body: { session_id, message, role? }.
   */
  if (!authorizeBridge(req, res)) return
  const { session_id, message, role } = req.body ?? {}

  if (!session_id || !message) {
    res.status(400).json({ success: false, error: '`session_id` e `message` são obrigatórios' })
    return
  }

  const delivery = await sendToSession(session_id, message, role === 'user' ? 'user' : 'assistant')
  res.json({ success: true, ...delivery })
}

export async function sessionAsk(req, res) {
  /**
   * @register_router session/ask
   * @method POST
   * @description Pergunta na sessão e SEGURA a resposta HTTP até o usuário responder (ou o timeout estourar). Body: { session_id, question, timeout_ms? }.
   */
  if (!authorizeBridge(req, res)) return
  const { session_id, question, timeout_ms } = req.body ?? {}

  if (!session_id || !question) {
    res.status(400).json({ success: false, error: '`session_id` e `question` são obrigatórios' })
    return
  }

  try {
    const answer = await askInSession(session_id, question, { timeoutMs: timeout_ms })
    res.json({ success: true, answer })
  } catch (e) {
    // 200 com success:false — o chamador é uma tool MCP, que precisa distinguir
    // "o usuário não respondeu" de "a ponte caiu"; um 5xx viraria erro de rede.
    res.status(200).json({ success: false, error: e.message })
  }
}

export async function sessionTools(req, res) {
 /**
  * @register_router session/tools
  * @method POST
  * @description Ferramentas vinculadas a um turno ativo, autenticadas por capacidade efêmera.
  */
 const {getTurnTools}=await import('../core/turn_tools.js');
 const header=String(req.headers?.authorization||'');
 const turn=getTurnTools(header.startsWith('Bearer ')?header.slice(7):'');
 if(!turn)return res.status(403).json({success:false,error:'Turno ausente ou encerrado.'});
 try {
  const body=req.body||{};
  if(body.operation==='list')return res.json({success:true,tools:turn.tools});
  if(body.operation!=='call')return res.status(400).json({success:false,error:'Operação inválida.'});
  const result=await turn.call(body.name,body.args||{});
  return res.json({success:true,result});
 }catch(e){return res.status(400).json({success:false,error:e.message});}
}
