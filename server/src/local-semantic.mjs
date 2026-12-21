/**
 * Built-in semantic index for basic mode. A small Chinese embedding model runs inside the
 * service process (ONNX Runtime, CPU). No memory text, query or vector leaves the server.
 * Only the public model files may be fetched once when they are not already on disk.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildEmbeddingText, cosineSimilarity, decodeVector, encodeVector } from './embeddings.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
// Bump when tokenization, chunking or pooling changes so stored vectors are rebuilt.
const PIPELINE = 'c1'

// Thresholds were calibrated on a small synthetic zh/en memory set (see docs/local-semantic.md).
export const LOCAL_MODELS = {
  'bge-base-zh-v1.5': {
    repo: 'Xenova/bge-base-zh-v1.5',
    revision: '71e50dc531959f9e04ebf190ea25b00261a0a186',
    license: 'MIT',
    pooling: 'cls',
    dimensions: 768,
    minSimilarity: 0.4,
    relatedSimilarity: 0.75,
    mergeSimilarity: 0.85,
    files: {
      'model_quantized.onnx': ['onnx/model_quantized.onnx', 102868746, 'b665f3bba56c3119bc76ba131ebcc544d720a7408cb11581bdf354aaa0198d43'],
      'tokenizer.json': ['tokenizer.json', 439124, '7dfbf1966ebf99d471c3796e9b457329d2b2182b817e144f1e904b957745c839'],
      'tokenizer_config.json': ['tokenizer_config.json', 366, '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3'],
    },
  },
  'bge-small-zh-v1.5': {
    repo: 'Xenova/bge-small-zh-v1.5',
    revision: '75c43b069aac4d136ba6bc1122f995fedcfd2781',
    license: 'MIT',
    pooling: 'cls',
    dimensions: 512,
    minSimilarity: 0.45,
    relatedSimilarity: 0.8,
    mergeSimilarity: 0.9,
    files: {
      'model_quantized.onnx': ['onnx/model_quantized.onnx', 24010842, '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc'],
      'tokenizer.json': ['tokenizer.json', 439125, '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26'],
      'tokenizer_config.json': ['tokenizer_config.json', 367, 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a'],
    },
  },
  'jina-v2-base-zh': {
    repo: 'jinaai/jina-embeddings-v2-base-zh',
    revision: 'c1ff9086a89a1123d7b5eff58055a665db4fb4b9',
    license: 'Apache-2.0',
    pooling: 'mean',
    dimensions: 768,
    minSimilarity: 0.25,
    relatedSimilarity: 0.65,
    mergeSimilarity: 0.75,
    files: {
      'model_quantized.onnx': ['onnx/model_quantized.onnx', 161565239, '0a221ee9e6a6647ccc59cee7bdd26a7b8cf0c0cd3481a65f358d9585a23f02f4'],
      'tokenizer.json': ['tokenizer.json', 2030772, '0046da43cc8c424b317f56b092b0512aaaa65c4f925d2f16af9d9eeb4d0ef902'],
      'tokenizer_config.json': ['tokenizer_config.json', 1215, 'd291c6652d96d56ffdbcf1ea19d9bae5ed79003f7648c627e725a619227ce8fa'],
    },
  },
}
export const DEFAULT_LOCAL_MODEL = 'jina-v2-base-zh'
// Small hosts get the compact model so basic mode never starves the server. The default model
// keeps the whole service near 450 MB (measured in a 1 GiB container), so 1 GiB is enough.
export const LOW_MEMORY_LOCAL_MODEL = 'bge-small-zh-v1.5'
export const LOW_MEMORY_BYTES = 1024 ** 3
export function autoLocalModel(memory = process.constrainedMemory?.() || os.totalmem()) {
  return memory > 0 && memory < LOW_MEMORY_BYTES ? LOW_MEMORY_LOCAL_MODEL : DEFAULT_LOCAL_MODEL
}
export const DEFAULT_MIRRORS = ['https://huggingface.co', 'https://hf-mirror.com']

export function validateMirrors(mirrors) {
  if (!mirrors.length) throw new Error('No local model mirror configured')
  for (const mirror of mirrors) {
    const url = new URL(mirror)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('LOCAL_MODEL_MIRROR must be HTTPS without credentials or query')
  }
}

const MAX_TOKENS = 512
const MAX_CHUNKS = 4
const MAX_CHARS = 6000
const MAX_PENDING_QUERIES = 4

export function bundledModelDir(name = DEFAULT_LOCAL_MODEL) {
  return path.join(ROOT, 'models', name)
}

async function hasFiles(dir, spec) {
  try {
    for (const [file, [, size, sha]] of Object.entries(spec.files)) {
      const target = path.join(dir, file)
      if (fs.statSync(target).size !== size || (await sha256File(target)) !== sha) return false
    }
    return true
  } catch {
    return false
  }
}

async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

class FatalDownload extends Error {}

// Streams one file with an idle watchdog. A stalled connection is resumed with a Range
// request, so a slow CDN edge cannot leave the download hanging.
async function fetchFile(url, tmp, size, sha, fetchImpl, log, file, idleMs) {
  const hash = createHash('sha256')
  const out = await fs.promises.open(tmp, 'wx', 0o644)
  let bytes = 0
  let reported = 0
  try {
    for (let attempt = 0; attempt < 8 && bytes < size; attempt++) {
      const ctrl = new AbortController()
      let timer
      const arm = () => {
        clearTimeout(timer)
        timer = setTimeout(() => ctrl.abort(new Error('stalled')), idleMs)
      }
      arm()
      try {
        const res = await fetchImpl(url, {
          signal: ctrl.signal,
          headers: bytes ? { range: `bytes=${bytes}-` } : {},
        })
        if (bytes ? res.status !== 206 : !res.ok) throw new FatalDownload('HTTP ' + res.status)
        if (!res.body) throw new FatalDownload('Empty response')
        for await (const chunk of res.body) {
          arm()
          hash.update(chunk)
          bytes += chunk.length
          if (bytes > size) throw new FatalDownload('Unexpected size')
          try {
            await out.writeFile(chunk)
          } catch (err) {
            throw new FatalDownload(err.message)
          }
          const pct = Math.floor((bytes / size) * 4)
          if (size > 4e6 && pct > reported && pct < 4) {
            reported = pct
            log('info', `Local model ${file}: ${pct * 25}%`)
          }
        }
      } catch (err) {
        if (err instanceof FatalDownload) throw err
        log('warn', `Local model ${file} interrupted at ${bytes} bytes, resuming`)
      } finally {
        clearTimeout(timer)
      }
    }
  } finally {
    await out.close()
  }
  if (bytes !== size || hash.digest('hex') !== sha) throw new Error('Checksum mismatch')
}

/**
 * Downloads the pinned public model files into dir, verifying size and SHA-256.
 * Sends no memory data. Files are written to a temporary name and renamed when verified.
 */
export async function downloadModel(
  name,
  dir,
  { mirrors = DEFAULT_MIRRORS, fetchImpl = fetch, log = () => {}, spec = LOCAL_MODELS[name], idleMs = 30000 } = {},
) {
  if (!spec?.files) throw new Error('Unknown local model ' + name)
  validateMirrors(mirrors)
  fs.mkdirSync(dir, { recursive: true })
  for (const [file, [remote, size, sha]] of Object.entries(spec.files)) {
    const target = path.join(dir, file)
    if (fs.existsSync(target) && fs.statSync(target).size === size && (await sha256File(target)) === sha)
      continue
    let lastError = null
    for (const mirror of mirrors) {
      const url = `${mirror.replace(/\/+$/, '')}/${spec.repo}/resolve/${spec.revision}/${remote}`
      const tmp = `${target}.${randomUUID()}.part`
      try {
        log('info', `Downloading local model file ${file} from ${new URL(url).host}`)
        await fetchFile(url, tmp, size, sha, fetchImpl, log, file, idleMs)
        fs.renameSync(tmp, target)
        lastError = null
        break
      } catch (err) {
        lastError = err
        fs.rmSync(tmp, { force: true })
      }
    }
    if (lastError) throw new Error(`Cannot fetch ${file}: ${lastError.message}`)
  }
  return dir
}

/**
 * In-process embedding model. Without embedFn it loads ONNX Runtime and the tokenizer lazily,
 * so a missing optional dependency only disables local semantics and never stops the service.
 */
export class LocalEmbedder {
  constructor({
    model = DEFAULT_LOCAL_MODEL,
    dirs = [],
    downloadDir = null,
    mirrors = DEFAULT_MIRRORS,
    threads = 1,
    log = () => {},
    embedFn = null,
    spec = null,
    fetchImpl,
  } = {}) {
    this.name = model
    this.spec = spec ?? LOCAL_MODELS[model]
    if (!this.spec?.dimensions) throw new Error('Unknown LOCAL_EMBEDDING_MODEL ' + model)
    this.id = `local:${model}@${String(this.spec.revision || 'custom').slice(0, 8)}:${PIPELINE}`
    this.dimensions = this.spec.dimensions
    this.dirs = dirs
    this.downloadDir = downloadDir
    this.mirrors = mirrors
    this.threads = threads
    this.log = log
    this.embedFn = embedFn
    this.fetchImpl = fetchImpl
    this.state = 'idle'
    this.reason = null
    this.loading = null
    this.pendingQueries = 0
  }

  load() {
    if (!this.loading) {
      this.state = 'loading'
      this.loading = this.#load().then(
        () => {
          this.state = 'ready'
          this.reason = null
          return true
        },
        (err) => {
          this.state = 'unavailable'
          this.reason = err?.message || String(err)
          this.log('warn', `Local semantic search unavailable: ${this.reason}`)
          return false
        },
      )
    }
    return this.loading
  }

  async #load() {
    if (this.embedFn) return
    let dir
    for (const candidate of this.dirs) {
      if (candidate && (await hasFiles(candidate, this.spec))) {
        dir = candidate
        break
      }
    }
    if (!dir) {
      if (!this.downloadDir) throw new Error('Model files missing or failed verification')
      this.state = 'downloading'
      dir = await downloadModel(this.name, this.downloadDir, {
        spec: this.spec,
        mirrors: this.mirrors,
        log: this.log,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      })
      this.state = 'loading'
    }
    // Set the default before the ONNX native library initializes.
    process.env.ORT_DISABLE_TELEMETRY ??= '1'
    const [{ default: ort }, { Tokenizer }] = await Promise.all([
      import('onnxruntime-node'),
      import('@huggingface/tokenizers'),
    ])
    const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    this.tokenizer = new Tokenizer(read('tokenizer.json'), read('tokenizer_config.json'))
    const specials = this.tokenizer.encode('', { add_special_tokens: true }).ids
    this.prefix = specials.slice(0, 1)
    this.suffix = specials.slice(1)
    this.ort = ort
    this.session = await ort.InferenceSession.create(path.join(dir, 'model_quantized.onnx'), {
      intraOpNumThreads: this.threads,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      graphOptimizationLevel: 'all',
    })
    const probe = await this.#run(this.#chunks('模型自检 self check')[0])
    if (probe.length !== this.dimensions) throw new Error('Unexpected model output size')
    this.log('info', `Local semantic model ready: ${this.name} (${dir})`)
  }

  #chunks(text, limit = MAX_CHUNKS) {
    const ids = this.tokenizer.encode(text, { add_special_tokens: false }).ids
    const width = MAX_TOKENS - this.prefix.length - this.suffix.length
    const chunks = []
    for (let i = 0; i < Math.max(ids.length, 1) && chunks.length < limit; i += width)
      chunks.push([...this.prefix, ...ids.slice(i, i + width), ...this.suffix])
    return chunks
  }

  async #run(ids) {
    const n = ids.length
    const { Tensor } = this.ort
    const feeds = {}
    for (const name of this.session.inputNames) {
      if (name === 'input_ids') feeds[name] = new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, n])
      else if (name === 'attention_mask')
        feeds[name] = new Tensor('int64', new BigInt64Array(n).fill(1n), [1, n])
      else feeds[name] = new Tensor('int64', new BigInt64Array(n), [1, n])
    }
    const out = await this.session.run(feeds)
    const hidden = out.last_hidden_state ?? out[this.session.outputNames[0]]
    const d = hidden.dims[2]
    const data = hidden.data
    const vec = new Float32Array(d)
    if (this.spec.pooling === 'cls') vec.set(data.subarray(0, d))
    else for (let t = 0; t < n; t++) for (let i = 0; i < d; i++) vec[i] += data[t * d + i] / n
    return vec
  }

  /** Returns an L2-normalized Float32Array, or null while unavailable. */
  async embed(text, { query = false, timeoutMs = 0 } = {}) {
    if (this.state !== 'ready') return null
    if (query && this.pendingQueries >= MAX_PENDING_QUERIES) return null
    const cleaned = typeof text === 'string' ? Array.from(text.trim()).slice(0, MAX_CHARS).join('') : ''
    if (!cleaned) return null
    // The caller's deadline cannot cancel native inference. Do not accumulate
    // abandoned runs behind it. The single background indexer has its own slot.
    if (query) this.pendingQueries++
    const work = (async () => {
      let sum
      if (this.embedFn) sum = Float32Array.from(await this.embedFn(cleaned, { query }))
      else {
        const chunks = this.#chunks(cleaned, query ? 1 : MAX_CHUNKS)
        sum = new Float32Array(this.dimensions)
        for (const chunk of chunks) {
          const v = await this.#run(chunk)
          for (let i = 0; i < v.length; i++) sum[i] += v[i]
        }
      }
      return normalize(sum, this.dimensions)
    })().catch(() => null).finally(() => {
      if (query) this.pendingQueries--
    })
    if (!timeoutMs) return work
    let timer
    return Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
  }
}

function normalize(vec, dims) {
  if (!vec || vec.length !== dims) return null
  let s = 0
  for (const x of vec) {
    if (!Number.isFinite(x)) return null
    s += x * x
  }
  const norm = Math.sqrt(s)
  if (!norm) return null
  for (let i = 0; i < vec.length; i++) vec[i] /= norm
  return vec
}

const sha = (text) => createHash('sha256').update(text).digest('hex')

/**
 * Keeps a derived vector per active memory in local_vectors and exposes a search client.
 * Vectors are keyed by pk, version and model id; any edit invalidates them automatically.
 */
export class LocalSemantic {
  constructor(service, embedder, { log = () => {} } = {}) {
    this.service = service
    this.db = service.db
    this.sql = service.db.db
    this.embedder = embedder
    this.log = log
    this.busy = false
    this.closed = false
    this.timer = null
  }

  get ready() {
    return this.embedder.state === 'ready'
  }

  get model() {
    return this.embedder.id
  }

  get thresholds() {
    const { minSimilarity, relatedSimilarity, mergeSimilarity } = this.embedder.spec
    return { minSimilarity, relatedSimilarity, mergeSimilarity: mergeSimilarity ?? 1.01 }
  }

  // Cosine of two current rows, or null when either vector is missing.
  similarity(a, b) {
    const x = this.vectorOf(a)
    const y = x && this.vectorOf(b)
    return y ? cosineSimilarity(x, y) : null
  }

  start() {
    return this.embedder.load().then((ok) => {
      if (ok) this.kick()
      return ok
    })
  }

  close() {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  // Debounced background indexing after a write. Never blocks the request.
  kick(delay = 50) {
    if (this.closed || this.timer || !this.ready) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.drain().catch((err) => this.log('warn', 'Local indexing failed: ' + err.message))
    }, delay)
    this.timer.unref?.()
  }

  async drain(max = Infinity) {
    let total = 0
    while (!this.closed && total < max) {
      const n = await this.tick()
      if (!n) break
      total += n
    }
    return total
  }

  async tick(batch = 16) {
    if (this.busy || this.closed || !this.ready) return 0
    this.busy = true
    try {
      const model = this.model
      const rows = this.sql
        .prepare(
          `SELECT m.pk,m.version,m.title,m.description,m.body,v.hash AS v_hash,v.model AS v_model
          FROM memories m LEFT JOIN local_vectors v ON v.pk=m.pk
          WHERE m.deleted_at IS NULL AND m.archived_at IS NULL
            AND (v.pk IS NULL OR v.version<>m.version OR v.model<>?)
          ORDER BY m.updated_at DESC, m.pk DESC LIMIT ?`,
        )
        .all(model, batch)
      const upsert = this.sql.prepare(
        `INSERT INTO local_vectors(pk,version,model,hash,vector)
        SELECT pk,version,?,?,? FROM memories WHERE pk=? AND version=?
        ON CONFLICT(pk) DO UPDATE SET version=excluded.version,model=excluded.model,
          hash=excluded.hash,vector=excluded.vector`,
      )
      const carry = this.sql.prepare(
        `UPDATE local_vectors SET version=? WHERE pk=? AND model=? AND hash=?
        AND EXISTS(SELECT 1 FROM memories WHERE pk=? AND version=?)`,
      )
      let done = 0
      for (const row of rows) {
        if (this.closed) break
        const text = buildEmbeddingText(row)
        const hash = sha(model + '\n' + text)
        // Metadata edits bump the version without changing the text. Reuse the vector.
        if (row.v_model === model && row.v_hash === hash) {
          carry.run(row.version, row.pk, model, hash, row.pk, row.version)
          done++
          continue
        }
        const vector = await this.embedder.embed(text)
        if (this.closed || this.embedder.id !== model) break
        // An empty blob marks a failure for this version so the queue cannot spin on it.
        upsert.run(model, hash, vector ? encodeVector(vector) : new Uint8Array(0), row.pk, row.version)
        done++
      }
      return done
    } finally {
      this.busy = false
    }
  }

  summary() {
    const dims = this.embedder.dimensions
    const row = this.sql
      .prepare(
        `SELECT count(*) AS total,
          count(v.pk) FILTER(WHERE v.version=m.version AND v.model=? AND length(v.vector)=?) AS indexed,
          count(v.pk) FILTER(WHERE v.version=m.version AND v.model=? AND length(v.vector)=0) AS failed
        FROM memories m LEFT JOIN local_vectors v ON v.pk=m.pk
        WHERE m.deleted_at IS NULL AND m.archived_at IS NULL`,
      )
      .get(this.model, dims * 4, this.model)
    return {
      state: this.embedder.state,
      model: this.embedder.name,
      dimensions: dims,
      total: row.total,
      indexed: row.indexed,
      failed: row.failed,
      pending: Math.max(0, row.total - row.indexed - row.failed),
      ...(this.embedder.reason ? { reason: this.embedder.reason } : {}),
    }
  }

  vectorOf(row) {
    if (!row || !this.ready) return null
    const hit = this.sql
      .prepare('SELECT vector FROM local_vectors WHERE pk=? AND version=? AND model=? AND length(vector)=?')
      .get(row.pk, row.version, this.model, this.embedder.dimensions * 4)
    return hit ? decodeVector(hit.vector) : null
  }

  // Search client compatible with hybridSearch() and similarItems(). Local vectors cover
  // protected and sensitive records too, because nothing is sent anywhere.
  client() {
    if (!this.ready) return null
    const { minSimilarity, relatedSimilarity } = this.thresholds
    const dims = this.embedder.dimensions
    const model = this.model
    return {
      enabled: true,
      local: true,
      scoped: false,
      model,
      dimensions: dims,
      minSimilarity,
      relatedSimilarity,
      maxSemanticOnly: 20,
      embed: (text, timeoutMs) =>
        this.embedder.embed(text, { query: true, timeoutMs: Math.min(timeoutMs ?? 800, 800) }),
      candidates: (scopeKey) => this.db.searchLocalCandidates(scopeKey, model, dims),
      vectorOf: (row) => this.vectorOf(row),
    }
  }

  /**
   * Semantically related pairs inside one scope, most similar first. Bounded to the newest
   * rows so a review request stays fast on small servers.
   */
  relatedPairs(scopeKey, { limit = 400, max = 200, exclude } = {}) {
    if (!this.ready) return []
    const { relatedSimilarity } = this.thresholds
    const rows = this.sql.prepare(`
      SELECT r.pk,r.id,r.version,r.title,r.description,r.body,r.updated_at,v.vector
      FROM recalled r JOIN local_vectors v ON v.pk=r.pk AND v.version=r.version
      WHERE r.scope_key=? AND v.model=? AND length(v.vector)=?
      ORDER BY r.updated_at DESC,r.pk DESC LIMIT ?
    `).all(scopeKey, this.model, this.embedder.dimensions * 4, limit)
    for (const row of rows) row.vector = decodeVector(row.vector)
    const pairs = []
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++) {
        const cosine = cosineSimilarity(rows[i].vector, rows[j].vector)
        if (cosine >= relatedSimilarity && !exclude?.(rows[i], rows[j]))
          pairs.push({ a: rows[i], b: rows[j], cosine })
      }
    pairs.sort((x, y) => y.cosine - x.cosine)
    return pairs.slice(0, max)
  }
}

export function createLocalSemanticEmbedder(config, log) {
  const cfg = config.localEmbedding ?? {}
  const dataDir = config.dbPath && config.dbPath !== ':memory:' ? path.dirname(path.resolve(config.dbPath)) : null
  return new LocalEmbedder({
    model: cfg.model,
    dirs: [cfg.dir, bundledModelDir(cfg.model), dataDir && path.join(dataDir, 'models', cfg.model)],
    downloadDir: cfg.download === false ? null : cfg.dir || (dataDir ? path.join(dataDir, 'models', cfg.model) : bundledModelDir(cfg.model)),
    mirrors: cfg.mirrors,
    threads: cfg.threads,
    log,
  })
}
