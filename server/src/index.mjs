import { loadConfig } from './config.mjs'
import { MemoryDatabase } from './db.mjs'
import { createEmbeddingClient } from './embeddings.mjs'
import { createMemoryHttpServer } from './http.mjs'
import { HybridMemoryService } from './service.mjs'
import { createLocalSemanticEmbedder } from './local-semantic.mjs'

const config = loadConfig()

if (!config.apiToken && !config.allowUnauthenticated) {
  console.error(
    '[kettu-hybrid-memory] Refusing to start without API_TOKEN. Set API_TOKEN in .env or environment (or ALLOW_UNAUTHENTICATED=true for local-only testing).',
  )
  process.exit(1)
}

const log = (level, msg) => {
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
  fn(`[${new Date().toISOString()}] [${level}] ${msg}`)
}

const db = new MemoryDatabase(config.dbPath)
const embeddings = createEmbeddingClient(config.embedding, { log })
const localEmbedder =
  config.localEmbedding.enabled && !config.embedding.enabled
    ? createLocalSemanticEmbedder(config, log)
    : null
const service = new HybridMemoryService({ db, embeddings, config, localEmbedder, log })
const server = createMemoryHttpServer({ service, config, log })

// Retention is opt-in, including upgrades and restored snapshots.
if (config.autoPurge) service.purgeExpiredTrash()
const purgeTimer = setInterval(
  () => {
    try {
      if (!config.autoPurge) return
      const purged = service.purgeExpiredTrash()
      if (purged > 0) log('info', `Purged ${purged} expired trash entries`)
    } catch (err) {
      log('warn', `Trash cleanup failed: ${err?.message || err}`)
    }
  },
  24 * 60 * 60 * 1000,
)
purgeTimer.unref()

// No external services. Each opted-in scope gets its own short atomic batch.
const maintenanceTimer = setInterval(
  () => {
    try {
      service.maintain((err) => log('warn', 'Memory maintenance failed: ' + err.message))
    } catch (err) {
      log('warn', 'Memory maintenance unavailable: ' + err.message)
    }
  },
  10 * 60 * 1000,
)
maintenanceTimer.unref()

const aiTimer = setInterval(() => {
  service.ai.tick().catch(() => log('warn', 'Intelligence queue unavailable'))
}, 750)
aiTimer.unref()

// Built-in semantic index: load the model in the background and keep vectors current.
// Requests are served by keyword search until it is ready.
service.local?.start()
const localTimer = setInterval(() => {
  service.local?.drain(256).catch((err) => log('warn', 'Local indexing failed: ' + err.message))
}, 5000)
localTimer.unref()

server.listen(config.port, config.host, () => {
  const status = service.getStatus()
  log('info', `Listening on http://${config.host}:${server.address().port} (db: ${config.dbPath})`)
  log('info', `Status: ${status.summary}`)
})

const shutdown = (sig) => {
  log('info', `Received ${sig}, shutting down...`)
  clearInterval(maintenanceTimer)
  clearInterval(purgeTimer)
  clearInterval(aiTimer)
  clearInterval(localTimer)
  service.close()
  server.close(() => {
    db.close()
    process.exit(0)
  })
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
