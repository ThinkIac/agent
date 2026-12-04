// routes/engineer.js — Alias histórico de /agent/session/ask.
//
// A implementação real (e a documentação de por que isso é uma rota HTTP e não
// uma chamada de função) vive em routes/session_channel.js: este arquivo é só
// o nome antigo, mantido porque versões já instaladas do mcp_server.js — em
// worktrees, variantes e subprocessos de longa duração — ainda chamam
// /agent/engineer/ask. Delegar em vez de duplicar garante que as duas rotas
// tenham exatamente o mesmo comportamento.

import { askInSession, authorizeBridge } from './session_channel.js'

export async function engineerAsk(req, res) {
  /**
   * @register_router engineer/ask
   * @method POST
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
    res.status(200).json({ success: false, error: e.message })
  }
}
