// gemini_cli.js — Descritor do Gemini CLI (binário `gemini`, do Google).
//
// Diferente do antigravity_cli.js, aqui NÃO há suposição: as flags abaixo foram
// conferidas contra `gemini --help` da versão instalada nesta máquina.
//
//   - modo headless: `-p <prompt>`; o texto do stdin é PREPENDADO ao valor de -p,
//     então passamos -p '' e mandamos o prompt inteiro por stdin (mesma regra de
//     segurança do cli_exec.js: prompt nunca vai em argv, pra não vazar em `ps`);
//   - modelo: `-m`; aprovação: `--approval-mode default|auto_edit|yolo|plan`;
//   - saída: `-o text|json|stream-json` (deixamos em text — o parser de stream
//     do Agent hoje entende os formatos do claude/codex, não o do Gemini);
//   - retomar sessão: `--resume latest|<índice>`, listagem com `--list-sessions`.
//
// O Gemini CLI não tem env var de "home" própria: o estado fica em <HOME>/.gemini.
// Como o package `terminal` já troca HOME por perfil, cada perfil ganha uma conta
// isolada — o isolamento é feito por HOME, e não por env específica do binário.

export const GEMINI = {
  pool:     'gemini-cli',
  provider: 'gemini-cli',

  bin: process.env.AGENT_GEMINI_BIN || 'gemini',

  /** Pasta de estado dentro de um $HOME. */
  homeDirName: '.gemini',

  /**
   * Credencial do login OAuth (`/auth` dentro do CLI). Só a existência é
   * checada — o arquivo nunca é lido, copiado ou devolvido pela API.
   */
  credentialFile: 'oauth_creds.json',

  /** Modelo default do slot — null deixa o próprio CLI decidir. */
  defaultModel: process.env.AGENT_GEMINI_MODEL || null,

  /** Comando de login: o CLI autentica interativamente, no `/auth`. */
  loginCommand: (home) => `HOME=${home} ${process.env.AGENT_GEMINI_BIN || 'gemini'}  # e rode /auth`,

  /** Retomar a sessão mais recente do diretório atual. */
  resumeArgs: (which = 'latest') => ['--resume', String(which)],
}
