// turn_cost.js — estimativa de custo em USD a partir do uso de tokens.
//
// O `agent:token:usage` emitido pelo llm.js traz tokens (prompt/completion) e,
// só em alguns providers (claude-cli via total_cost_usd), o custo real. Para
// os demais (OpenRouter, Anthropic direta, etc.) o custo precisa ser derivado
// de uma tabela de preço por modelo.
//
// Em vez de buscar o catálogo do OpenRouter a cada chamada (caro e lento), este
// módulo mantém um cache com TTL e devolve o custo de forma síncrona. Se o
// modelo não estiver na tabela, cai num fallback genérico por token — melhor
// que mostrar $0.00 para um turno que gastou tokens de verdade.
//
// Mora em core/ pelo mesmo motivo do turn_usage.js: hooks/index.js é um
// entrypoint do scanner do Lógos que é reimportado com cache-bust a cada
// rescan/hot-swap; um módulo neutro mantém o estado único entre os dois lados.

const PRICING_TTL_MS = 60 * 60 * 1000; // 1h
const FALLBACK_PROMPT_USD_PER_TOKEN = 0.0000005;   // ~$0.50/M
const FALLBACK_COMPLETION_USD_PER_TOKEN = 0.0000015; // ~$1.50/M

let pricingCache = { at: 0, byModel: {} };

// Busca o catálogo de preços do OpenRouter uma vez por TTL. Best-effort: se a
// busca falhar, mantém o cache antigo (mesmo expirado) e o fallback genérico
// cobre os modelos desconhecidos.
async function refreshPricing() {
  const now = Date.now();
  if (now - pricingCache.at < PRICING_TTL_MS) return;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models');
    if (!res.ok) return;
    const data = await res.json();
    const byModel = {};
    for (const m of data.data || []) {
      byModel[m.id] = {
        prompt: parseFloat(m.pricing?.prompt || '0'),
        completion: parseFloat(m.pricing?.completion || '0'),
        request: parseFloat(m.pricing?.request || '0'),
      };
    }
    pricingCache = { at: now, byModel };
  } catch {
    // mantém cache antigo (mesmo expirado) se a busca falhar
  }
}

// Custo em USD de uma chamada, dado o modelo e o uso. Síncrono: usa o cache de
// preços (refreshPricing é chamado pelo chamador, fora do caminho quente).
export function estimateCostUsd(model, usage = {}) {
  // Custo real reportado pelo provider tem prioridade absoluta.
  if (usage && typeof usage.cost === 'number' && usage.cost > 0) {
    return usage.cost;
  }
  const pricing = pricingCache.byModel[model];
  const promptPrice = pricing?.prompt ?? FALLBACK_PROMPT_USD_PER_TOKEN;
  const completionPrice = pricing?.completion ?? FALLBACK_COMPLETION_USD_PER_TOKEN;
  const requestPrice = pricing?.request ?? 0;
  const promptCost = (usage.prompt_tokens || 0) * promptPrice;
  const completionCost = (usage.completion_tokens || 0) * completionPrice;
  return promptCost + completionCost + requestPrice;
}

// Pré-aquece o cache de preços (chamado no boot e após cada refresh). Não
// bloqueia nada — é fire-and-forget.
export function warmPricing() {
  refreshPricing().catch(() => {});
}

// Força a atualização do cache (usado em testes e no boot).
export async function refreshPricingNow() {
  await refreshPricing();
}
