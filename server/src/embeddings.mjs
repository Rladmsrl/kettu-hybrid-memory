/**
 * OpenAI-compatible embedding client and Float32 vector math helpers.
 * Degrades gracefully (returns null) when unconfigured or on network/timeout errors.
 */

export function normalizeVector(values) {
  if (!Array.isArray(values) && !(values instanceof Float32Array)) return null
  const len = values.length
  if (len === 0) return null
  const out = new Float32Array(len)
  let sumSq = 0
  for (let i = 0; i < len; i++) {
    const v = values[i]
    if (!Number.isFinite(v)) return null
    out[i] = v
    if (!Number.isFinite(out[i])) return null
    sumSq += v * v
  }
  const norm = Math.sqrt(sumSq)
  if (!Number.isFinite(norm) || norm === 0) return null
  for (let i = 0; i < len; i++) {
    out[i] = values[i] / norm
  }
  return out
}

export function encodeVector(vec) {
  if (!vec) return null
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function decodeVector(blob) {
  if (!blob) return null
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null
  const copy = new Uint8Array(u8.byteLength)
  copy.set(u8)
  return new Float32Array(copy.buffer)
}

/**
 * Cosine similarity for two L2-normalized Float32Arrays (dot product).
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
  }
  return dot
}

export function buildEmbeddingText(entry) {
  const parts = [entry.title, entry.description, entry.body].filter(
    (s) => typeof s === 'string' && s.trim().length > 0,
  )
  return parts.join('\n')
}

export function createEmbeddingClient(embeddingConfig, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const log = options.log ?? (() => {})

  if (options.embedFn) {
    return {
      enabled: true,
      model: embeddingConfig?.model || 'custom-embed',
      async embed(text) {
        try {
          const raw = await options.embedFn(text)
          return normalizeVector(raw)
        } catch (err) {
          log('warn', `Embedding failed: ${err?.message || String(err)}`)
          return null
        }
      },
    }
  }

  if (!embeddingConfig?.enabled) {
    return {
      enabled: false,
      model: null,
      async embed() {
        return null
      },
    }
  }

  return {
    enabled: true,
    model: embeddingConfig.model,
    state: 'untested',
    dimensions: null,
    async embed(text, timeoutMsOverride) {
      const cleaned = typeof text === 'string' ? text.trim() : ''
      if (!cleaned) return null
      const url = `${embeddingConfig.baseUrl}/embeddings`
      const timeoutMs = Math.min(timeoutMsOverride ?? Infinity, embeddingConfig.timeoutMs ?? 2500)
      let vector = null
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            ...(embeddingConfig.apiKey ? { authorization: `Bearer ${embeddingConfig.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: embeddingConfig.model,
            input: cleaned,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) {
          log('warn', `Embedding HTTP ${res.status} from ${url}`)
          return null
        }
        const json = await res.json()
        if (json.model != null && json.model !== this.model) return null
        const next = normalizeVector(json?.data?.[0]?.embedding)
        if (!next || (this.dimensions && this.dimensions !== next.length)) return null
        this.dimensions = next.length
        vector = next
        return vector
      } catch (err) {
        log('warn', `Embedding request failed: ${err?.message || String(err)}`)
        return null
      } finally {
        this.state = vector ? 'ready' : 'degraded'
      }
    },
  }
}
