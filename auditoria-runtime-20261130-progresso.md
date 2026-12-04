# Auditoria ThinkIac — progresso de 30/11/2026

**Incompleta.** O JSON adjacente registra o resultado bruto de descoberta, não constitui ainda o catálogo contratual completo. Não confundir consultas de descoberta com testes de cada ferramenta.

## Descoberta e identidade

Foram consultados os 124 diretórios de pacotes por nome com limite 50; todas as respostas informaram truncated=false. Retornaram 496 declarações, igual ao total da descoberta global anterior. Deduplicando por par (package, name), são 493 identidades. Repetições: agent.call_llm, desktop-control.desktop_shell_handoff e tool-suggestion.tool-suggestion-status, duas declarações cada. O arquivo JSON conserva todas as declarações e lista as ferramentas nativas desta sessão. A igualdade de totais não comprova, por si só, que a descoberta capturou todos os itens possíveis fora dos diretórios examinados.

Contagens de declarações dos quatro focos: creative-canvas 13; canvas-generator 7; 3d-maker 16; agent 9 (8 identidades). Listas e descrições constam no JSON. O catálogo de descoberta fornece nome, pacote, descrição e reach; não fornece contratos completos, autorização efetiva ou confirmação de geração carregada. O bridge run_runtime_tool foi efetivamente usado para algumas ferramentas; estar na descoberta não equivale a exposição direta nem a permissão de um especialista.

A implementação de agent.call_llm existe em agent/llm/llm.js e agent/llm/llm2.js. A primeira declara prompt, system, model e requirements; a segunda também declara modalities, imageConfig, audioConfig, plugins e outputDir. O código de agent/index.js:toolsList elimina duplicatas por nome, preservando o primeiro item da descoberta. Ainda não foi identificado qual implementação o dispatcher ativo invoca; não se deve presumir suporte multimodal com base na segunda declaração.

A allowlist de especialistas é por nome; null significa sem restrição e lista vazia significa nenhuma ferramenta (specialists/lib/executor.js e schema.prisma). A identidade e allowlist do especialista efetivamente em execução não foram comprovadas. O processo ativo, geração carregada, e reconciliação completa do checkout com o registro permanecem pendentes.

## Contratos de cena e publicação

A consulta real creative_canvas_contract descreve model3d com snapshot do documento versionado 3DP e diz que não é importador GLB. O código atual também suporta publicação e seleção de clipe GLB em model3d; o contrato consultado omite isso. O código creative-canvas/lib/protocol.js aceita model3d-scene/v1 com até oito assets e CreativeSpec 2.1, câmera, trajetória e clipe. O guia ativo consultado não documenta esse tipo. O contrato ativo do diretor também só menciona model3d com snapshot. Assim ambos os guias estão incompletos em relação ao código lido; a equivalência com a geração ativa de cada implementação ainda não foi demonstrada.

creative-canvas/lib/model3d-scene-render.js lê o GLB fixado por glbAssetId e verifica hash e tamanho em model-glb.js. Já model3d-scene-analysis.js chama resolveGlbPublication, que reexporta a revisão corrente em 3d-maker/lib/composition.js e a compara com o hash fixado antes de ler o blob. Portanto uma mudança no exportador ou na revisão pode impedir a análise de um asset ainda íntegro e renderizável. O manifesto em 3d-maker/lib/publication.js registra protocolo, revisão e hashes, mas não versão do exportador. O checkpoint rigid-joint-glb registra que Eagle e astronauta tiveram blobs antigos íntegros mas hashes diferentes dos novos; referências Canvas foram migradas antes desta auditoria. Isto é histórico, não uma reexecução da divergência nesta etapa.

Proposta prioritária: conservar bytes e manifesto imutáveis, resolver ambos por identidade de publicação fixada e validar hash/tamanho compartilhando o mesmo resolvedor entre análise e exportação; guardar versão ou build do exportador em novas publicações. Nunca substituir bytes existentes; criar nova publicação e migração explícita com origem/destino, testes de compatibilidade e atualização controlada das referências. Publicações legadas precisam de proveniência desconhecida explicitamente marcada, sem inventar versão.

Rig: o teste local abaixo confirma equivalência de hierarquia, pivôs e transformações de uma fixture após GLTFLoader. Não prova publicação nem fluxo de dois personagens e dois alvos. A cena atual normalizada possui uma trajetória e um clipe por camada (protocol.js); faltam contratos/ferramentas de publicação imutável, associação e instanciação de ação entre personagens, definição de alvos e verificação de contato, além de demonstração completa real. Não presumir retargeting automático entre rigs diferentes.

## Testes desta etapa

- Runtime creative_canvas_contract, creative_director_contract e creative_canvas_list: passaram; leitura.
- Runtime creative_canvas_create: passou; criou projeto descartável 28948d2e-637a-4faf-98ed-9411d97a85f0, revisão 1.
- Runtime creative_canvas_edit: passou, revisão 2; creative_canvas_get retornou texto editado. Reabrir interface não foi testado.
- Runtime creative_canvas_edit com revisão 1: rejeitado com “Leia a revisão atual antes de editar”, MCP_CLIENT_ERROR status 500; rejeição esperada, mapeamento HTTP inadequado para conflito.
- Runtime creative_canvas_edit com camada missing: rejeitado com “Camada não encontrada: missing”, MCP_CLIENT_ERROR status 500.
- Runtime creative_canvas_export em 2 s para projeto de 1 s: rejeitado, MCP_CLIENT_ERROR status 500. Em 0,5 s passou e salvou uploads/creative-canvas/exportados/1796065037262-auditoria-20261130-descart-vel.png; sem inspeção visual.
- Runtime creative_canvas_get e creative_director_get com ID inexistente: rejeitados como não encontrados, MCP_CLIENT_ERROR status 500.
- Runtime three_d_inspect_project sem argumento: “Projeto não encontrado”, MCP_CLIENT_ERROR status 500; não comprova validação adequada de parâmetro obrigatório.
- Teste local: node --test packages/3d-maker/test/composition.test.js packages/3d-maker/test/animation.test.js packages/creative-canvas/test/model-publication.test.js packages/creative-canvas/test/model3d.test.js packages/creative-canvas/test/model3d-scene-analysis.test.js. Resultado 28/28, incluindo rejeição de hash, identidade e revisão divergentes, amostragem temporal e equivalência de pivôs. Erro máximo GLTFLoader de posição 1,093e-9 m; orientação 1,910e-6 graus. São testes do checkout, não aceite da geração ativa nem teste de interface.
- As demais tools não foram executadas nesta etapa; geração por modelo, reinícios, instalações e consumo pago não foram executados.

## Próximos passos obrigatórios

Identificar processo e geração ativos e allowlist real; reconciliar todas as declarações do checkout e expostas à sessão; extrair schemas e implementações por ferramenta; inspecionar e testar ferramentas restantes com fixtures próprias; exercitar jobs, cancelamento e recuperação; verificar exportação e análise com publicação histórica divergente sem migrar assets existentes; demonstrar rig de dois personagens e dois alvos; completar matriz por ferramenta, exemplos, estruturas de resposta e relatório final. O projeto descartável e PNG foram mantidos porque exclusão não foi solicitada.

