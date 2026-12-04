export async function callDeclaredModel(dispatch, { override, system, messages, tools, abortSignal }) {
  abortSignal?.throwIfAborted()
  const selection = override.slice('logos:'.length)
  const separator = selection.indexOf(':')
  const automatic = separator !== -1
  const provider = automatic ? selection.slice(0, separator) : undefined
  const model = automatic ? selection.slice(separator + 1) : selection
  const payload = { system, messages, tools }
  const result = await dispatch('call:llm', {
    model,
    provider,
    declaredOnly: !automatic,
    fromPicker: automatic,
    abortSignal,
    input: { ...payload, prompt: JSON.stringify(payload) },
  })
  abortSignal?.throwIfAborted()
  if (!result?.success || typeof result.text !== 'string') {
    throw Object.assign(new Error(result?.error || 'Modelo declarado indisponível.'), { noRetry: true })
  }
  return {
    _model: model,
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: result.text } }],
  }
}
