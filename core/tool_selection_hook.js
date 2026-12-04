// Relevance hooks may choose permitted tools, but never supply executable schemas.
// `tools` is the current relevance selection. `availableTools` is the larger
// physically/permissively allowed catalog, so a reactive hook can recover a
// capability omitted by the first classification pass.
export async function applyToolSelectionHook(dispatch, { tools, availableTools, requiredTools = [], always = () => false, ...context }) {
  const candidates = Array.isArray(availableTools) ? availableTools : tools;
  const protectedNames = new Set(candidates.filter(t => always(t) || requiredTools.includes(t.name)).map(t => t.name));
  try {
    const result = await dispatch('agent:tools:select', {
      ...context, tools: structuredClone(tools), availableTools: structuredClone(availableTools),
      requiredTools: [...protectedNames],
    });
    if (!Array.isArray(result?.selectedToolNames)) return tools;
    // Um hook de capacidade pode reduzir o catálogo antes de a classificação
    // escolher nomes. Isso não permite acrescentar schema nenhum e também não
    // deixa tools obrigatórias furarem uma indisponibilidade física.
    const eligible = Array.isArray(result.eligibleToolNames)
      ? new Set(result.eligibleToolNames)
      : null;
    const names = new Set([...result.selectedToolNames, ...protectedNames]);
    // Never use hook-provided schemas or names outside `candidates`: the hook
    // can expand relevance only inside the catalog already allowed by mode,
    // specialist and session permissions.
    return candidates.filter(t => names.has(t.name) && (!eligible || eligible.has(t.name)));
  } catch {
    return tools;
  }
}
