import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_DIR = join(PKG_DIR, '..', '..')
const SNAP_DIR = join(PKG_DIR, 'snapshots', 'core')

// export async function saveConfigRoute(req) {
//   /**
//    * @register_router config/save
//    * @method POST
//    */
//   try {
//     const updates = req.body ?? {}
//     const file = join(PKG_DIR, 'agent.config.json')
//     if (!existsSync(file)) return { status: 404, data: { error: 'agent.config.json not found' } }
//     const current = JSON.parse(readFileSync(file, 'utf8'))
//     const ALLOWED = new Set(['channels', 'scheduler', 'agent', 'llm'])
//     for (const [k, v] of Object.entries(updates)) {
//       if (!ALLOWED.has(k)) continue
//       if (!current[k]) current[k] = {}
//       if (typeof v === 'object' && !Array.isArray(v)) Object.assign(current[k], v)
//     }
//     writeFileSync(file, JSON.stringify(current, null, 2), 'utf8')
//     clearConfigCache()
//     return { data: { success: true } }
//   } catch (e) { return { status: 500, data: { error: e.message } } }
// }