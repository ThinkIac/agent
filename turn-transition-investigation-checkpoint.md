# Checkpoint: transição de turno inválida

Data: 2026-11-29

## Evidência observada

- A mensagem é produzida por `TurnCoordinator.transition()` em `core/execution_kernel.js` quando o destino não consta na tabela `ALLOWED`.
- Durable runs recentes da sessão conectada registram `checkpoint.phase = model-selected`, `nativeTool = true`, `inFlightTool = null` e o erro `tool-executing -> model-responded`.
- O callback de ferramentas nativas em `core/agent.js` tentava gravar `model-responded` e `parsed` imediatamente após iniciar a chamada. A execução real da ferramenta passa por `tool-executing` e termina em `checkpointed`; a resposta final do modelo é gravada depois do retorno do gateway.
- A busca não reteve a sequência correlacionada de eventos `agent:tool-start`, retorno/erro e transições para esses dois runs. O nome da ferramenta causadora não foi confirmado.

## Alteração local

- `core/agent.js`: removidas as duas transições prematuras do callback nativo. Após o resultado, o fluxo existente retorna a `model-selected`; o retorno final do gateway continua responsável por `model-responded`.
- `core/execution_kernel.test.js`: adicionada regressão do ciclo de retomada, incluindo resultado bem-sucedido e erro de ferramenta.

## Validação e pendências

- Antes da alteração, `node --test packages/agent/core/execution_kernel.test.js` passou 2/2 testes existentes.
- A chamada de `tool_chat` para reproduzir via caminho normal não retornou após cerca de 3 minutos e foi interrompida. Após isso, o shell do Runtime também deixou de responder; os testes pós-alteração ainda não foram executados.
- Pendente: executar a suíte de regressão após a alteração; reproduzir pelo Agent com uma ferramenta que conclua e outra que falhe; capturar eventos correlacionados sem conteúdo de conversa; confirmar o nome da ferramenta no caso histórico.
- Nenhum episódio ou plano do video-maker foi modificado nesta investigação.
