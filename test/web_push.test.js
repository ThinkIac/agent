import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { publishWebChatResponse } from '../core/web_push.js'

test('publishes an authenticated chat notification without copying the reply', t => {
  const key = 'test signing secret'
  const previous = process.env.THINKIAC_WEB_PUSH_SIGNING_KEY
  process.env.THINKIAC_WEB_PUSH_SIGNING_KEY = key
  t.after(() => {
    if (previous === undefined) delete process.env.THINKIAC_WEB_PUSH_SIGNING_KEY
    else process.env.THINKIAC_WEB_PUSH_SIGNING_KEY = previous
  })

  const message = { sessionId: 'chat & 1', epoch: 'epoch', seq: 12, response: 'private reply' }
  const emit = t.mock.fn()
  publishWebChatResponse(emit, message)
  assert.equal(emit.mock.callCount(), 0)

  publishWebChatResponse(emit, { ...message, subject: 'account' })
  const [event, { intent, signature }] = emit.mock.calls[0].arguments
  assert.equal(event, 'shell:web-push')
  assert.equal(intent[0], 'chat:chat & 1:epoch:12')
  assert.equal(intent[1], 'account')
  assert.match(intent[4], /session=chat%20%26%201$/)
  assert.ok(!JSON.stringify(intent).includes(message.response))
  assert.equal(signature, createHmac('sha256', key)
    .update('thinkiac:web-push:v1\n')
    .update(JSON.stringify(intent))
    .digest('hex'))
})
