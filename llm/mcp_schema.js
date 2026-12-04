// mcp_schema.js — Saneamento dos schemas de tool antes de expô-los ao Claude.
//
// POR QUE ISTO EXISTE: a API da Anthropic valida o schema de TODAS as tools na
// mesma requisição e rejeita a requisição INTEIRA (HTTP 400) se qualquer chave
// de propriedade fugir de ^[a-zA-Z0-9_.-]{1,64}$. Ou seja: uma única tool
// malformada, entre ~300, derruba todo o chat — não só ela.
//
// Foi o que aconteceu em produção: no JSDoc de filemanage_copy/create/cut, a
// sintaxe de parâmetro opcional `@param {string} [input.path]` era parseada
// literalmente e virava a chave "[input.path]". Todo turno morria com:
//   API Error: 400 tools.N.custom.input_schema.properties: Property keys should
//   match pattern '^[a-zA-Z0-9_.-]{1,64}$'
// e o erro não dizia qual tool era.
//
// A origem foi corrigida (file-manager/index.js), mas o catálogo de tools é
// dinâmico e escrito por muita gente/geradores: qualquer definição nova pode
// reintroduzir uma chave inválida. Este módulo é a rede de segurança —
// degradar UMA tool é infinitamente melhor que derrubar o chat inteiro.

/** Padrão que a API aceita para chave de propriedade de schema de tool. */
export const VALID_KEY = /^[a-zA-Z0-9_.-]{1,64}$/

/**
 * Remove propriedades com chave inválida de um schema (recursivo: entra em
 * `properties` aninhadas e em `items` de array). Não muta a entrada.
 *
 * @param {object} schema
 * @param {string} toolName        - só para compor a mensagem de diagnóstico
 * @param {string[]} dropped       - acumulador "tool.chave" das chaves removidas
 * @returns {object} schema saneado
 */
export function sanitizeSchema(schema, toolName, dropped) {
  if (!schema || typeof schema !== 'object') return schema

  let out = schema
  const props = schema.properties
  if (props && typeof props === 'object') {
    const clean = {}
    for (const [key, value] of Object.entries(props)) {
      if (!VALID_KEY.test(key)) { dropped.push(`${toolName}.${key}`); continue }
      clean[key] = sanitizeSchema(value, toolName, dropped)
    }
    out = { ...out, properties: clean }
    if (Array.isArray(out.required)) {
      // `required` não pode citar chave que acabou de sair — o schema ficaria
      // internamente inconsistente e alguns validadores rejeitam de novo.
      out.required = out.required.filter(k => k in clean)
    }
  }

  if (out.items) out = { ...out, items: sanitizeSchema(out.items, toolName, dropped) }
  return out
}

/**
 * Saneia a lista de tools do MCP. Aceita tanto `inputSchema` (camelCase, formato
 * do SDK MCP) quanto `input_schema` (snake_case), preservando qual dos dois veio.
 *
 * @param {object[]} tools
 * @param {(msg:string)=>void} [warn] - onde reportar o que foi removido
 * @returns {object[]} tools saneadas
 */
export function sanitizeTools(tools, warn = () => {}) {
  const dropped = []
  const out = (tools || []).map(t => {
    const schema = t?.inputSchema ?? t?.input_schema
    if (!schema) return t
    const cleaned = sanitizeSchema(schema, t?.name ?? '?', dropped)
    return t.inputSchema ? { ...t, inputSchema: cleaned } : { ...t, input_schema: cleaned }
  })
  if (dropped.length) {
    warn(`[mcp_schema] ${dropped.length} propriedade(s) com chave inválida removida(s): ${dropped.join(', ')}`)
  }
  return out
}
