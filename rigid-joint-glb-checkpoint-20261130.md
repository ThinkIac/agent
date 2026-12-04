# Checkpoint: GLB de juntas rígidas

## Objetivo

Preservar hierarquia e pivôs em `compileGlb`, comparar transforms com `resolveScene` no início/meio/fim e então avançar para a demonstração Canvas.

## Alterações locais nesta tentativa

- `packages/3d-maker/lib/glb.js`: começou a exportar nós locais, grupos, pivôs auxiliares e canais `rotation` destinados ao nó lógico da junta. O caminho local evita transformar a geometria em world space antes de criar nós glTF.
- `packages/3d-maker/test/animation.test.js`: regressão estrutural para a cadeia braço → antebraço → mão, pivôs deslocados e track de rotação.

## Evidência validada

- `node --check packages/3d-maker/lib/glb.js` passou.
- `node --test packages/3d-maker/test/animation.test.js packages/3d-maker/test/joint-animation.test.js`: 15/15 passaram.
- `git diff --check` nos dois arquivos passou.

## Limites registrados na etapa inicial

Ainda não foi feita comparação numérica dos transforms mundiais recarregando o GLB nos tempos 0, meio e fim; geometria/normais também não foram comparadas por loader glTF. Portanto a equivalência não está aprovada e não se deve publicar personagens ou criar composição ainda.

Na etapa inicial, o renderer isolado de `creative-canvas/lib/model3d-render.js` avaliava `evaluateDocument` e `renderViews` sobre o documento CreativeSpec; a cena compartilhada segue outro caminho: `creative-canvas/lib/model3d-scene-render.js` carrega GLB com GLTFLoader e avalia canais com AnimationMixer. O último agora usa LoopOnce + clampWhenFinished para preservar o keyframe final.

## Estado do projeto

Na tentativa inicial, nenhum asset foi publicado e nenhum projeto Apollo foi alterado. A comparação numérica e a reconciliação do projeto vieram depois, conforme a atualização abaixo.

## Atualização, 2026-11-30: equivalência GLB validada

- `packages/3d-maker/lib/glb.js`: a árvore exportada agora tem um nó de pivô por junta e um nó lógico pós-pivô com posição/rotação locais; descendentes entram sob esse nó lógico. A track rotation mira o pivô, e o canal substitui sua rotação local no instante amostrado. Nós com morph targets continuam usando canais weights.
- Teste integrado em `packages/3d-maker/test/animation.test.js`: GLTFLoader + AnimationMixer, cadeia arm → forearm → hand, âncoras deslocadas, pose de referência, personagem transladado/rotacionado, geometria e normais nos tempos 0, 0.5 e 1 s.
- Tolerâncias: posição e vértices < 1e-5 m; orientação e normais < 0.02°.
- Erros máximos após recarga por GLTFLoader: posição 1.10e-9 m; orientação 1.91e-6°; vértices 1.30e-9 m; normais 2.26e-6°.
- Uma comparação inicial encontrou wrap no fim exato (LoopRepeat, até 20° e 7.86 mm). Corrigido em `packages/creative-canvas/lib/model3d-scene-render.js` para LoopOnce + clampWhenFinished; comparação após a correção passou no início, meio e fim.
- Regressão morph GLB e testes de junta/limites/interpolação passaram: 16/16.
- Fixture reproduzível: `node packages/3d-maker/scripts/export-rigid-joint-glb-fixture.mjs`; GLB `uploads/3d-maker/rigid-joint-glb-equivalence.glb`, 5.088 bytes, SHA-256 `6565a751371caf702597b0e3deb83a44be35d4a6264e4e390364ae2bb8c19e10`.
- Canvas Apollo `664e1ee4-6834-482b-a359-540beb667abe`: a divergência estava nos campos assetSha256/bytes (e glbAssetId) dos dois assets, não em sourceId/revision. Os blobs antigos tinham hashes válidos; o exportador atual recompôs bytes diferentes. As referências foram atualizadas para blobs recém-exportados e verificados; revisão Canvas 6.
- Relatório validado: `uploads/creative-canvas/scene-analysis/8decef24-5348-4d0b-bb30-3cb8207fb684.md`. PNG 1.2 s: `uploads/creative-canvas/exportados/1796062729547-apollo-demonstra-o-diretor-de-v-deos.png`. MP4 validado H.264 720x720, 30 fps, 2.4 s: `uploads/creative-canvas/exportados/1796063531381-apollo-demonstra-o-diretor-de-v-deos.mp4`.
- Comparação visual 1.2 s com relatório anterior do mesmo projeto: astronauta mais próximo do centro e Eagle inteiramente visível. A análise confirma frustum, não oclusão nem contato entre malhas.
- Ainda não houve publicação do fixture nem persistência de cena de personagem no Canvas. A demo end-to-end no Canvas permanece fora da etapa de equivalência concluída.
- `bag_update_checkpoint` conflitou duas vezes (expected 1564 → current 1577; expected 1578 → current 1579). Estado desta execução foi registrado neste checkpoint e em `packages/agent/runtime-window-checkpoint-20261129.md`.
