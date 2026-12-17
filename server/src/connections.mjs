import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { bailian, modelConfig, roles } from './models.mjs'
import { MemoryServiceError } from './organize.mjs'
import { blockedText } from './judgment.mjs'

function reject(code = 'invalid_config', status = 400) {
  throw new MemoryServiceError(code, 'Check the model connection and refresh.', status)
}

// URLs and model IDs are visible in status and consent. A misconfigured
// environment must not turn a credential into a public model label.
function unsafeMetadata({ url, model }, secrets) {
  return (
    blockedText(url) ||
    blockedText(model) ||
    secrets.some((key) => url.includes(key) || model.includes(key))
  )
}

function sharedEndpoint(role, embedding) {
  if (embedding.issue || !bailian(new URL(embedding.url))) return ''
  const path = { decision: '/compatible-mode/v1/systemone', rerank: '/compatible-api/v1/reranks' }[
    role
  ]
  return path ? new URL(path, embedding.url).href : ''
}

// Panel overrides are separate from SQLite, exports, and read-only Docker env files.
export class Connections {
  constructor(config) {
    this.base = structuredClone(config.ai || modelConfig({}))
    this.token = config.apiToken
    this.baseSecrets = [
      this.token,
      config.embedding?.apiKey,
      ...Object.values(this.base.providers).map((p) => p.key),
    ].filter(Boolean)
    this.path = config.dbPath && config.dbPath !== ':memory:' ? config.dbPath + '.models.enc' : null
    this.saved = {}
    this.revision = randomUUID()
    if (!this.path || !this.token) return
    try {
      const file = readFileSync(this.path)
      const key = this.key(file.subarray(0, 16))
      const cipher = createDecipheriv('aes-256-gcm', key, file.subarray(16, 28))
      cipher.setAuthTag(file.subarray(28, 44))
      this.saved = JSON.parse(
        Buffer.concat([cipher.update(file.subarray(44)), cipher.final()]).toString(),
      )
    } catch (e) {
      if (e.code !== 'ENOENT') this.locked = true
    }
  }

  key(salt) {
    return hkdfSync('sha256', this.token, salt, 'kettu-model-connections-v1', 32)
  }

  write(next) {
    if (!this.path) return
    const salt = randomBytes(16),
      nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key(salt), nonce)
    const bytes = Buffer.concat([cipher.update(JSON.stringify(next)), cipher.final()])
    const tmp = this.path + '.' + randomUUID()
    try {
      writeFileSync(tmp, Buffer.concat([salt, nonce, cipher.getAuthTag(), bytes]), {
        flag: 'wx',
        mode: 0o600,
      })
      renameSync(tmp, this.path)
    } catch {
      try {
        unlinkSync(tmp)
      } catch {}
      reject('storage', 503)
    }
  }

  trusted(url) {
    const u = new URL(url)
    return (
      (u.protocol === 'https:' && !u.port && (bailian(u) || u.hostname === 'api.code.umans.ai')) ||
      this.base.allowedOrigins?.includes(u.origin) ||
      Object.values(this.base.providers).some((v) => v.url && new URL(v.url).origin === u.origin)
    )
  }

  config(next = this.saved) {
    const config = structuredClone(this.base)
    const { providers, limit } = config
    // Keep credentials covered by a panel override in the outbound filter.
    config.secrets = [
      ...new Set([
        ...this.baseSecrets,
        ...Object.values(next)
          .map((p) => p.key)
          .filter(Boolean),
      ]),
    ]
    for (const role of roles) {
      const old = providers[role]
      const item = next[role]
      if (item) {
        const source = item.source === 'embedding' ? providers.embedding : old
        const keep =
          item.source === 'embedding'
            ? item.url === sharedEndpoint(role, source)
            : item.url === old.url
        const key = item.key || (keep ? source.key : '')
        providers[role] = {
          url: item.url,
          model: item.model,
          key,
          limit: Math.min(limit, item.limit),
          issue: !this.trusted(item.url) ? 'origin_denied' : !key ? 'missing_key' : null,
        }
      }
      const p = providers[role]
      if (unsafeMetadata(p, config.secrets)) {
        p.url = p.model = ''
        p.issue = 'invalid_config'
      }
      if (!limit) p.issue = 'invalid_budget'
      if (p.key && p.key === this.token) p.issue = 'invalid_config'
      if (this.locked) p.issue = 'locked'
    }
    return config
  }

  view(role, config) {
    const p = config.providers[role]
    const embedding = config.providers.embedding
    return {
      url: p.url,
      overridden: !!this.saved[role],
      keySource:
        !p.key || this.locked
          ? 'none'
          : this.saved[role]?.source === 'embedding'
            ? 'embedding'
            : this.saved[role]?.key
              ? 'panel'
              : 'environment',
      usesEmbedding: this.saved[role]?.source === 'embedding',
      reuse: sharedEndpoint(role, embedding),
    }
  }

  update(p) {
    if (!this.token || this.locked) reject('locked', 403)
    if (p.connectionRevision !== this.revision) reject('conflict', 409)
    const { role, url, model, apiKey = '', limit, reuse = false } = p
    if (!roles.includes(role)) reject()
    const next = { ...this.saved }
    if (p.reset === true) {
      delete next[role]
    } else {
      if (
        typeof model !== 'string' ||
        !model.trim() ||
        typeof url !== 'string' ||
        url.length > 512 ||
        typeof apiKey !== 'string' ||
        apiKey.length > 2048 ||
        apiKey !== apiKey.trim() ||
        apiKey === this.token ||
        typeof reuse !== 'boolean' ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > this.base.limit
      )
        reject()
      const prefix = 'AI_' + role.toUpperCase()
      const parsed = modelConfig({
        [prefix + '_URL']: url,
        [prefix + '_MODEL']: model,
        [prefix + '_API_KEY']: apiKey || 'placeholder',
      }).providers[role]
      if (
        parsed.issue ||
        !parsed.url ||
        parsed.url.includes(this.token) ||
        !/^[a-zA-Z0-9._~/-]+$/.test(new URL(parsed.url).pathname)
      )
        reject()
      if (!this.trusted(parsed.url)) reject('origin_denied')
      const prev = this.saved[role]
      if (reuse && (!['decision', 'rerank'].includes(role) || apiKey)) reject()
      const key = reuse ? '' : apiKey || (prev?.url === parsed.url ? prev.key : '')
      if (
        unsafeMetadata(
          parsed,
          [...this.baseSecrets, key, ...Object.values(this.saved).map((p) => p.key)].filter(
            Boolean,
          ),
        )
      )
        reject()
      next[role] = {
        url: parsed.url,
        model: parsed.model,
        limit,
        key,
        source: reuse ? 'embedding' : 'direct',
      }
      if (this.config(next).providers[role].issue) reject('missing_key')
    }
    this.write(next)
    this.saved = next
    this.revision = randomUUID()
    return this.config()
  }
}
