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

## Configuração inicial

No primeiro boot, o hook `logos.bootstrap` cria `agent.config.json` a partir da configuração padrão do pacote. Para habilitar o pool do gateway ThinkIac, defina `THINKIAC_API_KEY` ou `LLM_PROXY_TOKEN` no ambiente antes de iniciar.

## Supervisor do ReAct

O supervisor é padrão do Agent, inclusive quando `agent.supervisor` não está na configuração existente. Recebe um recorte do objetivo, mensagens do usuário e resultados observáveis (nome da ferramenta, sucesso, categoria de erro e assinatura dos argumentos). Argumentos e saídas brutas de ferramentas não são enviados. Correções do usuário entram no histórico mesmo se a supervisão estiver indisponível.

O Agent consulta após falhas repetidas, mensagens recebidas durante o turno e antes da conclusão de tarefas com ferramentas. A consulta ocorre em um ponto seguro entre decisões, aguarda no máximo 1500 ms e usa API sem ferramentas. Timeout, erro ou JSON inválido preservam a execução normal; três falhas suspendem novas consultas no processo. Sessões protegidas pelo Maltese não acionam o supervisor.

Em mensagens recebidas durante o turno, o supervisor pode devolver `reply`, uma resposta curta e visível no chat, separada da orientação interna `text`. A entrega usa o canal existente de mensagens durante o turno, preserva o stream principal e ocorre no próximo ponto seguro, sem interromper uma ferramenta em execução. Só publica no modo `guide`, com evidência da mensagem mais recente, e descarta a resposta se outra mensagem estiver na fila. O agente principal recebe o registro da resposta para evitar repetições. Falhas na entrega não descartam orientações válidas; timeout e indisponibilidade deixam a resposta a cargo do agente principal.

As orientações são sugestões identificadas como contexto não confiável, projetadas temporariamente no pedido ao modelo. Não alteram o prompt base nem a autorização das ferramentas. Expiram em até cinco iterações e são invalidadas por nova mensagem do usuário. O estado fica no campo `supervisor` do run durável, com orçamento, auditoria e candidatos a memória. A auditoria diferencia aceitação, entrega e expiração; entrega não comprova utilidade. O evento `agent:supervisor` publica o estado operacional da consulta.

Configuração em `agent.supervisor`: `enabled` (padrão `true`), `mode` (`guide` ou `observe`), `model` (override opcional do catálogo existente), `timeoutMs` (padrão 1500, máximo 5000), `maxCallsPerRun` (6), `minIterationGap` (2) e `memoryCandidates` (`true`). Um modelo exigido pela execução tem precedência. Sem override, usa a seleção existente do roteador, restrita aos pools de API. Não há um modelo rápido específico imposto pelo pacote.

`ask` orienta o Agent a usar o fluxo existente de perguntas, sem bloquear automaticamente trabalho independente. Memórias permanecem candidatas `pending_review`, vinculadas a uma mensagem do usuário. Não são gravadas na memória global nem aplicadas como preferências. A aprovação e promoção durável continuam fora desta integração.

Validação local: `node --test core/react_supervisor.test.js core/message_queue.test.js core/execution_kernel.test.js core/durable_runs.test.js core/specialist_activation.test.js`.

## Referências

- [Prompt de capacidade de runtime](prompts/capabilities/runtime.inflect)
- [Implementação das tools internas](core/builtin_tools.js)
- [Política de execução](core/execution_policy.js)
- [Contrato de decorators do Lógos](../../open-source/logos/docs/decorators.md#register_tool-name--llm--mcp-tool)
