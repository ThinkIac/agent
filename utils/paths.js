// utils/paths.js
import { dirname, resolve, join } from 'path'
import { fileURLToPath } from 'url'

const __dirname    = dirname(fileURLToPath(import.meta.url))
export const AGENT_DIR   = resolve(__dirname, '..')
export const PROJECT_DIR  = resolve(__dirname, '..', '..', '..')
export const PACKAGES_DIR = join(PROJECT_DIR, 'packages')