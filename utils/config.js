import { createConfigStore } from './config_store.js'
import { join, dirname }            from 'path'
import { fileURLToPath }            from 'url'
import { existsSync, readFileSync } from 'node:fs'
import { graceBot } from '../../shell/grace.js'

// Keep the provider catalog self-contained.  PyBot was previously an optional
// sibling package, but installations that select Agent without PyBot must still
// be able to start and use their configured remote providers.
const originalModel = Object.freeze({
  id: 'pybot-original',
  name: 'PyBot Original',
  description: 'Motor Python da Hugging Face com os módulos do checkout original.',
})
const bothBot = Object.freeze({
  id: 'both',
  name: 'Both',
  description: 'Combina respostas dos bots e encaminha perguntas em aberto ao modelo padrão.',
})
const isOriginalModel = id => id === originalModel.id

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const store = createConfigStore(join(PKG_DIR, 'agent.config.json'))
const PYBOT_DEFINITIONS = join(PKG_DIR, '..', 'pybot', 'data', 'definitions.json')

function withPyBotProvider(config) {
  try {
    const catalog = existsSync(PYBOT_DEFINITIONS) ? JSON.parse(readFileSync(PYBOT_DEFINITIONS, 'utf8')) : null
    const saved = Array.isArray(catalog?.definitions) ? catalog.definitions : []
    const definitions = [originalModel, graceBot, bothBot, ...saved.filter(definition => !isOriginalModel(definition.id) && ![graceBot.id, bothBot.id].includes(definition.id))]
    const pools = config?.llm?.pools ?? []
    const models = definitions.map(definition => ({
      id: definition.id,
      name: definition.name,
      purpose: { name: 'specialist', description: definition.description || 'Comportamento determinístico criado no PyBot Studio.' },
      capabilities: {
        // A capacidade pertence ao Provider: qualquer definição pode receber o
        // catálogo permitido e produzir tool_calls quando suas regras evoluírem.
        // Vinculá-la às regras atuais fazia bots conversacionais (como Elisa)
        // serem rejeitados pelo contrato do Shell, que sempre exige Tools.
        tools: { supported: true, native: true, parallel: false, strictSchema: false },
        reasoning: { supported: false },
        structuredOutput: false,
        streaming: true,
        modalities: { text: { input: true, output: true } },
      },
    }))
    const dynamic = {
      // Provider OpenAI-compatible local. A definição explícita em llm_keys.js
      // monta /chat/completions e não envia credencial ao endpoint loopback.
      id: 'pybot', name: 'PyBot', provider: 'pybot', enabled: true,
      model: models[0].id, models,
      base_url: `http://127.0.0.1:${process.env.PORT || process.env.LOGOS_PORT || 5040}/pybot/openai/v1`,
      // A rota é pública somente no sentido do gate de sessão do Runtime e o
      // destino é fixo em loopback. Não envie um Bearer fictício: o middleware
      // rejeita credenciais desconhecidas antes de alcançar o pacote.
      remote_api: false, keyless: true, weight: 0,
      maxConcurrency: 20,
      description: 'Comportamentos determinísticos publicados pelo PyBot Studio.',
    }
    return { ...config, llm: { ...config.llm, pools: [...pools.filter(pool => pool?.id !== 'pybot'), dynamic] } }
  } catch {
    // Uma edição parcial do arquivo não pode derrubar os demais providers.
    return config
  }
}
export { normalizeConfig } from './config_store.js'
export function clearConfigCache() { store.clear() }
export function saveConfig(config) { return store.save(config) }
export function getConfig() {
  /**
   * @register_hook getConfig
   */
  return withPyBotProvider(store.get())
}

/**
 * Retorna o pool ativo para resolver defaults de model/embed_model/api_key
 * (usado como último fallback quando um slot não tem model/embed_model
 * próprio). Exclui pools locais sem endpoint HTTP: ollama (endpoint HTTP
 * direto, sem api_key aplicável) e qualquer provider "modo cli" (claude-cli,
 * ollama-cli — identificado por carregar `cli:` no pool, não por nome fixo,
 * para não precisar listar cada provider cli aqui).
 */
function getRemotePool() {
  const cfg = getConfig()
  const pools = cfg.llm?.pools ?? []
  return pools.find(p => p.enabled && p.provider !== 'ollama' && !p.cli) ?? null
}

export function getApiKey() {
  const cfg = getConfig()
  const pool = getRemotePool()
  if (pool?.api_keys?.length) return pool.api_keys[0]
  if (pool?.api_key) return pool.api_key
  return cfg.openrouter?.api_key ?? ''
}

export function getDefaultModel() {
  const cfg = getConfig()
  const pool = getRemotePool()
  if (pool?.model) return pool.model
  return cfg.llm?.model ?? cfg.openrouter?.default_model ?? 'openai/gpt-4o-mini'
}

export function getEmbedModel() {
  const cfg = getConfig()
  const pool = getRemotePool()
  if (pool?.embed_model) return pool.embed_model
  return cfg.llm?.embed_model ?? cfg.openrouter?.embedding_model ?? 'openai/text-embedding-3-small'
}

export const getMaxIterations   = () => getConfig().agent?.max_iterations ?? 15
export const getSchedulerConfig = () => getConfig().scheduler ?? {}
