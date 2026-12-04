// routes/permission.js — Ponte HTTP entre o hook PreToolUse do binário `claude`
// (llm/permission_hook.mjs, rodando no subprocesso do provider claude-cli em
// modo interativo) e a decisão do usuário no Chat.
//
// Fluxo:
//   1. Claude quer usar uma ferramenta → hook PreToolUse dispara → POST
//      /agent/permission/ask  (este arquivo).
//   2. Registramos o pedido (core/pending_permissions.js), emitimos o evento
//      `permission_request` pro Chat (UI mostra "Aprovar / Negar") e o request
//      HTTP fica pendurado (await) — é o que "pausa" a ferramenta do Claude.
//   3. Usuário clica → UI faz POST /agent/permission/resolve → resolvemos a
//      promise → o /ask responde a decisão pro hook → o hook devolve
//      allow/deny pro `claude`, que executa ou bloqueia a ferramenta.
//
// Mesmo padrão de routes/engineer.js (ask_user), mas para permissões: o
// subprocesso é um processo Node separado, então a única volta é via rede.

import {
  registerPendingPermission,
  resolveSessionPermission,
} from '../core/pending_permissions.js'
import { emit } from './chat.js'

export async function permissionAsk(req, res) {
  /**
   * @register_router permission/ask
   * @method POST
   */
  const { session_id, tool_name, tool_input, tool_use_id, timeout_ms } = req.body ?? {}

  if (!session_id || !tool_name) {
    res.status(400).json({ error: '`session_id` e `tool_name` são obrigatórios' })
    return
  }

  const { requestId, promise } = registerPendingPermission(
    { sessionId: session_id, toolName: tool_name, toolInput: tool_input ?? {}, toolUseId: tool_use_id ?? null },
    { timeoutMs: timeout_ms ?? undefined },
  )

  // Avisa o Chat — a UI renderiza o card de aprovação preso a esse requestId.
  emit(session_id, 'permission_request', {
    request_id: requestId,
    tool_name,
    tool_input: tool_input ?? {},
    tool_use_id: tool_use_id ?? null,
  })

  // Pendura até o usuário decidir (ou timeout, que resolve como deny).
  const { decision, reason } = await promise
  res.json({ decision, reason: reason ?? null })
}

export async function permissionResolve(req, res) {
  /**
   * @register_router permission/resolve
   * @method POST
   */
  const { request_id, session_id, decision, reason } = req.body ?? {}

  if (!request_id || !session_id || (decision !== 'allow' && decision !== 'deny')) {
    res.status(400).json({ error: '`request_id` e `decision` ("allow"|"deny") são obrigatórios' })
    return
  }

  const ok = resolveSessionPermission(session_id, request_id, decision, reason ?? null)
  if (!ok) {
    res.status(409).json({ ok: false, error: 'Pedido indisponível nesta sessão.' })
    return
  }

  // Avisa o Chat pra atualizar o card (some os botões, mostra a decisão).
  if (session_id) {
    emit(session_id, 'permission_resolved', { request_id, decision, reason: reason ?? null })
  }

  res.json({ ok, request_id, decision })
}
