// stream_utils.js — utilitários universais de liveness para consumo de streams
// de provider. Cada provider tem uma interface de comunicação diferente
// (SSE/ReadableStream da maritaca, fetch bloqueante do anthropic, stream do
// claude-cli), mas TODOS devem obedecer o mesmo contrato em essência: nunca
// bloquear para sempre. Um upstream que estanca (para de mandar bytes sem
// fechar nem mandar [DONE]) precisa render um erro, não uma UI presa em
// "pensando".

// Timeout de ociosidade padrão por LEITURA de stream de provider. Mais curto
// que o watchdog de turno (routes/chat.js) para o provider se recuperar antes,
// com uma mensagem específica.
export const STREAM_IDLE_MS = 90_000

class AbortError extends Error {
  constructor(message = 'Aborted') {
    super(message)
    this.name = 'AbortError'
  }
}

class StreamIdleTimeoutError extends Error {
  constructor(ms) {
    super(`stream idle timeout after ${ms}ms`)
    this.name = 'StreamIdleTimeoutError'
  }
}

/**
 * `reader.read()` com timeout de ociosidade + AbortSignal. Resolve com o
 * resultado normal do read ({ done, value }); rejeita com StreamIdleTimeoutError
 * se nenhum chunk chega dentro de `ms`, ou com AbortError se o signal abortar.
 * Não cancela o reader — cabe ao chamador decidir (geralmente reader.cancel()).
 */
export function readWithIdleTimeout(reader, ms = STREAM_IDLE_MS, signal = null) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(arg)
    }
    const timer = setTimeout(() => finish(reject, new StreamIdleTimeoutError(ms)), ms)
    const onAbort = () => finish(reject, new AbortError())

    if (signal) {
      if (signal.aborted) return finish(reject, new AbortError())
      signal.addEventListener('abort', onAbort, { once: true })
    }

    reader.read().then(
      (r) => finish(resolve, r),
      (e) => finish(reject, e),
    )
  })
}

export function isStreamIdleTimeout(err) {
  return err instanceof StreamIdleTimeoutError || err?.name === 'StreamIdleTimeoutError'
}

// ── Filtro ao vivo de tags <think> ──────────────────────────────────────────
//
// parseResponse() (llm.js) já separa <think>...</think> do texto visível, mas
// só roda depois que o stream terminou — ou seja, depois que TODO texto
// (raciocínio incluso) já foi emitido ao vivo via onToken pro chat. Pra
// providers que embutem o raciocínio como tag inline no delta de conteúdo
// (padrão comum em modelos estilo DeepSeek-R1/Qwen servidos sem um campo
// `reasoning_content`/`thinking` separado), isso vazava o raciocínio completo
// na resposta visível antes que o strip pós-hoc pudesse agir.
//
// createThinkTagFilter() intercepta os deltas ANTES de onToken, roteando o
// texto entre <think>/<thinking> para onReasoning() e o resto pra onText() —
// cuidando de tags partidas entre chunks (não libera um sufixo que ainda pode
// virar o início de uma tag até saber que não é). Vive aqui (e não em llm.js)
// porque o caminho OpenAI-compatible genérico e o adapter do ollama
// (providers/ollama.js) precisam exatamente do mesmo filtro.
// Alguns gateways, incluindo a resposta atual do Pekpik/smart-chat, usam
// `<thought>` em vez de `<think>`. O conteúdo tem a mesma semântica e precisa
// ser retirado do texto visível tanto no streaming quanto no parse final.
const THINK_TAGS = ['think', 'thinking', 'thought']
const THINK_OPEN_RE = new RegExp(`<(${THINK_TAGS.join('|')})>`, 'i')
const THINK_CLOSE_RE = new RegExp(`</(${THINK_TAGS.join('|')})>`, 'i')
const THINK_MAX_MARKER_LEN = Math.max(...THINK_TAGS.map(t => t.length)) + 3 // "</" + nome + ">"

function thinkTagPartialSuffixLen(s) {
  const from = Math.max(0, s.length - THINK_MAX_MARKER_LEN)
  for (let i = from; i < s.length; i++) {
    const suffix = s.slice(i)
    if (!suffix.startsWith('<')) continue
    for (const t of THINK_TAGS) {
      if (`<${t}>`.startsWith(suffix) || `</${t}>`.startsWith(suffix)) return i
    }
  }
  return s.length
}

export function createThinkTagFilter(onText, onReasoning) {
  let buf = ''
  let inTag = false

  function drain(final) {
    for (;;) {
      if (!inTag) {
        const m = buf.match(THINK_OPEN_RE)
        if (m) {
          if (m.index > 0) onText(buf.slice(0, m.index))
          buf = buf.slice(m.index + m[0].length)
          inTag = true
          continue
        }
        const safe = final ? buf.length : thinkTagPartialSuffixLen(buf)
        if (safe > 0) { onText(buf.slice(0, safe)); buf = buf.slice(safe) }
        return
      }
      const m = buf.match(THINK_CLOSE_RE)
      if (m) {
        if (m.index > 0) onReasoning(buf.slice(0, m.index))
        buf = buf.slice(m.index + m[0].length)
        inTag = false
        continue
      }
      const safe = final ? buf.length : thinkTagPartialSuffixLen(buf)
      if (safe > 0) { onReasoning(buf.slice(0, safe)); buf = buf.slice(safe) }
      return
    }
  }

  return {
    push(text) { buf += text; drain(false) },
    end() { drain(true) },
  }
}
