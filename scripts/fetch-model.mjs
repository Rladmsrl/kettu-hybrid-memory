// Downloads the pinned built-in semantic model into ./models/<name> (or LOCAL_MODEL_DIR).
// Usage: node scripts/fetch-model.mjs [model-name]
// Sends no memory data. Files are verified by size and SHA-256 before use.
import path from 'node:path'
import { existsSync } from 'node:fs'
import {
  autoLocalModel,
  DEFAULT_MIRRORS,
  LOCAL_MODELS,
  bundledModelDir,
  downloadModel,
} from '../server/src/local-semantic.mjs'

if (existsSync('.env')) process.loadEnvFile()
const name = process.argv[2] || process.env.LOCAL_EMBEDDING_MODEL || autoLocalModel()
if (!Object.hasOwn(LOCAL_MODELS, name)) {
  console.error('Unknown model. Choose one of: ' + Object.keys(LOCAL_MODELS).join(', '))
  process.exit(1)
}
const dir = process.env.LOCAL_MODEL_DIR ? path.resolve(process.env.LOCAL_MODEL_DIR) : bundledModelDir(name)
const mirrors = (process.env.LOCAL_MODEL_MIRROR || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
await downloadModel(name, dir, {
  mirrors: mirrors.length ? mirrors : DEFAULT_MIRRORS,
  log: (_level, msg) => console.log(msg),
})
console.log(`Local model ${name} ready in ${dir}`)
