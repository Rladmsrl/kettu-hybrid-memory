import crypto from 'node:crypto'
import { scopeKeyOf } from './db.mjs'
import { buildEmbeddingText } from './embeddings.mjs'
import pkg from '../../package.json' with { type: 'json' }
import { similarItems } from './similar.mjs'
import { hybridSearch } from './search.mjs'

export const LIMITS = {
  entryTitle: 80,
  entryDescription: 200,
  entryBody: 8000,
  maxListLimit: 100,
  maxSessionContextEntries: 200,
  maxQueryChars: 200,
  maxProjectKeyChars: 200,
  maxProjectNameChars: 200,
  maxBotIdChars: 80,
  maxBotNameChars: 200,
}

const VALID_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/
const VALID_LAYERS = new Set(['global', 'project', 'bot'])

export class MemoryServiceError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'MemoryServiceError'
    this.code = code
    this.status = status
  }
}

function charLen(str) {
  return Array.from(str).length
}

function normalizeOneLine(str) {
  return String(str ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function validKey(value) {
  return typeof value === 'string' &&
    value.trim() &&
    value.isWellFormed() &&
    !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : ''
}

function validateTime(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MemoryServiceError('invalid_params', 'Invalid ' + name)
  }
  return value
}

export function validateSource(source) {
  for (const key of ['agentId', 'sessionId']) {
    const value = source?.[key]
    if (
      value != null &&
      (typeof value !== 'string' || !value.length || value.length > 128 || value.includes('\0'))
    ) {
      throw new MemoryServiceError('invalid_params', 'Invalid source.' + key)
    }
  }
}

export function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || !VALID_LAYERS.has(scope.layer)) {
    throw new MemoryServiceError('invalid_params', 'scope.layer must be global, project, or bot')
  }
  if (scope.layer === 'global') return { layer: 'global' }
  if (scope.layer === 'project') {
    const projectKey = validKey(scope.projectKey)
    const projectName = normalizeOneLine(scope.projectName || projectKey)
    if (!projectKey || charLen(projectKey) > LIMITS.maxProjectKeyChars) {
      throw new MemoryServiceError('invalid_params', 'scope.projectKey is required (1..200 chars)')
    }
    return {
      layer: 'project',
      projectKey,
      projectName: Array.from(projectName).slice(0, LIMITS.maxProjectNameChars).join(''),
    }
  }
  const botId = validKey(scope.botId)
  const botName = normalizeOneLine(scope.botName || botId)
  if (!botId || charLen(botId) > LIMITS.maxBotIdChars) {
    throw new MemoryServiceError('invalid_params', 'scope.botId is required (1..80 chars)')
  }
  return {
    layer: 'bot',
    botId,
    botName: Array.from(botName).slice(0, LIMITS.maxBotNameChars).join(''),
  }
}

export function validateDraft(draft) {
  if (!draft || typeof draft !== 'object') {
    throw new MemoryServiceError('invalid_params', 'draft must be an object')
  }
  for (const [key, limit] of [
    ['title', LIMITS.entryTitle],
    ['description', LIMITS.entryDescription],
    ['body', LIMITS.entryBody],
  ]) {
    const value = draft[key] ?? ''
    if (
      typeof value !== 'string' ||
      !value.isWellFormed() ||
      value.includes('\0') ||
      charLen(value) > limit
    ) {
      throw new MemoryServiceError(
        'invalid_params',
        'Invalid draft.' + key + ' (maximum ' + limit + ' characters)',
      )
    }
  }
  const title = normalizeOneLine(draft.title)
  const description = normalizeOneLine(draft.description ?? '')
  const body = (draft.body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()

  if (!title) throw new MemoryServiceError('invalid_params', 'draft.title is required')
  return { title, description, body }
}

export function validateId(id) {
  if (typeof id !== 'string' || !VALID_ID_RE.test(id)) {
    throw new MemoryServiceError('invalid_params', 'id must match /^[A-Za-z0-9._:/-]{1,128}$/')
  }
  return id
}

function generateEntryId(title, db, scopeKey) {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  if (slug.length >= 3 && VALID_ID_RE.test(slug)) {
    if (!db.getRow(scopeKey, slug, true)) return slug
    for (let i = 2; i <= 99; i++) {
      const candidate = `${slug}-${i}`
      if (!db.getRow(scopeKey, candidate, true)) return candidate
    }
  }
  return `m-${crypto.randomBytes(4).toString('hex')}`
}

export class HybridMemoryService {
  constructor({ db, embeddings, config, now = () => Date.now() }) {
    this.db = db
    this.embeddings = embeddings
    this.config = config
    this.now = now
  }

  toKettuEntry(row) {
    const entry = {
      id: row.id,
      title: row.title,
      description: row.description,
      body: row.body,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      source: {
        agentId: row.agent_id ?? null,
        sessionId: row.session_id ?? null,
      },
    }
    if (this.config.publicBaseUrl && this.config.publicBaseUrl.startsWith('https://')) {
      entry.externalUrl = `${this.config.publicBaseUrl}/?scope=${encodeURIComponent(row.scope_key)}&id=${encodeURIComponent(row.id)}`
    }
    return entry
  }

  getStatus() {
    const { counts, trashCount, embeddedCount } = this.db.countsByLayer(
      this.embeddings?.model ?? null, this.embeddings?.dimensions ?? null,
    )
    const total = counts.global + counts.project + counts.bot
    const modeLabel = this.embeddings?.enabled
      ? `Hybrid FTS5 + Vector (${this.embeddings.model}, ${embeddedCount}/${total} embedded)`
      : 'FTS5 BM25 (CJK-aware)'
    return {
      healthy: true,
      version: pkg.version,
      apiVersion: 1,
      autoPurge: Boolean(this.config.autoPurge),
      embeddingMode: this.config.embedding?.mode ?? 'off',
      embeddingState: this.embeddings?.enabled ? this.embeddings.state ?? 'untested' : 'off',
      summary: `${modeLabel} · ${total} active, ${trashCount} in trash`,
      counts,
      trashCount,
      embeddedCount,
      embeddingEnabled: Boolean(this.embeddings?.enabled),
      embeddingModel: this.embeddings?.model ?? null,
    }
  }

  getSessionContext(payload) {
    const scope = validateScope(payload?.scope)
    const scopeKey = scopeKeyOf(scope)
    const maxBytes =
      typeof payload?.maxBytes === 'number' &&
      Number.isFinite(payload.maxBytes) &&
      payload.maxBytes >= 0
        ? Math.min(payload.maxBytes, 64_000)
        : 12_000

    const { rows, total } = this.db.listActiveByScope(scopeKey, 0, LIMITS.maxSessionContextEntries)
    const entries = []
    let usedBytes = 0
    for (const row of rows) {
      const item = {
        id: row.id,
        title: row.title,
        description: row.description,
        updatedAt: Number(row.updated_at),
      }
      const lineBytes = Buffer.byteLength(
        `- [${item.id}] ${item.title}: ${item.description}\n`,
        'utf8',
      )
      if (usedBytes + lineBytes > maxBytes) continue
      entries.push(item)
      usedBytes += lineBytes
    }
    return {
      kind: 'entries',
      entries,
      total,
    }
  }

  async list(payload) {
    const scope = validateScope(payload?.scope)
    const scopeKey = scopeKeyOf(scope)
    const offset =
      typeof payload?.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0
    const rawLimit =
      typeof payload?.limit === 'number' && Number.isInteger(payload.limit) && payload.limit > 0
        ? payload.limit
        : 50
    const limit = Math.min(rawLimit, LIMITS.maxListLimit)
    const query =
      typeof payload?.query === 'string'
        ? Array.from(payload.query).slice(0, LIMITS.maxQueryChars).join('')
        : ''

    const result = await hybridSearch({
      db: this.db,
      embeddings: this.embeddings,
      scopeKey,
      query,
      offset,
      limit,
    })

    return {
      items: this.db.activePage(scopeKey, result.rows).map((row) => this.toKettuEntry(row)),
      hasMore: result.hasMore,
      total: result.total,
      mode: result.mode,
    }
  }

  get(payload) {
    const scope = validateScope(payload?.scope)
    const id = validateId(payload?.id)
    const row = this.db.getRow(scopeKeyOf(scope), id, false)
    return row ? this.toKettuEntry(row) : null
  }

  similar(payload) {
    const scopeKey = scopeKeyOf(validateScope(payload?.scope))
    const row = this.db.getRow(scopeKey, validateId(payload?.id))
    if (!row) throw new MemoryServiceError('not_found', 'Refresh the list', 404)
    return { items: similarItems(this.db, row, this.embeddings) }
  }

  async create(payload) {
    return this.write(payload, 'create')
  }

  async update(payload) {
    return this.write(payload, 'update')
  }

  async write(payload, mode, deletedAt = null) {
    const scope = validateScope(payload?.scope)
    const scopeKey = scopeKeyOf(scope)
    const draft = validateDraft(payload?.draft)
    validateSource(payload.source)
    const id =
      mode === 'create' && payload.id == null
        ? generateEntryId(draft.title, this.db, scopeKey)
        : validateId(payload.id)
    const before = this.db.getRow(scopeKey, id, true)
    if (mode === 'update' && (!before || before.deleted_at !== null)) {
      return { ok: false, code: 'not_found', message: 'Memory entry not found' }
    }
    if (before && (mode === 'create' || before.deleted_at !== null)) {
      return { ok: false, code: 'duplicate', message: 'ID already exists in memory or trash' }
    }
    const now = this.now()
    const createdAt = validateTime('createdAt', payload.createdAt ?? now)
    const updatedAt =
      mode === 'update'
        ? Math.max(now, before.updated_at)
        : validateTime('updatedAt', payload.updatedAt ?? now)
    const embedding =
      this.embeddings?.enabled && deletedAt === null
        ? await this.embeddings.embed(buildEmbeddingText(draft))
        : null

    return this.db.transaction(() => {
      const current = this.db.getRow(scopeKey, id, true)
      if (
        before?.pk !== current?.pk ||
        before?.version !== current?.version ||
        before?.deleted_at !== current?.deleted_at
      ) {
        throw new MemoryServiceError('conflict', 'Memory changed, reload before retrying', 409)
      }

      const data = {
        scope,
        id,
        ...draft,
        createdAt,
        updatedAt,
        embedding,
        embeddingModel: embedding ? this.embeddings.model : null,
        agentId: payload.source?.agentId ?? null,
        sessionId: payload.source?.sessionId ?? null,
        maxRevisions: this.config.maxRevisionsPerEntry,
      }
      const row = current
        ? this.db.updateEntry({ ...data, existing: current })
        : this.db.insertEntry(data)
      if (deletedAt !== null) this.db.softDelete(scopeKey, id, deletedAt, data.maxRevisions)
      return {
        ok: true,
        entry: this.toKettuEntry(row),
        ...(mode === 'overwrite' ? { replaced: !!current } : {}),
      }
    })
  }

  delete(payload) {
    const scope = validateScope(payload?.scope)
    const id = validateId(payload?.id)
    const deleted = this.db.transaction(() =>
      this.db.softDelete(scopeKeyOf(scope), id, this.now(), this.config.maxRevisionsPerEntry),
    )
    return { ok: true, deleted }
  }

  listTrash({ limit = 100, scopeKey = null, offset = 0 } = {}) {
    const rows = this.db.listTrash(Math.min(Math.max(1, limit), 200), scopeKey, offset)
    return rows.map((row) => ({
      trashId: row.trash_id,
      scopeKey: row.scope_key,
      layer: row.layer,
      projectKey: row.project_key,
      projectName: row.project_name,
      botId: row.bot_id,
      botName: row.bot_name,
      deletedAt: Number(row.deleted_at),
      version: Number(row.version),
      entry: this.toKettuEntry(row),
    }))
  }

  withTrashItem({ trashId, scopeKey, id } = {}, action) {
    if (typeof trashId !== 'string' || !/^[0-9a-f]{32}$/.test(trashId)) {
      throw new MemoryServiceError('invalid_params', 'Refresh trash to get a valid trashId')
    }
    return this.db.transaction(() => {
      const row = this.db.findTrash(trashId)
      if (
        !row ||
        (scopeKey != null && scopeKey !== row.scope_key) ||
        (id != null && id !== row.id)
      ) {
        throw new MemoryServiceError('conflict', 'Trash item changed, refresh the list', 409)
      }
      return action(row.scope_key, row.id)
    })
  }

  restoreTrash(target) {
    return this.withTrashItem(target, (key, id) => {
      const row = this.db.restoreFromTrash(key, id, this.now(), this.config.maxRevisionsPerEntry)
      return { ok: true, entry: this.toKettuEntry(row) }
    })
  }

  purgeTrash(target) {
    return this.withTrashItem(target, (key, id) => {
      const purged = this.db.purgeDeletedItem(key, id)
      return { ok: purged, purged }
    })
  }

  purgeExpiredTrash() {
    const cutoff = this.now() - this.config.trashRetentionDays * 24 * 60 * 60 * 1000
    return this.db.purgeExpiredTrash(cutoff)
  }

  listRevisions({ scopeKey, id, limit = 30 }) {
    if (!scopeKey || typeof scopeKey !== 'string') {
      throw new MemoryServiceError('invalid_params', 'scopeKey is required')
    }
    validateId(id)
    return this.db.listRevisions(scopeKey, id, Math.min(Math.max(1, limit), 100))
  }

  async importEntries(entries, { overwrite = false } = {}) {
    if (!Array.isArray(entries)) {
      throw new MemoryServiceError('invalid_params', 'entries must be an array')
    }
    let created = 0
    let updated = 0
    let skipped = 0
    const errors = []

    for (const item of entries) {
      try {
        validateId(item?.id)
        const deletedAt = item.deletedAt == null ? null : validateTime('deletedAt', item.deletedAt)
        const result = await this.write(
          {
            scope: item.scope,
            id: item.id,
            draft: item,
            source: item.source,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          },
          overwrite ? 'overwrite' : 'create',
          deletedAt,
        )
        if (!result.ok) skipped++
        else if (result.replaced) updated++
        else created++
      } catch (err) {
        errors.push({ id: item?.id ?? 'unknown', message: err?.message || String(err) })
      }
    }

    return { created, updated, skipped, errors }
  }

  exportEntries({ includeDeleted = false } = {}) {
    return this.db.exportAll(includeDeleted).map((row) => ({
      scope:
        row.layer === 'global'
          ? { layer: 'global' }
          : row.layer === 'project'
            ? { layer: 'project', projectKey: row.project_key, projectName: row.project_name }
            : { layer: 'bot', botId: row.bot_id, botName: row.bot_name },
      deletedAt: row.deleted_at ?? null,
      version: Number(row.version),
      ...this.toKettuEntry(row),
    }))
  }
}
