# Agent

O pacote `agent` conduz o ciclo de execução: compõe o contexto, recebe o catálogo selecionado de tools, chama o modelo e aplica política de execução. A classificação reduz o catálogo; ela não substitui a decisão do modelo nem as verificações de permissão do Agent.

## Tools no ciclo do Agent

1. O Lógos descobre tools declaradas com `@register_tool`.
2. O pacote `classification` aplica `@reach` e seleciona candidatas por turno.
3. O Agent combina candidatas, tools obrigatórias e tools `always`.
4. Antes da execução, a política verifica se cada chamada está autorizada no catálogo do turno.

`@reach auto` é classificável, `always` permanece visível em todos os turnos e `manual` fica fora do catálogo automático. Esses valores controlam descoberta, não autorização. Para declarar uma tool, consulte [Engineer: tools](../engineer/docs/tools.md); para o roteamento, consulte [Classification](../classification/README.md).

## Execução paralela

`run_parallel` é uma tool arquitetural com `reach: always`. Ela agrupa duas ou mais chamadas independentes em `tools: [{ name, input }]`. É apropriada para leituras e consultas que não dependem entre si; não deve ser aninhada nem usada para uma sequência que precisa do resultado anterior. O resultado é individual por chamada, inclusive em caso de falha parcial.

O Agent valida as chamadas internas de `run_parallel` contra a mesma lista de tools permitidas no turno. A tool não aumenta privilégios nem ignora governança.

## Interface

O Shell fornece a interface de conversa e sessões. Os links legados `/view/agent/Home` e `/view/agent/Index` redirecionam para `/view/shell/Index` com os parâmetros e o fragmento originais. A tela `/view/agent/Mcp` segue no Agent.

## Configuração inicial

No primeiro boot, o hook `logos.bootstrap` cria `agent.config.json` a partir da configuração padrão do pacote. Para habilitar o pool do gateway ThinkIac, defina `THINKIAC_API_KEY` ou `LLM_PROXY_TOKEN` no ambiente antes de iniciar.

## Referências

- [Prompt de capacidade de runtime](prompts/capabilities/runtime.inflect)
- [Implementação das tools internas](core/builtin_tools.js)
- [Política de execução](core/execution_policy.js)
- [Contrato de decorators do Lógos](../../open-source/logos/docs/decorators.md#register_tool-name--llm--mcp-tool)
