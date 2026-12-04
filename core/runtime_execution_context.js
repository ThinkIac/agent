// Contexto interno de uma invocação de tool no runtime.
//
// Não vai nos argumentos da tool, portanto um payload externo não pode forjar
// uma autorização de Flow. Também atravessa awaits, que é necessário para o
// loop `call_llm_agent` chamar as tools escolhidas pelo nó agente.
import { AsyncLocalStorage } from 'node:async_hooks'

const storage = new AsyncLocalStorage()

export function withRuntimeExecutionContext(context, callback) {
  return storage.run(context || null, callback)
}

export function getRuntimeExecutionContext() {
  return storage.getStore() || null
}
