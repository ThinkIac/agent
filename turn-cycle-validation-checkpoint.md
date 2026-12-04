# Checkpoint: validação do ciclo de ferramentas do Agent

Data: 2026-11-29

## Evidências confirmadas

- `core/agent.js` e `core/execution_kernel.js` estão presentes no workspace, mas `git status` os lista como não rastreados. `git diff` não mostrou alterações nesses arquivos. Portanto, não há diff rastreável para atribuir a esta tentativa nem prova de que a instância ativa carregou esta versão.
- A suíte `node --test apps/thinkiac/packages/agent/core/execution_kernel.test.js` falhou inicialmente em 1 de 3 testes: o teste de ferramenta nativa tentou a transição inválida `model-selected -> governed`.
- O teste foi corrigido para percorrer `model-selected -> model-responded -> parsed -> governed -> tool-executing -> checkpointed -> model-selected -> model-responded -> parsed`.
- Após a correção, os 3 testes passaram (3/3; 0 falhas).
- Uma chamada de controle a `agent.tool_chat`, na sessão `turn-validation-20261129-success`, respondeu `tool-chat-ok` com `outcome.ok=true`.
- A chamada de prova da Ada foi iniciada em `ada-videomaker-proof-20261129`, mas não retornou em mais de 90 segundos. Depois disso, consultas independentes a `run_shell`, `videoMakerCatalog` e `bag_update_checkpoint` também ficaram pendentes por mais de 30 segundos. As esperas foram interrompidas. A geração não foi repetida para evitar duplicar uma execução de resultado incerto.
- A descoberta anterior retornou as ferramentas `videoMakerCatalog`, `videoMakerValidatePlan` e `videoMakerRenderPlan` em `aurora-episode`; nenhuma chegou a ser executada com sucesso nesta tentativa.

## Causa e estado

- Causa da falha inicial do teste: sequência de estados inválida no próprio teste, corrigida localmente.
- A chamada simples `tool_chat` funciona. O ciclo de ferramenta nativa até uma resposta final ainda não foi reproduzido pelo caminho normal do Agent, e a versão carregada pela instância não foi confirmada.
- O bloqueio da chamada longa e das consultas subsequentes é observado no acesso ao Runtime. Não há evidência suficiente para atribuí-lo ao video-maker.

## Arquivo alterado nesta tentativa

- `core/execution_kernel.test.js`: corrigida a sequência do teste de retomada após ferramenta.

## Pendente

- Confirmar, com a instância ativa, o código carregado e executar uma ferramenta controlada com sucesso e outra com erro, registrando transições até a resposta final.
- Inspecionar a configuração/model registry da Ada e identificar fachadas/modelos resolvíveis e suporte a ferramentas.
- Investigar separadamente o HTTP 401 de `chat/stream` e registrar se `tool_chat` pode seguir com a identidade disponível.
- Consultar o catálogo e executar a primeira apresentação e sua variante na mesma sessão; guardar planos e artefatos sem substituir episódios anteriores, comparar abertura, uso de cache, chamadas e tempos.
- Registrar qualquer nova falha antes de alterar mais código.
