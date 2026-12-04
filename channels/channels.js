// agent/channels/channels.js
// Canais externos (telegram/ntfy/webhook/whatsapp) foram REMOVIDOS — Agent é o
// pacote principal enxuto, sem integrações de canal embutidas. O que sobra é o
// `notify` do agente: apenas registra no log. Reintroduzir um canal externo é
// responsabilidade de um pacote extra opcional (via a tool notify / evento).
//
// Mantido como shim para não quebrar os call sites de sendProactive() espalhados
// pelo core (builtin_tools, agent, metacognition, engineer).

export async function sendProactive(message, _channelOverride = null) {
  console.log(`[Agent notify] ${message}`)
  return [{ channel: 'log', ok: true }]
}
