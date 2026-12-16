import { loadConfig } from '../server/src/config.mjs'
import { MemoryDatabase } from '../server/src/db.mjs'
import { createEmbeddingClient } from '../server/src/embeddings.mjs'

const config = loadConfig()
if (!config.embedding.enabled) throw new Error('Configure EMBEDDING_MODE and provider before rebuilding vectors')
const db = new MemoryDatabase(config.dbPath)
try {
  const result = await db.rebuildVectors(createEmbeddingClient(config.embedding))
  console.log(result)
  if (result.skipped) process.exitCode = 1
} finally {
  db.close()
}
