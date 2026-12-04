// cli_exec.js — Invocação genérica e segura de LLM providers via CLI local
//
// Compartilhado pelos providers "modo cli" do catálogo em llm_keys.js
// (claude-cli, ollama-cli). Usa spawn — argv puro, sem shell — e injeta o
// prompt via stdin, nunca via argumento de linha de comando, para não vazar
// o conteúdo do prompt em `ps`/logs do processo nem abrir espaço para
// injeção de comando via texto do usuário. Mesmo princípio de segurança já
// usado em packages/claude/index.js (stdin > argv), generalizado para
// qualquer binário CLI.
//
// IMPORTANTE — spawn, não execFileSync: execFileSync bloqueia o event loop
// inteiro do processo Node até o subprocesso terminar. Isso é inaceitável
// para invocações longas (uma tarefa de Engineer pode ficar minutos
// esperando uma pergunta ser respondida via ask_user) — com execFileSync,
// nenhuma outra sessão/webhook do Agent seria processado nesse meio tempo,
// incluindo o próprio webhook que resolveria a pergunta pendente. Com
// spawn (assíncrono), o resto do processo continua respondendo.

import { spawn } from 'node:child_process'
import { processGroupOptions, terminateProcessTree } from './process_tree.js'
import { classifyCliFailure, describeCliFailure } from './cli_failures.js'

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024 // 10MB

// stderr é a explicação canônica dos CLIs (login expirado, cota, configuração
// inválida etc.). Sem ele, o usuário só recebe "saiu com código 1" e o
// failover fica impossível de diagnosticar. Limita e normaliza o texto para
// manter erros úteis sem despejar uma saída inteira no chat/log.
// Ruído conhecido e INOFENSIVO no stderr do `claude`. Estes avisos saem mesmo
// quando o turno é 100% bem-sucedido (exit 0) — se forem tratados como "o erro",
// mascaram a causa real, que costuma vir no evento `result` do stdout. Ex. real:
// um `--resume` de sessão inexistente exibia o aviso de trust do workspace em
// vez de "No conversation found with session ID".
const BENIGN_STDERR = [
  /Ignoring \d+ permissions?\.allow entries/i,
  /has not been trusted/i,
  /Run Claude Code interactively here once/i,
]

function stripBenign(text) {
  return String(text || '')
    .split('\n')
    .filter(line => line.trim() && !BENIGN_STDERR.some(re => re.test(line)))
    .join(' ')
    .trim()
}

// Em --output-format stream-json o erro real do turno vai no evento `result`
// (is_error:true + errors:[...]), não no stderr. Varre o NDJSON e devolve essas
// mensagens, que são a explicação canônica da falha.
function ndjsonErrors(stdout) {
  const out = []
  for (const line of String(stdout || '').split('\n')) {
    const t = line.trim()
    if (!t || t[0] !== '{') continue
    let obj
    try { obj = JSON.parse(t) } catch { continue }
    if (Array.isArray(obj?.errors) && obj.errors.length) {
      for (const e of obj.errors) out.push(typeof e === 'string' ? e : JSON.stringify(e))
    } else if (obj?.is_error && typeof obj.result === 'string') {
      out.push(obj.result)
    // Codex (--json) usa um formato próprio: {"type":"error","message":…} e
    // {"type":"turn.failed","error":{"message":…}}. Sem estes dois casos, a
    // mensagem real ("You've hit your usage limit… try again at …") ficava
    // enterrada e o erro exposto virava o dump NDJSON inteiro.
    } else if (obj?.type === 'error' && typeof obj.message === 'string') {
      out.push(obj.message)
    } else if (obj?.type === 'turn.failed' && typeof obj.error?.message === 'string') {
      out.push(obj.error.message)
    }
  }
  return out.join(' | ').trim()
}

// Devolve { suffix, kind }: o texto a concatenar na mensagem do erro e a causa
// classificada (ver cli_failures.js), que vira `err.failureKind` pro failover.
function analyzeFailure(stderr, stdout, bin, account) {
  // Ordem de prioridade: erro estruturado do NDJSON > stderr sem o ruído
  // benigno > stderr cru (último recurso, melhor que mensagem vazia).
  const detail = (
    ndjsonErrors(stdout) ||
    stripBenign(stderr) ||
    String(stderr || stdout || '')
  ).replace(/\s+/g, ' ').trim()
  // Guard amigável (em inglês, a pedido) para a falha mais comum do Codex: nenhuma
  // conta logada. O CLI só devolve "exited with code 1" + um 401/"Missing bearer"
  // cru, inútil pra quem só quer usar o chat. Aqui traduzimos isso pra uma
  // instrução acionável. Ver discoverTerminalCodexAccounts em terminal_accounts.js:
  // basta um `codex login` em qualquer perfil do Terminal pra a conta ser
  // descoberta automaticamente.
  if (bin === 'codex' && /401|missing bearer|unauthorized|not logged in|please login/i.test(detail)) {
    const hint = 'No Codex account is logged in. Open a Terminal profile and run `codex login` — Agent auto-discovers any logged-in profile.'
    return { suffix: detail ? `: ${hint} (codex: ${detail.slice(0, 800)})` : `: ${hint}`, kind: 'auth' }
  }
  // Causa nomeada primeiro (crédito, cota, login, modelo) e só então o texto
  // cru do CLI — sem isso, "saiu com código 1" é tudo que o usuário vê quando
  // o saldo da conta acaba.
  const kind = classifyCliFailure(detail)
  const explanation = describeCliFailure(kind, { bin, account })
  if (explanation) {
    return { suffix: detail ? `: ${explanation} (${bin}: ${detail.slice(0, 800)})` : `: ${explanation}`, kind }
  }
  return { suffix: detail ? `: ${detail.slice(0, 1200)}` : '', kind }
}

/**
 * Executa um binário CLI local, envia `input` via stdin e resolve com o stdout.
 *
 * @param {object} opts
 * @param {string}   opts.bin         - binário a executar (ex: "claude", "ollama")
 * @param {string[]} [opts.args]      - argv (sem o nome do binário)
 * @param {string}   opts.input       - conteúdo enviado via stdin (o prompt)
 * @param {string}   [opts.cwd]       - diretório de execução
 * @param {object}   [opts.env]       - variáveis de ambiente extras, mescladas com
 *                                      process.env (ex: { CLAUDE_CONFIG_DIR } pra
 *                                      isolar qual conta/login o binário usa)
 * @param {string}   [opts.accountLabel] - nome da conta do pool (só pra mensagem
 *                                      de erro: "Conta X está sem crédito")
 * @param {number}   [opts.timeoutMs=120000] - 0/null/Infinity desliga o timeout
 *                                      (necessário para tarefas longas de Engineer
 *                                      que podem ficar esperando um ask_user)
 * @param {number}   [opts.maxBuffer=10485760]
 * @param {AbortSignal} [opts.signal] - permite cancelar o subprocesso externamente
 * @returns {Promise<{ stdout: string, commandExecuted: string }>}
 * @throws {Error} com .commandExecuted, .stderr, .stdout, .killed, .signal anexados
 */
export function execCliProvider({
  bin,
  args = [],
  input,
  cwd,
  env,
  accountLabel = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  signal,
}) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Generation aborted by user'), { name: 'AbortError' }))
  if (!bin || typeof bin !== 'string') {
    return Promise.reject(new Error('[cli_exec] "bin" é obrigatório (nome do binário CLI)'))
  }

  const commandExecuted = [bin, ...args].join(' ')

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(bin, args, {
        ...processGroupOptions,
        cwd: cwd || undefined,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      const reason = err.code === 'ENOENT' ? `binário "${bin}" não encontrado no PATH` : err.message
      const wrapped = new Error(`[cli:${bin}] ${reason}`)
      wrapped.commandExecuted = commandExecuted
      reject(wrapped)
      return
    }

    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let settled = false
    let timedOut = false
    let externallyAborted = false
    let termination = null

    const finish = (fn) => { if (!settled) { settled = true; fn() } }

    const hasTimeout = timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0
    const timeoutHandle = hasTimeout
      ? setTimeout(() => { timedOut = true; termination ||= terminateProcessTree(child) }, timeoutMs)
      : null

    const onAbort = () => { externallyAborted = true; termination ||= terminateProcessTree(child) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxBuffer) stdout = Buffer.concat([stdout, chunk])
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxBuffer) stderr = Buffer.concat([stderr, chunk])
    })

    child.on('error', (err) => {
      cleanup()
      finish(() => {
        const reason = err.code === 'ENOENT' ? `binário "${bin}" não encontrado no PATH` : err.message
        const { suffix, kind } = analyzeFailure(stderr.toString('utf8'), stdout.toString('utf8'), bin, accountLabel)
        const wrapped = new Error(`[cli:${bin}] ${reason}${suffix}`)
        wrapped.commandExecuted = commandExecuted
        wrapped.stderr = stderr.toString('utf8').trim()
        wrapped.stdout = stdout.toString('utf8').trim()
        wrapped.failureKind = kind
        wrapped.account = accountLabel
        reject(wrapped)
      })
    })

    child.on('close', async (code, killSignal) => {
      cleanup()
      await termination
      finish(() => {
        const out = stdout.toString('utf8').trim()
        const err = stderr.toString('utf8').trim()

        if (code === 0 && !timedOut && !externallyAborted) {
          resolve({ stdout: out, commandExecuted })
          return
        }

        const reason = timedOut
          ? `timeout após ${timeoutMs}ms`
          : externallyAborted
            ? 'abortado externamente'
            : `saiu com código ${code}${killSignal ? ` (sinal ${killSignal})` : ''}`

        const { suffix, kind } = analyzeFailure(err, out, bin, accountLabel)
        const wrapped = new Error(`[cli:${bin}] ${reason}${suffix}`)
        wrapped.commandExecuted = commandExecuted
        wrapped.stderr = err
        wrapped.stdout = out
        wrapped.killed = timedOut || externallyAborted
        if (externallyAborted) { wrapped.name = 'AbortError'; wrapped.noRetry = true }
        wrapped.signal = killSignal || null
        wrapped.failureKind = kind
        wrapped.account = accountLabel
        reject(wrapped)
      })
    })

    child.stdin.on('error', () => { /* EPIPE etc. — 'close'/'error' do child tratam o resto */ })
    child.stdin.write(input ?? '')
    child.stdin.end()
  })
}

/**
 * Variante streaming: executa o binário CLI em modo NDJSON (--output-format
 * stream-json) e chama `onEvent(obj)` para cada linha JSON emitida no stdout,
 * em tempo real — sem esperar o processo terminar. É o que dá pro Agent
 * mostrar reasoning/tool-steps do Claude "acontecendo", igual OpenRouter,
 * em vez de só o texto final de uma vez (limitação documentada do modo -p).
 *
 * Faz o mesmo tratamento de timeout/abort/erro de execCliProvider. Além do
 * streaming via onEvent, ainda acumula o stdout bruto e resolve com ele, pra
 * quem quiser um fallback de parse pós-fato.
 *
 * @param {object}   opts            - mesmos campos de execCliProvider, mais:
 * @param {(evt:object)=>void} opts.onEvent - callback por linha JSON parseada.
 *                                      Linhas não-JSON são ignoradas (o CLI às
 *                                      vezes emite avisos soltos). Exceções
 *                                      lançadas por onEvent são engolidas pra
 *                                      não derrubar o parse do resto do stream.
 * @returns {Promise<{ stdout: string, commandExecuted: string }>}
 */
export function execCliProviderStream({
  bin,
  args = [],
  input,
  cwd,
  env,
  accountLabel = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER,
  signal,
  onEvent,
}) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Generation aborted by user'), { name: 'AbortError' }))
  if (!bin || typeof bin !== 'string') {
    return Promise.reject(new Error('[cli_exec] "bin" é obrigatório (nome do binário CLI)'))
  }
  if (typeof onEvent !== 'function') {
    return Promise.reject(new Error('[cli_exec] execCliProviderStream requer onEvent (use execCliProvider p/ modo não-streaming)'))
  }

  const commandExecuted = [bin, ...args].join(' ')

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(bin, args, {
        ...processGroupOptions,
        cwd: cwd || undefined,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      const reason = err.code === 'ENOENT' ? `binário "${bin}" não encontrado no PATH` : err.message
      const wrapped = new Error(`[cli:${bin}] ${reason}`)
      wrapped.commandExecuted = commandExecuted
      reject(wrapped)
      return
    }

    let rawOut = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let lineBuf = '' // acumula bytes até o próximo '\n' pra parsear NDJSON linha-a-linha
    let settled = false
    let timedOut = false
    let externallyAborted = false
    let termination = null

    const finish = (fn) => { if (!settled) { settled = true; fn() } }

    const hasTimeout = timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0
    const timeoutHandle = hasTimeout
      ? setTimeout(() => { timedOut = true; termination ||= terminateProcessTree(child) }, timeoutMs)
      : null

    const onAbort = () => { externallyAborted = true; termination ||= terminateProcessTree(child) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const emitLine = (line) => {
      if (externallyAborted) return
      const trimmed = line.trim()
      if (!trimmed) return
      let obj
      try {
        obj = JSON.parse(trimmed)
      } catch {
        return // avisos soltos do CLI que não são JSON — ignora
      }
      try {
        onEvent(obj)
      } catch (e) {
        // onEvent não deve derrubar o parse do resto do stream
        console.warn(`[cli_exec] onEvent lançou (evento ignorado): ${e.message}`)
      }
    }

    child.stdout.on('data', (chunk) => {
      if (rawOut.length < maxBuffer) rawOut = Buffer.concat([rawOut, chunk])
      lineBuf += chunk.toString('utf8')
      let nl
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl)
        lineBuf = lineBuf.slice(nl + 1)
        emitLine(line)
      }
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < maxBuffer) stderr = Buffer.concat([stderr, chunk])
    })

    child.on('error', (err) => {
      cleanup()
      finish(() => {
        const reason = err.code === 'ENOENT' ? `binário "${bin}" não encontrado no PATH` : err.message
        const { suffix, kind } = analyzeFailure(stderr.toString('utf8'), rawOut.toString('utf8'), bin, accountLabel)
        const wrapped = new Error(`[cli:${bin}] ${reason}${suffix}`)
        wrapped.commandExecuted = commandExecuted
        wrapped.stderr = stderr.toString('utf8').trim()
        wrapped.stdout = rawOut.toString('utf8').trim()
        wrapped.failureKind = kind
        wrapped.account = accountLabel
        reject(wrapped)
      })
    })

    child.on('close', async (code, killSignal) => {
      cleanup()
      await termination
      if (lineBuf.length) emitLine(lineBuf) // última linha sem '\n' final
      finish(() => {
        const out = rawOut.toString('utf8').trim()
        const err = stderr.toString('utf8').trim()

        if (code === 0 && !timedOut && !externallyAborted) {
          resolve({ stdout: out, commandExecuted })
          return
        }

        const reason = timedOut
          ? `timeout após ${timeoutMs}ms`
          : externallyAborted
            ? 'abortado externamente'
            : `saiu com código ${code}${killSignal ? ` (sinal ${killSignal})` : ''}`

        const { suffix, kind } = analyzeFailure(err, out, bin, accountLabel)
        const wrapped = new Error(`[cli:${bin}] ${reason}${suffix}`)
        wrapped.commandExecuted = commandExecuted
        wrapped.stderr = err
        wrapped.stdout = out
        wrapped.killed = timedOut || externallyAborted
        if (externallyAborted) { wrapped.name = 'AbortError'; wrapped.noRetry = true }
        wrapped.signal = killSignal || null
        wrapped.failureKind = kind
        wrapped.account = accountLabel
        reject(wrapped)
      })
    })

    child.stdin.on('error', () => { /* EPIPE etc. — 'close'/'error' do child tratam o resto */ })
    child.stdin.write(input ?? '')
    child.stdin.end()
  })
}
