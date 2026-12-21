import { modelConfig } from './models.mjs'
import { DEFAULT_MIRRORS, LOCAL_MODELS, autoLocalModel, validateMirrors } from './local-semantic.mjs'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Loads key=value pairs from a local .env file without overriding existing process.env values.
 */
export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return
  const raw = fs.readFileSync(envPath, 'utf8')
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

function parseIntEnv(name, fallback, min, max) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function validateServerUrl(value) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
  ) {
    throw new Error('Use HTTPS or loopback HTTP without credentials, query or fragment')
  }
}

export function loadConfig(overrides = {}) {
  if (!process.env.NODE_TEST_CONTEXT && !overrides.skipEnv) loadDotEnv()
  const host = overrides.host ?? process.env.HOST ?? '127.0.0.1'
  const port = overrides.port ?? parseIntEnv('PORT', 8787, 0, 65535)
  const apiToken = overrides.apiToken ?? (process.env.API_TOKEN ?? '').trim()
  const allowUnauthenticated =
    overrides.allowUnauthenticated ?? process.env.ALLOW_UNAUTHENTICATED === 'true'
  const allowProxyHttp = overrides.allowProxyHttp ?? process.env.ALLOW_PROXY_HTTP === 'true'
  const dbPath =
    overrides.dbPath ?? process.env.DB_PATH ?? path.resolve(process.cwd(), 'data/memory.db')
  const publicBaseUrl = (overrides.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '')

  const embeddingBaseUrl = (overrides.embeddingBaseUrl ?? process.env.EMBEDDING_BASE_URL ?? '')
    .trim()
    .replace(/\/+$/, '')
  const embeddingApiKey = (overrides.embeddingApiKey ?? process.env.EMBEDDING_API_KEY ?? '').trim()
  const embeddingModel = (overrides.embeddingModel ?? process.env.EMBEDDING_MODEL ?? '').trim()
  const embeddingTimeoutMs =
    overrides.embeddingTimeoutMs ?? parseIntEnv('EMBEDDING_TIMEOUT_MS', 2500, 300, 30000)

  const trashRetentionDays =
    overrides.trashRetentionDays ?? parseIntEnv('TRASH_RETENTION_DAYS', 90, 1, 3650)
  const maxRevisionsPerEntry =
    overrides.maxRevisionsPerEntry ?? parseIntEnv('MAX_REVISIONS_PER_ENTRY', 30, 1, 500)

  if (apiToken === 'change-me-to-a-long-random-secret')
    throw new Error('Replace the example API_TOKEN')
  if (!LOOPBACK.has(host)) {
    if (!apiToken || allowUnauthenticated)
      throw new Error('Non-loopback listeners require authentication')
    if (!allowProxyHttp)
      throw new Error('Bind to loopback or set ALLOW_PROXY_HTTP=true behind a secure proxy')
  }
  const mode = overrides.embeddingMode ?? process.env.EMBEDDING_MODE ?? 'off'
  if (!['off', 'local', 'remote'].includes(mode)) throw new Error('Invalid EMBEDDING_MODE')
  if (mode !== 'off') {
    validateServerUrl(embeddingBaseUrl)
    const endpoint = new URL(embeddingBaseUrl)
    if (!embeddingModel) throw new Error('Set EMBEDDING_MODEL')
    if (
      mode === 'local' &&
      (!['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
        endpoint.pathname !== '/v1' ||
        process.env.NODE_USE_ENV_PROXY === '1' ||
        process.execArgv.includes('--use-env-proxy') ||
        process.env.NODE_OPTIONS?.includes('--use-env-proxy'))
    )
      throw new Error('Local embeddings require a loopback IP and /v1 path without proxy')
    if (
      mode === 'remote' &&
      (endpoint.protocol !== 'https:' ||
        !embeddingApiKey ||
        !(overrides.embeddingBaseUrl ?? process.env.EMBEDDING_BASE_URL))
    )
      throw new Error('Remote embeddings require an explicit HTTPS endpoint and API key')
  }
  // Built-in semantic search for basic mode: on by default, in-process, nothing is sent out.
  const localMode =
    overrides.localEmbedding ??
    process.env.LOCAL_EMBEDDING ??
    (process.env.NODE_TEST_CONTEXT ? 'off' : 'auto')
  if (!['auto', 'off'].includes(localMode)) throw new Error('Invalid LOCAL_EMBEDDING (auto or off)')
  const localModel =
    overrides.localEmbeddingModel ?? (process.env.LOCAL_EMBEDDING_MODEL || autoLocalModel())
  if (!Object.hasOwn(LOCAL_MODELS, localModel))
    throw new Error('LOCAL_EMBEDDING_MODEL must be one of ' + Object.keys(LOCAL_MODELS).join(', '))
  const mirrors = (process.env.LOCAL_MODEL_MIRROR ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  if (mirrors.length) validateMirrors(mirrors)
  return {
    host,
    port,
    apiToken,
    ai: overrides.ai ?? modelConfig(),
    allowUnauthenticated,
    allowProxyHttp,
    dbPath,
    publicBaseUrl,
    embedding: {
      enabled: mode !== 'off',
      mode,
      baseUrl: embeddingBaseUrl,
      apiKey: embeddingApiKey,
      model: embeddingModel,
      timeoutMs: embeddingTimeoutMs,
    },
    localEmbedding: {
      enabled: localMode === 'auto',
      model: localModel,
      dir: (overrides.localModelDir ?? process.env.LOCAL_MODEL_DIR ?? '').trim() || null,
      download: String(overrides.localModelDownload ?? process.env.LOCAL_MODEL_DOWNLOAD) !== 'false',
      mirrors: mirrors.length ? mirrors : DEFAULT_MIRRORS,
      threads: overrides.localEmbeddingThreads ?? parseIntEnv('LOCAL_EMBEDDING_THREADS', 1, 1, 8),
    },
    autoPurge: process.env.AUTO_PURGE_TRASH === 'true',
    trashRetentionDays,
    maxRevisionsPerEntry,
  }
}
