import { readFileSync, writeFileSync } from 'fs'

let code = readFileSync('/code/apps/thinkiac/packages/agent/core/agent.js', 'utf8')
const lines = code.split('\n')
const originalLines = [...lines]

// ====================================================
// PATCH 1: Import do micro.js
// ====================================================
const importLineIdx = lines.findIndex(l => l.includes("import { getMetacore } from './metacore.js'"))
if (importLineIdx !== -1) {
  lines.splice(importLineIdx + 1, 0, "import { getMicroManager, microExecuteAll } from './micro.js'")
  console.log(`✅ Import micro.js adicionado após linha ${importLineIdx + 1}`)
}

// ====================================================
// PATCH 2: Limpar bloco Metacore duplicado no agentLoop
// ====================================================
const metacoreCmdIdx = lines.findIndex(l => l.trim() === "const metacoreCmd = metacore.checkPatterns(sessionId) ? null : null;")
if (metacoreCmdIdx !== -1) {
  lines.splice(metacoreCmdIdx, 1)
  console.log(`✅ Linha redundante const metacoreCmd removida (linha ${metacoreCmdIdx + 1})`)
}

// ====================================================
// PATCH 3: Adicionar microManager + effectiveSystem + hint injection
// ====================================================
const crossHintIdx = lines.findIndex(l => l.trim() === "let crossSessionHint = null;")
if (crossHintIdx !== -1) {
  // Add microManager and effectiveSystem declarations
  lines.splice(crossHintIdx + 1, 0,
    "    let effectiveSystem = null;",
    "    const microManager = getMicroManager();"
  )
  console.log(`✅ microManager + effectiveSystem declarados após linha ${crossHintIdx + 1}`)
}

// ====================================================
// PATCH 4: Injeta crossSessionHint no system prompt
// Procurar: "currentSystem = _cachedSystem.replace(" no loop
// Precisamos adicionar hint injection ANTES de chamar callLLM
// ====================================================
const callLLMIdx = lines.findIndex(l =>
  l.trim().includes("const response = await callLLM({ system: currentSystem,") &&
  !l.trim().startsWith('//')
)
if (callLLMIdx !== -1) {
  // Adicionar injeção de hint + reorient command ANTES da chamada LLM
  lines.splice(callLLMIdx, 0,
    `    // ─── Cross-session hint injection ─────────────────────────────────`,
    `    if (crossSessionHint) {`,
    `      currentSystem = currentSystem + '\\n\\n[Cross-session Hint] ' + crossSessionHint;`,
    `    }`,
    `    `,
    `    // ─── Reorient command do Metacore ──────────────────────────────────`,
    `    if (cmd?.action === 'reorient') {`,
    `      currentSystem = currentSystem + '\\n\\n[Metacore Directive] ' + cmd.instruction;`,
    `    }`,
    `    // ────────────────────────────────────────────────────────────────────`,
  )
  console.log(`✅ Cross-session hint + reorient injection adicionado antes da linha ${callLLMIdx + 1}`)
}

// ====================================================
// PATCH 5: Adicionar metacore.observe() após execução das tools
// Procurar o início do bloco "if (meta.shouldReflect())" após o for de tool_calls
// ====================================================
// Vamos adicionar observe() no bloco after tool execution + before metacognition reflect
const reflectIdx = lines.findIndex(l =>
  l.trim() === "if (meta.shouldReflect()) {" &&
  !l.trim().startsWith('//')
)
if (reflectIdx !== -1) {
  lines.splice(reflectIdx, 0,
    `    // ─── Metacore: observe a iteração ───────────────────────────────────`,
    `    try {`,
    `      const iterationErrors = parsed.tool_calls`,
    `        .filter(tc => {`,
    `          const toolMsg = getMessages(sessionId)`,
    `            .filter(m => m.role === 'tool' && m.tool_call_id)`,
    `          const lastToolMsg = toolMsg[toolMsg.length - 1]`,
    `          return lastToolMsg?.content?.includes('Error') || lastToolMsg?.content?.includes('Failed')`,
    `        })`,
    `      await metacore.observe({`,
    `        sessionId,`,
    `        iteration: iterations,`,
    `        toolCalls: parsed.tool_calls.map(tc => ({ name: tc.name, input: tc.input })),`,
    `        errors: iterationErrors.length > 0 ? iterationErrors : [],`,
    `        duration: 0, // calculado externamente se necessário`,
    `        madeProgress: true,`,
    `        approximationLevel: _classifiedTools.get(sessionId) ? 'classified' : 'default',`,
    `      })`,
    `    } catch (e) {`,
    `      console.warn('[Metacore] observe falhou:', e.message)`,
    `    }`,
    `    // ─────────────────────────────────────────────────────────────────────`,
  )
  console.log(`✅ metacore.observe() adicionado antes da linha ${reflectIdx + 1}`)
}

// ====================================================
// PATCH 6: Adicionar learnTemplate no final bem-sucedido
// Procurar "return finalText || 'Concluido.';" e adicionar aprendizado antes
// ====================================================
const returnFinalIdx = lines.findIndex(l =>
  l.trim() === "return finalText || 'Concluido.';"
)
if (returnFinalIdx !== -1) {
  lines.splice(returnFinalIdx, 0,
    `    // ─── Metacore: aprender com o sucesso ───────────────────────────────`,
    `    try {`,
    `      const toolCalls = getMessages(sessionId)`,
    `        .filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls))`,
    `        .flatMap(m => m.tool_calls.map(tc => tc.name || tc.function?.name))`,
    `        .filter(Boolean)`,
    `      const msgs = getMessages(sessionId)`,
    `      const lastUserMsg = [...msgs].reverse().find(m => m.role === 'user')`,
    `      await metacore.learnTemplate({`,
    `        sessionId,`,
    `        objective: lastUserMsg?.content?.slice(0, 200) || '',`,
    `        toolsUsed: [...new Set(toolCalls)],`,
    `        template: \`Pipeline concluída: \${toolCalls.slice(0, 5).join(' → ')}\`,`,
    `      })`,
    `    } catch (e) {`,
    `      console.warn('[Metacore] learnTemplate falhou:', e.message)`,
    `    }`,
    `    // ───────────────────────────────────────────────────────────────────`,
  )
  console.log(`✅ metacore.learnTemplate() adicionado antes do return`)
}

// ====================================================
// PATCH 7: Usar MicroManager para execução paralela de tools
// Modificar o for loop de tool_calls para detectar tools independentes
// e executá-las via MicroManager.executeAll()
// ====================================================
// Isso é mais complexo - vamos modificar o bloco do for loop
// Procurar: "for (const tc of parsed.tool_calls) {" 
const forLoopStartIdx = lines.findIndex(l =>
  l.trim() === "for (const tc of parsed.tool_calls) {"
)
if (forLoopStartIdx !== -1) {
  // Encontrar onde termina o for loop (o fechamento "}" depois de pushMessage + agent:tool-end)
  // E substituir todo o bloco por uma versão que usa MicroManager para batches paralelos
  
  // Vamos encontrar o end do for loop - último "}" após agent:tool-end
  const toolEndIdx = lines.findIndex((l, i) =>
    i > forLoopStartIdx && l.trim() === "$('agent:tool-end', { sessionId, iteration: iterations, tool: tc.name, result, is_error });"
  )
  
  let forLoopEndIdx = -1
  if (toolEndIdx !== -1) {
    // Procurar o "}" que fecha o for loop - deve estar 1-2 linhas após tool-end e bag injection
    for (let i = toolEndIdx + 1; i < Math.min(toolEndIdx + 10, lines.length); i++) {
      if (lines[i].trim() === '}' || lines[i].trim() === '}') {
        forLoopEndIdx = i
        break
      }
    }
  }

  if (forLoopEndIdx !== -1) {
    // Remove o for loop inteiro e substitui
    const forLoopLines = lines.splice(forLoopStartIdx, forLoopEndIdx - forLoopStartIdx + 1)
    
    const newForLoop = [
      `    // ─── Execução paralela via MicroManager ────────────────────────────`,
      `    // Se há múltiplas tools independentes, usa microExecuteAll`,
      `    if (parsed.tool_calls.length >= 3) {`,
      `      const workItems = parsed.tool_calls.map(tc => ({`,
      `        toolName: tc.name,`,
      `        args: tc.input,`,
      `        options: { sessionId, metadata: { iteration } },`,
      `      }))`,
      ``,
      `      const microResults = await microExecuteAll(workItems)`,
      ``,
      `      for (let i = 0; i < parsed.tool_calls.length; i++) {`,
      `        const tc = parsed.tool_calls[i]`,
      `        const mr = microResults[i] || { success: false, result: null, error: 'No result' }`,
      `        setPrivilegedContext({ session_id: sessionId, tool_call: tc.name })`,
      `        meta.recordToolUse(tc.name, mr.success, mr.duration)`,
      `        pushMessage(sessionId, buildToolResultMessage(tc.id, mr.error ? mr.error : mr.result, !mr.success))`,
      `      }`,
      `    } else {`,
      `      // Execução sequencial (1-2 tools)`,
      `      for (const tc of parsed.tool_calls) {`,
      `        checkAborted()`,
      `        if (tc.name?.startsWith('bag_') && tc.input && !tc.input.sessionId) {`,
      `          tc.input.sessionId = sessionId`,
      `        }`,
      `        setPrivilegedContext({ session_id: sessionId, tool_call: tc.name })`,
      `        const startTime = Date.now()`,
      `        let result, is_error = false`,
      `        $('agent:tool-start', { sessionId, iteration: iterations, tool: tc.name, input: tc.input })`,
      `        try {`,
      `          result = await dispatchBuiltin(tc.name, tc.input)`,
      `          if (result === null) result = await invokeTool(tc.name, tc.input)`,
      `        } catch (e) { result = e.message; is_error = true }`,
      `        meta.recordToolUse(tc.name, !is_error, Date.now() - startTime)`,
      `        pushMessage(sessionId, buildToolResultMessage(tc.id, result, is_error))`,
      `        $('agent:tool-end', { sessionId, iteration: iterations, tool: tc.name, result, is_error })`,
      `      }`,
      `    }`,
      `    // ────────────────────────────────────────────────────────────────────`,
    ]
    
    lines.splice(forLoopStartIdx, 0, ...newForLoop)
    console.log(`✅ MicroManager paralelo inserido (apaga for loop antigo, insere versão com batch >=3)`)
  } else {
    console.log(`⚠️ Não encontrou fim do for loop - pulando patch de paralelismo`)
  }
}

// ====================================================
// Salvar
// ====================================================
const result = lines.join('\n')
writeFileSync('/code/apps/thinkiac/packages/agent/core/agent.js', result, 'utf8')

const diff = lines.length - originalLines.length
console.log(`\n📝 Arquivo salvo: ${lines.length} linhas (delta: ${diff > 0 ? '+' : ''}${diff})`)
