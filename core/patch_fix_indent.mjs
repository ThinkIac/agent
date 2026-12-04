import { readFileSync, writeFileSync } from 'fs'

let code = readFileSync('/code/apps/thinkiac/packages/agent/core/agent.js', 'utf8')
const lines = code.split('\n')

// Procurar o bloco learnTemplate e corrigir indentação
// O bloco começa com "    // ─── Metacore: aprender com o sucesso ───" (4 spaces)
// Mas está dentro de um if block que usa 6 spaces

const learnTemplateStart = lines.findIndex(l =>
  l.includes('// ─── Metacore: aprender com o sucesso')
)

if (learnTemplateStart !== -1) {
  // Encontrar o fim do bloco try/catch + comentário de fechamento
  let endIdx = learnTemplateStart
  for (let i = learnTemplateStart; i < Math.min(learnTemplateStart + 25, lines.length); i++) {
    if (lines[i].includes('// ───────────────────────────────────────────────────')) {
      endIdx = i
      break
    }
  }

  // Mover o bloco para ANTES do $('agent:success') e com indentação correta (6 spaces = 3 tabs)
  // Primeiro, extrair o bloco
  const blockLines = lines.splice(learnTemplateStart, endIdx - learnTemplateStart + 1)
  
  // Re-indentar de 4 para 6 spaces
  const reindented = blockLines.map(l => {
    if (l.startsWith('    ') && !l.startsWith('      ')) {
      return '  ' + l  // adiciona 2 spaces na frente
    }
    return l
  })

  // Agora encontrar $('agent:success') e inserir ANTES
  const successIdx = lines.findIndex(l =>
    l.includes("$('agent:success', { ") && l.trim().startsWith("$('agent:success'")
  )

  if (successIdx !== -1) {
    lines.splice(successIdx, 0, ...reindented)
    console.log(`✅ Bloco learnTemplate movido para antes do agent:success (linha ~${successIdx + 1}) com indentação corrigida`)
  } else {
    console.log('⚠️ Não encontrou agent:success, reinserindo na posição original')
    lines.splice(learnTemplateStart, 0, ...blockLines)
  }
}

writeFileSync('/code/apps/thinkiac/packages/agent/core/agent.js', lines.join('\n'), 'utf8')
console.log(`📝 Arquivo salvo: ${lines.length} linhas`)
