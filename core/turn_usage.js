// turn_usage.js — acumulador de consumo de tokens/custo por turno de chat.
//
// `agent:token:usage` é emitido pelo llm.js a cada chamada de LLM (um turno
// pode fazer várias: agent loop, tools, sub-agentes). O hook em hooks/index.js
// soma aqui por sessão; routes/chat.js zera no início do turno e lê o total
// para mandar junto do evento `done` — é o que a UI mostra ao lado do modelo.
//
// O custo (cost) nem sempre vem pronto no `usage` emitido: só o claude-cli
// reporta total_cost_usd. Para os demais providers derivamos o custo dos
// tokens via turn_cost.js (tabela de preço do OpenRouter com fallback).
//
// Mora em core/ (e não em hooks/index.js) de propósito: hooks/index.js é um
// entrypoint do scanner do Lógos, que o reimporta com cache-bust a cada
// rescan/hot-swap. Rota que importa o entrypoint de hooks arrasta esse grafo
// inteiro para o load da rota — quando esse import falha, o scanner engole o
// erro (`catch { continue }`) e a rota simplesmente não é montada. Um módulo
// neutro é importado canonicamente pelos dois lados e mantém o estado único.

import { estimateCostUsd } from './turn_cost.js'

const turnUsage = new Map() // sessionId → { prompt_tokens, completion_tokens, cost, model, provider }

export function resetTurnUsage(sessionId) {
  turnUsage.delete(sessionId)
}

export function getTurnUsage(sessionId) {
  return turnUsage.get(sessionId) || null
}

export function addTurnUsage(sessionId, { usage = {}, model = null, provider = null } = {}) {
  if (!sessionId) return
  const prev = turnUsage.get(sessionId) || { prompt_tokens: 0, completion_tokens: 0, cost: 0 }
  // Custo desta chamada: usa o cost real se vier, senão deriva dos tokens.
  const cost = (typeof usage.cost === 'number' && usage.cost > 0)
    ? usage.cost
    : estimateCostUsd(model, usage)
  turnUsage.set(sessionId, {
    prompt_tokens: prev.prompt_tokens + (usage.prompt_tokens || 0),
    completion_tokens: prev.completion_tokens + (usage.completion_tokens || 0),
    cost: prev.cost + cost,
    model: model || prev.model,
    provider: provider || prev.provider,
  })
}
