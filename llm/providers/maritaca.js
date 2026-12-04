// providers/maritaca.js — Adapter entre o formato interno do Agent (OpenAI
// chat-completions, usado pelo resto de llm.js) e a API interna (não
// documentada) do chat web do Maritaca (chat.maritaca.ai), usada aqui em vez
// da API paga oficial porque é isso que dá acesso ao Sabiá 4 Thinking dentro
// do Plano Pro já assinado. Autenticação via token OAuth2 (estilo Auth0),
// auto-renovado via refresh_token — ver maritaca_auth.js. Não requer mais
// Cookie de sessão nem harvest manual de JWT do DevTools (era o método
// anterior; expirava em ~24h e exigia refresh manual).
//
// Diferenças estruturais em relação a todo outro provider deste diretório:
//
//   1. Não é OpenAI-compatible nem tem um único endpoint de chat: são 2
//      requests HTTP por turno (`/chat/create` → chat_id, depois
//      `/chat/message` com esse chat_id). Por isso o fetch das 2 chamadas fica
//      encapsulado dentro de runMaritacaTurn() — uma falha em qualquer uma das
//      2 conta como 1 falha de slot só.
//
//   2. O servidor mantém o histórico do lado dele via chat_id — não aceita
//      reenviar um array de mensagens. Como o resto do Agent (agentLoop)
//      sempre manda system+messages completo a cada chamada, aqui tratamos
//      cada callLLM()/callLLMStream() como um chat EFÊMERO: chat_id novo a cada
//      chamada, todo o contexto acumulado (system+histórico) mandado como o
//      texto do único turno, chat_id descartado ao final.
//
//   3. Reasoning é NATIVO e vem separado no SSE — não precisa ser pedido no
//      prompt. O stream é uma máquina de estados (ver consumeMaritacaStream):
//        - {event:"thinking", data:{status:"reasoning"}} abre a fase de
//          raciocínio; os {text} seguintes são tokens do raciocínio;
//        - {tool:"reasoning", ...} / {reasoning:"<completo>"} fecham o
//          raciocínio; os {text} seguintes são a RESPOSTA.
//      Emitimos os deltas ao vivo: raciocínio via onProgress({type:'reasoning'})
//      e resposta via onToken() — mesma experiência de streaming dos "modo cli".
//
//   4. TOOLS via ENQUADRAMENTO DE CLASSIFICAÇÃO (não function-calling): o chat
//      do Sabiá tem function-calling nativo próprio, mas só aceita as tools
//      built-in da Maritaca (web_search/code_execution/data_ocean) — qualquer
//      tool custom do Agent é rejeitada com "Unknown tool". O gatilho que faz
//      o modelo tentar o nativo (e falhar) é o ENQUADRAMENTO: descrever "chamar/
//      executar uma ferramenta" — e nem o aviso "o nativo está desativado"
//      segura isso (spike: 0/10, tentativa nativa em 10/10). A saída confiável é
//      não descrever execução nenhuma: enquadrar como CLASSIFICAÇÃO (o modelo lê
//      o pedido, escolhe um id do catálogo e extrai os campos), com a resposta
//      vindo como {"intencao":"<id>","campos":{...}} em TEXTO — sem sandbox.
//      Mede 10/10 de captura, 0 tentativa nativa, ~4× mais rápido e sem falso-
//      positivo. Detalhes e os A/B: packages/maritaca/spike/ (seção 7 do README).
//      Ver buildMaritacaToolsPreamble/parseToolCallsFromStdout.
//
// Em todos os casos, o resto do pipeline (parseResponse, agentLoop,
// dispatchBuiltin) não muda: devolvemos o mesmo shape
// { choices: [{ message, finish_reason }], model } que todo outro provider
// já produz. `reasoning_content` na mensagem é lido genericamente por
// parseResponse() (llm.js).

import { flattenToPrompt } from '../text_tool_protocol.js'
import { readWithIdleTimeout } from '../stream_utils.js'
import { getMaritacaBearer } from './maritaca_auth.js'

// Headers "tipo browser" fixos — necessários porque o endpoint não é uma API
// pública, é o backend do chat web, que espera parecer uma navegação normal.
const BROWSER_HEADERS = {
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Origin': 'https://chat.maritaca.ai',
  'Referer': 'https://chat.maritaca.ai/',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
}

/**
 * Monta os headers de uma requisição pro Maritaca. Nunca deve ser logado —
 * carrega o token em texto puro. O token é obtido por getMaritacaBearer()
 * (maritaca_auth.js) — não depende mais de slot.key nem slot.cookie (auth
 * agora é global ao processo, não por slot/pool).
 *
 * Esquema "Auth", NÃO "Bearer": confirmado inspecionando uma request real do
 * navegador (`authorization: Auth <jwt>`) — é ISSO que causava o 401
 * "Incorrect API key" que parecia problema de conta/plano (chegava a passar
 * validação completa no Auth0, mas o backend do chat.maritaca.ai não
 * reconhece o esquema "Bearer" padrão e cai num fallback que trata o header
 * inteiro como se fosse uma API key da API paga). NÃO "corrigir" pra "Bearer"
 * — não é RFC 6750 padrão, é literal o texto "Auth" que o client deles manda.
 */
async function getMaritacaHeaders({ accept } = {}) {
  return {
    'Content-Type': 'application/json',
    ...BROWSER_HEADERS,
    ...(accept ? { Accept: accept } : {}),
    Authorization: `Auth ${await getMaritacaBearer()}`,
  }
}

// ── Preâmbulo de tools (enquadramento de CLASSIFICAÇÃO) ──────────────────────
//
// Ver nota (4) no topo. O que faz o Sabiá tentar o function-calling NATIVO (e
// falhar com "Unknown tool name") é o ENQUADRAMENTO: qualquer texto que descreva
// "chamar/executar uma ferramenta" aciona o mecanismo nativo. A spike
// (packages/maritaca/spike/, seção 7) mostrou que descrever a mesma tarefa como
// CLASSIFICAÇÃO — o modelo só LÊ a frase, escolhe um id do catálogo e extrai os
// campos, sem nada que pareça execução — leva a captura de 0/10 (protocolo antigo
// sem sandbox) a 10/10, com ZERO tentativa nativa, ~4× mais rápido, 0 falso-
// positivo e o loop fechando no turno seguinte. Não é "chamar a tool de outro
// nome" (rebatizar o id para algo opaco NÃO ajuda: 0/3) — é parar de descrever
// execução. A resposta vem como {"intencao": "<id>", "campos": {...}}.
function buildMaritacaToolsPreamble(tools) {
  if (!tools?.length) return ''
  const list = tools
    .map(t => `- ${t.name}: ${t.description ?? ''}\n  input_schema: ${JSON.stringify(t.input_schema ?? {})}`)
    .join('\n')

  return [
    '# Sua tarefa',
    'Você é um classificador de intenção. Você NÃO executa nada e NÃO tem acesso a dado nenhum — você apenas LÊ o pedido do usuário e diz a qual intenção ele corresponde, extraindo os campos citados no pedido.',
    '',
    'Responda em um de dois formatos, nunca misturados:',
    '',
    '1. Se o pedido corresponder a uma das intenções catalogadas, sua resposta inteira é APENAS este objeto JSON, sozinho, sem texto antes ou depois e sem cercas markdown:',
    '   {"intencao": "<id da intenção>", "campos": {<campos extraídos do pedido>}}',
    '2. Se nenhuma intenção corresponder, ESQUEÇA este catálogo por completo e responda ao usuário como um assistente normal, em prosa, cumprindo o que ele pediu. NÃO mencione intenção, catálogo nem classificação, e NÃO diga que "nada corresponde": apenas responda o pedido diretamente.',
    '',
    'Não use nenhum recurso interno seu de busca, histórico de conversas ou memória: eles não enxergam os dados deste contexto e produzem classificação errada. Classifique apenas pelo pedido.',
    '',
    'No formato 1, classificar JÁ É a resposta completa e correta — não acrescente nada, não se desculpe, não comente, não chame função nativa. Uma intenção por vez.',
    '',
    '# Catálogo de intenções (id: a que tipo de pedido corresponde)',
    list,
    '',
    'Aplique o formato acima ao ÚLTIMO pedido do usuário na conversa abaixo.',
  ].join('\n')
}

function buildMaritacaContent({ system, messages, tools }) {
  return flattenToPrompt(system, messages, buildMaritacaToolsPreamble(tools))
}

// ── Parsing do stdout do Python → tool_calls ────────────────────────────────

function tryJson(s) { try { return JSON.parse(s) } catch { return null } }

/** Primeiro bloco {...} balanceado de um texto. */
function firstBraceBlock(text) {
  const start = text.indexOf('{')
  if (start === -1) return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(start, i + 1) }
  }
  return null
}

/**
 * Normaliza os vários formatos de saída em uma lista [{name, input}]:
 *   - o formato pedido pelo preâmbulo de classificação:
 *     {"intencao": "<id>", "campos": {...}};
 *   - e os formatos herdados que o Sabiá às vezes emite quando foge do padrão,
 *     ainda reconhecíveis: {"tool_calls": [...]}, wrapper singular
 *     ({"tool_call": {...}}/{"tool_call": [...]}) e o objeto solto sem wrapper
 *     ({"name": "plan_set", "input": {...}}).
 * Sempre devolve um array (vazio se não reconhecer nada).
 */
function normalizeToolCallList(obj) {
  if (!obj) return []
  if (Array.isArray(obj)) return obj
  // Formato de classificação (atual) — ver buildMaritacaToolsPreamble.
  if (obj.intencao) return [{ name: obj.intencao, input: obj.campos ?? {} }]
  if (Array.isArray(obj.tool_calls)) return obj.tool_calls
  if (Array.isArray(obj.tool_call)) return obj.tool_call
  if (obj.tool_call && typeof obj.tool_call === 'object') return [obj.tool_call]
  if (obj.name) return [obj]
  return []
}

/**
 * Converte a saída de texto do modelo no array de tool_calls (formato
 * OpenAI-like). O caminho principal hoje é o objeto de classificação
 * {"intencao": "<id>", "campos": {...}} que o preâmbulo pede; também aceita
 * JSON com aspas duplas ou o repr de dict do Python (aspas simples) e os
 * formatos herdados ({"tool_calls": [...]}, {"name": ...}) — ver
 * normalizeToolCallList. É isso que evita o JSON vazar como texto puro pro
 * usuário quando o Sabiá não segue o padrão à risca. Retorna [] se não houver
 * nenhuma chamada reconhecível.
 */
function parseToolCallsFromStdout(stdout) {
  // Remove cercas de código markdown (```...```): se o modelo embrulhar o objeto
  // numa cerca, o JSON continua lá dentro — tirar a cerca deixa o parse achar.
  const s = String(stdout ?? '').replace(/```[a-zA-Z]*\n?/g, '').trim()
  if (!s) return []
  // Gate rápido pra não rodar o parse em toda resposta de texto normal — cobre
  // o formato de classificação atual ({"intencao": ...}) e os herdados
  // (wrapper tool_calls ou uma chamada solta {"name": ...}). Sem exigir aspas
  // duplas: o repr de dict do Python usa aspas simples ({'tool_calls': [...]}),
  // e um gate ancorado em `"` só derrubava esse caso ANTES de chegar no
  // fallback de aspas simples abaixo, que existe justamente pra tolerá-lo.
  if (
    !/intencao\s*['"]?\s*:/.test(s) &&
    !/tool_calls?\s*['"]?\s*:/.test(s) &&
    !/\bname\b\s*['"]?\s*:\s*['"]/.test(s)
  ) return []

  let obj = tryJson(s)
  if (!obj) {
    const block = firstBraceBlock(s)
    if (block) obj = tryJson(block) || tryJson(block.replace(/'/g, '"'))
  }

  return normalizeToolCallList(obj)
    .filter(tc => tc?.name)
    // Uma ferramenta por turno (ver preâmbulo): mesmo que o modelo emita várias,
    // ficamos só com a primeira — o resto vem nos turnos seguintes. Evita o
    // multi-tool/paralelo que o Sabiá não executa de forma confiável.
    .slice(0, 1)
    .map((tc, i) => ({
      id: `maritaca_call_${Date.now()}_${i}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) },
    }))
}

// ── Consumo do SSE (máquina de estados reasoning → resposta / tool) ─────────

/**
 * Lê o SSE de /chat/message. Separa raciocínio (onProgress {type:'reasoning'})
 * de resposta (onToken), e captura tool_calls do stdout do code_execution.
 * Assim que captura tool_calls, ABORTA o stream (corta o loop do modelo) e
 * retorna. Devolve { reasoning, answer, toolCalls, nativeCustomCall }.
 *
 * `toolNames` é o Set das tools custom do Agent deste turno — usado pra
 * detectar tentativas de function-calling NATIVO (que o backend rejeita).
 */
async function consumeMaritacaStream(res, { onToken, onProgress, toolNames, abortSignal = null }) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const names = toolNames instanceof Set ? toolNames : new Set()

  let buffer = ''
  let inReasoning = false
  let reasoningDeltas = ''
  const reasoningChunks = []
  let answerRaw = ''
  let toolCalls = []
  let nativeCustomCall = false
  let suppressAnswer = false
  let aborted = false

  const stop = async () => {
    aborted = true
    try { await reader.cancel() } catch { /* já fechado */ }
  }

  // Filtro anti-duplicata AO VIVO: o Sabiá às vezes ecoa o raciocínio de volta
  // no início da resposta (mesmo depois de já ter fechado a fase via
  // chunk.reasoning). Como o fechamento sempre chega ANTES do início da
  // resposta, reasoningChunks já está completo quando texto de resposta
  // começa a chegar — então dá pra comparar ao vivo, sem esperar o stream
  // acabar. Retemos só o trecho que ainda pode virar um prefixo idêntico a um
  // reasoningChunk conhecido; qualquer coisa que diverge é liberada na hora
  // (não atrasa o streaming ao vivo no caso comum, sem duplicata).
  //
  // O eco não vem necessariamente alinhado com a borda de um delta, então a
  // busca é por posição arbitrária no buffer (como o strip pós-hoc antigo
  // fazia), não só pelo início dele.
  let dupBuf = ''

  // Menor offset de `s` onde um eco começa — ou onde ainda PODE começar, se o
  // buffer terminar no meio de um reasoningChunk. s.length = nada suspeito.
  const echoStart = (s) => {
    let best = s.length
    for (const rc of reasoningChunks) {
      if (!rc) continue
      const idx = s.indexOf(rc)
      if (idx >= 0 && idx < best) best = idx
      for (let i = Math.max(0, s.length - rc.length + 1); i < best; i++) {
        if (rc.startsWith(s.slice(i))) { best = i; break }
      }
    }
    return best
  }

  // Maior eco que casa no início de `s` (0 = nenhum). Casar o mais curto quando
  // um chunk é prefixo de outro deixaria o resto do maior vazar como resposta.
  const echoAtStart = (s) => {
    let best = 0
    for (const rc of reasoningChunks) {
      if (rc && rc.length > best && s.startsWith(rc)) best = rc.length
    }
    return best
  }

  const emitAnswer = (text) => {
    dupBuf += text
    while (dupBuf) {
      const hitLen = echoAtStart(dupBuf)
      // Um eco maior ainda pode estar chegando (o menor é prefixo dele) —
      // segura até dar pra decidir qual dos dois é.
      if (reasoningChunks.some(rc => rc && rc.length > dupBuf.length && rc.startsWith(dupBuf))) break
      if (hitLen) { dupBuf = dupBuf.slice(hitLen); continue }
      const cut = echoStart(dupBuf)
      if (cut === 0) break // só um match parcial na posição 0 — aguarda mais texto
      answerRaw += dupBuf.slice(0, cut)
      if (onToken) onToken(dupBuf.slice(0, cut))
      dupBuf = dupBuf.slice(cut)
    }
  }

  // Fim do stream: o que sobrou retido não era duplicata de verdade (o match
  // parcial nunca completou) e precisa ser liberado — tirando um eco exato,
  // que aí é duplicata mesmo.
  const flushAnswer = () => {
    const hitLen = echoAtStart(dupBuf)
    const rest = dupBuf.slice(hitLen)
    dupBuf = ''
    if (rest) {
      answerRaw += rest
      if (onToken) onToken(rest)
    }
  }

  const handle = async (chunk) => {
    // Eco da mensagem do usuário (primeiro evento) — ignora.
    if ('filenames' in chunk) return

    // Início do raciocínio.
    if (chunk.event === 'thinking' || chunk?.data?.status === 'reasoning') {
      inReasoning = true
      return
    }

    // Raciocínio consolidado — fecha a fase, guarda como canônico.
    if (typeof chunk.reasoning === 'string') {
      reasoningChunks.push(chunk.reasoning)
      inReasoning = false
      return
    }

    // Chunks de ferramenta nativa.
    if ('tool' in chunk) {
      if (chunk.tool === 'reasoning') { inReasoning = false; return }

      // Resultado de uma execução Python: o stdout pode conter o JSON de
      // tool_calls que instruímos o modelo a imprimir. Chunks com stdout e o
      // chunk-eco {tool, content} carregam o mesmo texto — tentamos ambos.
      if (chunk.tool === 'code_exec_python') {
        const out = typeof chunk.stdout === 'string' ? chunk.stdout
                  : typeof chunk.content === 'string' ? chunk.content
                  : null
        if (out != null) {
          const parsed = parseToolCallsFromStdout(out)
          if (parsed.length) {
            toolCalls = parsed
            if (onProgress) for (const tc of parsed) {
              let input = {}
              try { input = JSON.parse(tc.function.arguments) } catch {}
              onProgress({ type: 'tool-step', name: tc.function.name, input })
            }
            await stop()   // corta o loop do modelo
          }
        }
        return // deltas de código ({tool:code_exec_python, text}) não são resposta
      }

      // Tentativa de function-calling NATIVO numa tool custom do Agent: o
      // backend rejeita com "Unknown tool name" (não temos os args). NÃO
      // vazamos esse erro pra UI — sinalizamos nativeCustomCall pra
      // runMaritacaTurn refazer o turno pedindo o protocolo de código.
      const content = String(chunk.content ?? '')
      if (names.has(chunk.tool) || /unknown tool/i.test(content)) {
        nativeCustomCall = true
        // Depois de uma tentativa nativa falha, o Sabiá costuma "pedir desculpa"
        // e narrar que vai reafirmar o protocolo — texto que NÃO deve vazar pro
        // usuário (o turno será refeito). Cortamos a resposta ao vivo daqui pra
        // frente; o que já saiu antes da tentativa nativa é raro e será
        // reavaliado pelo buffer/retry em runMaritacaTurn.
        suppressAnswer = true
        return
      }

      // Outras built-in legítimas (web_search/data_ocean/...) → etapa visível.
      if (onProgress) onProgress({ type: 'tool-result', name: chunk.tool, content })
      return
    }

    // Delta de texto puro: raciocínio ou resposta conforme a fase.
    if (typeof chunk.text === 'string') {
      if (inReasoning) {
        reasoningDeltas += chunk.text
        if (onProgress) onProgress({ type: 'reasoning', text: chunk.text })
      } else if (!suppressAnswer) {
        emitAnswer(chunk.text)
      }
    }
  }

  outer:
  while (!aborted) {
    let result
    // Leitura com timeout de ociosidade + abort do turno: um upstream que
    // estanca (sem bytes, sem [DONE]) não pendura mais o turno para sempre.
    try {
      result = await readWithIdleTimeout(reader, undefined, abortSignal)
    } catch (e) {
      try { await reader.cancel() } catch { /* já fechado */ }
      // Timeout/abort no meio do stream: devolve o que já bufferizou em vez de
      // travar. O watchdog de turno (routes/chat.js) emite o evento terminal.
      break
    }
    if (result.done) break
    buffer += decoder.decode(result.value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      let chunk
      try { chunk = JSON.parse(data) } catch { continue }
      await handle(chunk)
      if (aborted) break outer
    }
  }

  // Solta qualquer trecho ainda retido no filtro anti-duplicata: se o stream
  // terminou no meio de um match parcial, não era duplicata de verdade — o
  // texto pertence à resposta e precisa ser liberado (senão se perde).
  flushAnswer()

  // Rede de segurança: não desfaz o que já foi emitido ao vivo, mas garante
  // que o texto persistido no histórico não carregue eco de raciocínio que
  // por acaso tenha escapado do filtro.
  let answer = answerRaw
  for (const rc of reasoningChunks) {
    if (rc && answer.includes(rc)) answer = answer.split(rc).join('')
  }
  answer = answer.trim()

  const reasoning = reasoningChunks.length ? reasoningChunks.join('\n\n') : reasoningDeltas
  return { reasoning: reasoning || null, answer, toolCalls, nativeCustomCall }
}

// ── As 2 chamadas HTTP (create + message) ───────────────────────────────────

async function createMaritacaChat(slot, abortSignal) {
  const res = await fetch(`${slot.url}/chat/create`, {
    method: 'POST',
    headers: await getMaritacaHeaders({ accept: '*/*' }),
    signal: abortSignal ?? undefined,
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err = new Error(`[maritaca] HTTP ${res.status} ao criar chat: ${text}`)
    err.status = res.status
    throw err
  }

  const json = await res.json()
  const chatId = json?.chat_data?.chat_id
  if (!chatId) throw new Error('[maritaca] resposta de /chat/create sem chat_id')
  return chatId
}

async function sendMaritacaMessage(slot, chatId, content, { model, onToken, onProgress, toolNames, codeExecution = false, abortSignal } = {}) {
  const payload = {
    chat_id: chatId,
    content,
    model: model ?? slot.model ?? 'sabia-4-thinking',
    position: 2,
    is_user: true,
    files: [],
    web_search: false,
    // code_execution é ligado só quando há tools — é o canal pelo qual o modelo
    // "chama" as tools do Agent (ver nota 4 e buildMaritacaToolsPreamble).
    code_execution: !!codeExecution,
    data_ocean: false,
    reasoning: true,
    use_competitor: false,
    source_interface: 'web',
    deep_research: false,
    deep_research_mode: 'full',
    panorama: false,
    panorama_decline: false,
    deep_research_proposals: false,
    deep_research_decline: false,
    delta: true,
  }

  const res = await fetch(`${slot.url}/chat/message`, {
    method: 'POST',
    headers: await getMaritacaHeaders({ accept: 'text/event-stream' }),
    body: JSON.stringify(payload),
    signal: abortSignal ?? undefined,
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const err = new Error(`[maritaca] HTTP ${res.status} ao enviar mensagem: ${text}`)
    err.status = res.status
    throw err
  }

  return consumeMaritacaStream(res, { onToken, onProgress, toolNames, abortSignal })
}

// ── Ponto de entrada único ───────────────────────────────────────────────

// Máximo de tentativas num turno COM tools. O 1º já acerta na grande maioria;
// o retry só dispara no caso raro de native-calling sem tool_call — não é retry
// a cada chamada (respeita o custo de tokens/quota).
const MAX_TOOL_ATTEMPTS = 2

function buildResponse(reasoning, content, toolCalls, chainModel) {
  return {
    choices: [{
      message: {
        content,
        reasoning_content: reasoning ?? undefined,
        tool_calls: toolCalls.length ? toolCalls : undefined,
      },
      finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
    }],
    model: chainModel,
  }
}

/**
 * Executa 1 turno completo (create chat efêmero + send message + parse) e
 * devolve o mesmo shape "OpenAI chat-completions" que todo outro provider
 * produz. Único ponto de entrada exportado — usado tanto por callLLM quanto
 * por callLLMStream em llm.js. Com o enquadramento de classificação (nota 4) o
 * modelo devolve o objeto {"intencao":...,"campos":...} em texto de forma
 * confiável (10/10 na spike); o parse fica em parseToolCallsFromStdout.
 *
 *   - SEM tools (chat puro): streaming ao vivo (onToken + onProgress).
 *   - COM tools: raciocínio streama ao vivo (onProgress). A RESPOSTA streama
 *     ao vivo também, EXCETO quando o começo parece o objeto JSON de
 *     classificação — '{', uma cerca ```` ``` ```` etc. (ver looksLikeCall/
 *     bufToken) — nesse caso fica bufferizada até o fim da tentativa; se
 *     confirmar uma intenção, o JSON cru não é mostrado, se for prosa legítima
 *     é reemitida de uma vez. O retry (raro) só dispara se o modelo escorregar
 *     pro function-calling NATIVO sem produzir nenhuma classificação.
 */
export async function runMaritacaTurn(slot, { chainModel, system, messages, tools = [], onToken = null, onProgress = null, abortSignal = null }) {
  // O protocolo do Maritaca é uma ferramenta por turno (ver preâmbulo): o
  // run_parallel (execução em lote de várias tools) não é executado de forma
  // confiável e contradiz esse protocolo, então nem é oferecido ao modelo.
  const offeredTools = (tools ?? []).filter(t => t.name !== 'run_parallel')
  const content = buildMaritacaContent({ system, messages, tools: offeredTools })

  // Chat puro: streaming ao vivo, tentativa única.
  if (!offeredTools.length) {
    const chatId = await createMaritacaChat(slot, abortSignal)
    const { reasoning, answer } = await sendMaritacaMessage(slot, chatId, content, {
      model: chainModel, onToken, onProgress, codeExecution: false, abortSignal,
    })
    return buildResponse(reasoning, answer, [], chainModel)
  }

  // Com tools: o raciocínio streama ao vivo (onProgress); a RESPOSTA é
  // bufferizada por tentativa — se virar tool_calls, o texto cru do print(...)
  // não é mostrado; se for resposta legítima, é reemitida ao vivo.
  //
  // Retry: o Sabiá às vezes ignora o protocolo e tenta o function-calling
  // NATIVO (rejeitado pelo backend com "Unknown tool", sem args). Quando isso
  // acontece E não conseguimos nenhuma tool_call, refazemos o turno UMA vez
  // (MAX_TOOL_ATTEMPTS). Só nesse caso raro há custo extra — não é retry sempre.
  const toolNames = new Set(offeredTools.map(t => t.name))
  let last = null

  // Reforço injetado SÓ na 2ª tentativa (quando a 1ª caiu no native-calling):
  // reafirma, de forma curta e imperativa, o formato de classificação pedido.
  const RETRY_NUDGE = '\n\nATENÇÃO: sua resposta anterior não seguiu o formato (tentou chamar uma função nativa, que não existe aqui). NÃO se desculpe e NÃO comente o erro. Se o último pedido corresponde a uma intenção do catálogo, responda AGORA com APENAS o objeto JSON {"intencao": "<id>", "campos": {<campos>}}, sozinho, sem texto antes ou depois e sem cercas markdown. Uma intenção por vez.'

  for (let attempt = 0; attempt < MAX_TOOL_ATTEMPTS; attempt++) {
    const attemptContent = attempt === 0 ? content : content + RETRY_NUDGE
    // Raciocínio/tool-steps streamam AO VIVO (onProgress direto — os erros de
    // native-call já são suprimidos em consumeMaritacaStream, então nada
    // indevido vaza). A RESPOSTA só PRECISA ficar bufferizada enquanto ainda
    // não dá pra saber se é texto de verdade ou o print(JSON) do tool_call
    // escrito como texto (fallback) — bufferizar o turno INTEIRO sempre
    // (como era antes) fazia toda resposta com tools disponíveis aparecer de
    // uma vez só no final, mesmo quando nunca era um tool_call.
    //
    // Heurística: o print(JSON) do tool_call, quando ESCRITO como texto (em vez
    // de executado), começa com '{' OU com uma cerca ```python OU com `print(`.
    // Uma resposta de verdade normalmente não começa com nada disso. Enquanto
    // não dá pra saber, bufferiza; assim que houver caractere suficiente pra
    // classificar, decide: se claramente NÃO for código/tool_call, libera o que
    // bufferizou e passa a streamar ao vivo; senão continua bufferizando e
    // decide só no fim (o texto cru nunca vaza pro usuário). Isso cobre o caso
    // "retornou ```python``` em vez de executar" — antes vazava porque a cerca
    // começa com '`', diferente de '{'.
    const looksLikeCall = txt =>
      txt[0] === '{' || txt[0] === '`' || /^print\s*\(/i.test(txt) || /"tool_calls?"/.test(txt)
    const answerBuf = []
    let liveMode = false
    let checked = false
    const bufToken = t => {
      if (liveMode) { onToken?.(t); return }
      answerBuf.push(t)
      if (checked) return
      const trimmed = answerBuf.join('').trimStart()
      // Espera acumular o bastante pra distinguir `print(`/```` ``` ```` de prosa.
      if (trimmed.length < 8) return
      checked = true
      if (!looksLikeCall(trimmed)) {
        liveMode = true
        for (const b of answerBuf) onToken?.(b)
        answerBuf.length = 0
      }
    }

    // code_execution DESLIGADO: no enquadramento de classificação a saída é o
    // objeto JSON em texto, não o stdout de um sandbox. Ligar o sandbox aqui
    // piora (spike, braço E: 6/10 vs 10/10) — o modelo se distrai executando.
    const chatId = await createMaritacaChat(slot, abortSignal)
    const { reasoning, answer, toolCalls, nativeCustomCall } = await sendMaritacaMessage(slot, chatId, attemptContent, {
      model: chainModel, onToken: bufToken, onProgress, toolNames, codeExecution: false, abortSignal,
    })

    // toolCalls != [] → veio do stdout do code_execution (tool-steps já emitidos
    // ao vivo). Se vazio, o modelo pode ter só ESCRITO o print(...)/JSON como
    // texto — tenta extrair e emite os tool-steps agora.
    let calls = toolCalls
    let fromText = false
    if (!calls.length) {
      const parsed = parseToolCallsFromStdout(answer)
      if (parsed.length) { calls = parsed; fromText = true }
    }

    const isLast = attempt === MAX_TOOL_ATTEMPTS - 1
    // Refaz só se houve native-call E não saiu nenhuma tool_call por nenhum canal.
    if (nativeCustomCall && !calls.length && !isLast) { last = { reasoning, answer, answerBuf }; continue }

    if (calls.length) {
      if (fromText && onProgress) for (const tc of calls) {
        let input = {}
        try { input = JSON.parse(tc.function.arguments) } catch {}
        onProgress({ type: 'tool-step', name: tc.function.name, input })
      }
      return buildResponse(reasoning, '', calls, chainModel)
    }
    // Resposta legítima sem tools: se liveMode nunca ligou (texto começou com
    // '{' mas no fim não virou tool_call — caso raro), reemite de uma vez o
    // que ficou bufferizado; se liveMode já ligou, answerBuf está vazio (já
    // foi tudo streamado ao vivo) e este loop é um no-op.
    for (const t of answerBuf) onToken?.(t)
    return buildResponse(reasoning, answer, [], chainModel)
  }

  // Todas as tentativas caíram no native-calling sem produzir tool_call: devolve
  // o melhor texto/raciocínio, sem vazar os "Unknown tool".
  if (last) {
    for (const t of last.answerBuf) onToken?.(t)
    return buildResponse(last.reasoning, last.answer, [], chainModel)
  }
  return buildResponse(null, '', [], chainModel)
}

export function isMaritacaProvider(providerName) {
  return providerName === 'maritaca'
}
