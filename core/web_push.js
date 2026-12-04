import { createHmac } from 'node:crypto'

export function publishWebChatResponse(emit, { subject, sessionId, epoch, seq, response }) {
  const key = process.env.THINKIAC_WEB_PUSH_SIGNING_KEY
  if (!key || !subject || !String(response ?? '').trim()) return

  const intent = [
    `chat:${sessionId}:${epoch}:${seq}`,
    subject,
    'Resposta concluída',
    'Abra o ThinkIac para ver a resposta.',
    `/view/shell/Index?open=chat&session=${encodeURIComponent(sessionId)}`,
    Date.now(),
  ]
  const signature = createHmac('sha256', key)
    .update('thinkiac:web-push:v1\n')
    .update(JSON.stringify(intent))
    .digest('hex')
  return emit('shell:web-push', { intent, signature })
}
