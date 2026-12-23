import { Intelligence } from './intelligence.mjs'
import { ModelError } from './models.mjs'
import { blockedText } from './judgment.mjs'
import { MemoryServiceError, Organizer, validateProperties } from './organize.mjs'
import crypto from 'node:crypto'
import { scopeKeyOf } from './db.mjs'
import { buildEmbeddingText } from './embeddings.mjs'
import pkg from '../../package.json' with { type: 'json' }
import { similarItems } from './similar.mjs'
import { hybridSearch } from './search.mjs'
import { LocalSemantic } from './local-semantic.mjs'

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

export { MemoryServiceError }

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
  constructor({ db, embeddings, config, fetchImpl, now = () => Date.now(), localEmbedder, log }) {
    this.db = db
    this.embeddings = embeddings
    this.config = config
    this.now = now
    this.db.clock = now
    // Built-in semantic index (basic mode and cloud fallback). Never sends data anywhere.
    this.local = localEmbedder ? new LocalSemantic(this, localEmbedder, { log }) : null
    this.ai = new Intelligence(this, fetchImpl)
  }

  // Cloud or legacy vectors when active, otherwise the built-in local index.
  searchClient(scopeKey) {
    return this.ai.client(scopeKey) ?? this.local?.client() ?? null
  }

  close() {
    this.local?.close()
    this.ai.close()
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
    const policy = this.ai.policy()
    const cloudSelected = !this.embeddings?.enabled && policy.selected.includes('embedding')
    const cloudActive = !this.embeddings?.enabled && policy.enabled.includes('embedding')
    const cloud = cloudSelected ? this.ai.pool.status('embedding') : null
    const {
      counts,
      trashCount,
      embeddedCount: legacyCount,
    } = this.db.countsByLayer(this.embeddings?.model ?? null, this.embeddings?.dimensions ?? null)
    const total = counts.global + counts.project + counts.bot
    const localInfo = this.local ? this.local.summary() : null
    // Basic mode uses the built-in index when neither cloud nor legacy vectors are selected.
    const local = !cloudSelected && !this.embeddings?.enabled ? localInfo : null
    const localState = local
      ? local.state === 'ready'
        ? 'ready'
        : local.state === 'unavailable'
          ? 'unavailable'
          : 'untested'
      : null
    const dims = this.ai.pool.dimensions
    const embeddedCount = cloudActive
      ? this.db.db
          .prepare(
            `SELECT m.pk, m.version FROM memories m JOIN ai_allowed a ON m.pk=a.pk
       WHERE m.embedding_model=? AND m.version=a.version AND m.embedding_version=m.version
       AND m.embedding IS NOT NULL AND length(m.embedding)>=4 AND length(m.embedding)%4=0
       AND (? IS NULL OR length(m.embedding)=?) AND m.is_protected=0
       AND m.archived_at IS NULL AND m.deleted_at IS NULL`,
          )
          .all(this.ai.pool.vectorId, dims, dims ? dims * 4 : null)
          .filter((r) => this.ai.eligibilityFor(r.pk, r.version).canSend).length
      : cloudSelected
        ? 0
        : local
          ? local.indexed
          : legacyCount
    const embeddingState = cloudActive
      ? cloud.state
      : cloudSelected
        ? policy.changed
          ? 'needs_consent'
          : (cloud?.state || 'unconfigured')
        : this.embeddings?.enabled
          ? (this.embeddings.state ?? 'untested')
          : local
            ? localState
            : 'off'
    const modeLabel = cloudActive
      ? `Hybrid FTS5 + Vector (Cloud, ${embeddedCount}/${total} embedded)`
      : cloudSelected
        ? `Hybrid FTS5 + Vector (Cloud ${embeddingState})`
        : this.embeddings?.enabled
          ? `Hybrid FTS5 + Vector (${this.embeddings.model}, ${embeddedCount}/${total} embedded)`
          : local?.state === 'ready'
            ? `Hybrid FTS5 + Local Vector (${local.model}, ${embeddedCount}/${total} embedded)`
            : local
              ? `FTS5 BM25 (CJK-aware) · local semantic ${local.state}`
              : 'FTS5 BM25 (CJK-aware)'
    return {
      healthy: true,
      version: pkg.version,
      apiVersion: 1,
      autoPurge: Boolean(this.config.autoPurge),
      embeddingMode: cloudSelected
        ? 'remote'
        : this.embeddings?.enabled || !local
          ? (this.config.embedding?.mode ?? 'off')
          : 'builtin',
      embeddingState,
      summary: `${modeLabel} · ${total} active, ${trashCount} in trash`,
      counts,
      trashCount,
      embeddedCount,
      ...(cloudActive ? { cloudMode: true } : {}),
      ...(cloudSelected && !cloudActive ? { cloudPending: true } : {}),
      embeddingEnabled: Boolean(cloudSelected || this.embeddings?.enabled || local),
      embeddingModel: cloud?.model ?? this.embeddings?.model ?? local?.model ?? null,
      ...(localInfo ? { localSemantic: localInfo } : {}),
    }
  }

  async intelligent(action, payload) {
    const siteActions = new Set([
      'configure',
      'backfillVectors',
      'connection',
      'pause',
      'retry',
      'clearVectors',
    ])
    const scope =
      siteActions.has(action) && payload?.scope === undefined
        ? { layer: 'global' }
        : validateScope(payload?.scope)
    try {
      return await this.ai.handle(action, scopeKeyOf(scope), scope, payload)
    } catch (err) {
      if (err instanceof ModelError) return { ok: false, issue: err.code }
      throw err
    }
  }

  manage(action, payload) {
    const key = scopeKeyOf(validateScope(payload?.scope))
    if (payload.id !== undefined) validateId(payload.id)
    if (payload.ref !== undefined) validateId(payload.ref?.id)
    if (payload.peer !== undefined) validateId(payload.peer?.id)
    return new Organizer(this, key).dispatch(action, payload)
  }

  maintain(onError) {
    const results = []
    for (const { scope_key: key } of this.db.db
      .prepare('SELECT scope_key FROM organization')
      .all()) {
      try {
        const org = new Organizer(this, key)
        const policy = org.policy()
        if (!policy.autoMerge && !policy.autoArchive && !policy.autoCleanup) continue
        results.push(this.db.transaction(() => org.execute(org.plan(org.policy()))))
      } catch (err) {
        if (!onError) throw err
        onError(err)
      }
    }
    return results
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

    const org = new Organizer(this, scopeKey)
    const { rows, total } = this.db.readAt(org.now, () =>
      org.context(LIMITS.maxSessionContextEntries),
    )
    const entries = []
    let usedBytes = 0
    for (const row of rows) {
      const item = {
        id: row.id,
        title: row.title,
        description: row.description,
        updatedAt: Number(row.updated_at),
      }
      const warning = row.conflict ? '[可能冲突 · ' + row.conflict + '] ' : ''
      const enriched =
        row.digest && row.description && !row.digest.startsWith(row.description)
          ? row.description + ' ' + row.digest
          : row.digest || row.description
      // Never clip a qualifier or a citation. A long digest can fall back to the original description.
      const choices = [warning + enriched, warning + row.description, row.description]
      for (const desc of new Set(choices)) {
        if (Array.from(desc).length > LIMITS.entryDescription) continue
        const bytes = Buffer.byteLength(`- [${item.id}] ${item.title}: ${desc}\n`, 'utf8')
        if (usedBytes + bytes > maxBytes) continue
        entries.push({ ...item, description: desc })
        usedBytes += bytes
        break
      }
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

    const client = this.ai.client(scopeKey)
    const localClient = this.local?.client() ?? null
    const privateQuery =
      client?.scoped &&
      typeof payload.query === 'string' &&
      (blockedText(payload.query) || this.ai.containsKey(payload.query))
    // Private queries never leave the server, so the built-in index may still serve them.
    const primary = privateQuery ? localClient : (client ?? localClient)
    const search = (embeddings) =>
      hybridSearch({ db: this.db, embeddings, scopeKey, query, offset, limit })
    let result = await search(primary)
    let usedLocal = !!localClient && primary === localClient
    if (
      client?.scoped &&
      !privateQuery &&
      localClient &&
      result.mode !== 'semantic' &&
      client.fallback &&
      client.fallback !== 'exact'
    ) {
      // Cloud vector timed out, failed or is not indexed yet. Fall back to local semantics.
      result = await search(localClient)
      usedLocal = true
    }

    return {
      items: result.rows.map((row) => this.toKettuEntry(row)),
      hasMore: result.hasMore,
      total: result.total,
      mode: result.mode,
      ...(usedLocal && result.mode === 'semantic' ? { local: true } : {}),
      ...(result.reranked ? { reranked: true } : {}),
      ...(client?.rerankIssue ? { rerankIssue: client.rerankIssue } : {}),
      ...(privateQuery || client?.fallback
        ? { fallback: privateQuery ? 'private' : client.fallback }
        : {}),
    }
  }

  async searchAll(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new MemoryServiceError('invalid_params', 'payload must be an object')
    }
    let layer = null
    if (payload.layer != null && payload.layer !== '') {
      if (!VALID_LAYERS.has(payload.layer)) {
        throw new MemoryServiceError('invalid_params', 'layer must be global, project, or bot')
      }
      layer = payload.layer
    }
    let scopeKey = null
    if (payload.scopeKey != null && payload.scopeKey !== '') {
      const cleaned = validKey(payload.scopeKey)
      let parsedLayer = null
      if (cleaned === 'global') {
        parsedLayer = 'global'
      } else if (cleaned.startsWith('project:')) {
        const keyPart = validKey(cleaned.slice('project:'.length))
        if (keyPart && charLen(keyPart) <= LIMITS.maxProjectKeyChars) parsedLayer = 'project'
      } else if (cleaned.startsWith('bot:')) {
        const botPart = validKey(cleaned.slice('bot:'.length))
        if (botPart && charLen(botPart) <= LIMITS.maxBotIdChars) parsedLayer = 'bot'
      }
      if (!parsedLayer) {
        throw new MemoryServiceError('invalid_params', 'Invalid scopeKey')
      }
      if (layer && layer !== parsedLayer) {
        throw new MemoryServiceError('invalid_params', 'scopeKey does not match layer')
      }
      scopeKey = cleaned
    }
    const offset =
      typeof payload.offset === 'number' && Number.isInteger(payload.offset) && payload.offset >= 0
        ? payload.offset
        : 0
    const rawLimit =
      typeof payload.limit === 'number' && Number.isInteger(payload.limit) && payload.limit > 0
        ? payload.limit
        : 20
    const limit = Math.min(rawLimit, LIMITS.maxListLimit)
    const query =
      typeof payload.query === 'string'
        ? Array.from(payload.query).slice(0, LIMITS.maxQueryChars).join('')
        : ''

    const filter = scopeKey ? { scopeKey } : layer ? { layer } : null
    const client = this.ai.client(scopeKey || '*')
    // Never batch entries from multiple scopes into a single external cloud rerank request.
    if (client && !scopeKey && client.rerank) client.rerank = null
    const localClient = this.local?.client() ?? null
    const privateQuery =
      client?.scoped &&
      typeof payload.query === 'string' &&
      (blockedText(payload.query) || this.ai.containsKey(payload.query))
    const primary = privateQuery ? localClient : (client ?? localClient)
    const search = (embeddings) =>
      hybridSearch({ db: this.db, embeddings, scopeKey: filter, query, offset, limit })
    let result = await search(primary)
    let usedLocal = !!localClient && primary === localClient
    if (
      client?.scoped &&
      !privateQuery &&
      localClient &&
      result.mode !== 'semantic' &&
      client.fallback &&
      client.fallback !== 'exact'
    ) {
      result = await search(localClient)
      usedLocal = true
    }

    return {
      items: result.rows.map((row) => ({
        scopeKey: row.scope_key,
        layer: row.layer,
        projectKey: row.project_key ?? null,
        projectName: row.project_name ?? null,
        botId: row.bot_id ?? null,
        botName: row.bot_name ?? null,
        version: Number(row.version),
        protected: Boolean(row.is_protected),
        ...this.toKettuEntry(row),
      })),
      hasMore: result.hasMore,
      total: result.total,
      mode: result.mode,
      ...(usedLocal && result.mode === 'semantic' ? { local: true } : {}),
      ...(result.reranked ? { reranked: true } : {}),
      ...(client?.rerankIssue ? { rerankIssue: client.rerankIssue } : {}),
      ...(privateQuery || client?.fallback
        ? { fallback: privateQuery ? 'private' : client.fallback }
        : {}),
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
    return {
      items: this.db.readAt(this.now(), () =>
        similarItems(this.db, row, this.searchClient(scopeKey)),
      ),
    }
  }

  async create(payload) {
    return this.write(payload, 'create')
  }

  async update(payload) {
    return this.write(payload, 'update')
  }

  async write(payload, mode, deletedAt = null, properties = null) {
    const scope = validateScope(payload?.scope)
    const scopeKey = scopeKeyOf(scope)
    const draft = validateDraft(payload?.draft)
    validateSource(payload.source)
    const id =
      mode === 'create' && payload.id == null
        ? generateEntryId(draft.title, this.db, scopeKey)
        : validateId(payload.id)
    const before = this.db.getRow(scopeKey, id, true)
    if (
      mode === 'update' &&
      (!before || before.deleted_at !== null || before.archived_at !== null)
    ) {
      return { ok: false, code: 'not_found', message: 'Memory entry not found' }
    }
    if (mode === 'update' && payload.expectedVersion != null) {
      if (!Number.isSafeInteger(payload.expectedVersion) || payload.expectedVersion < 1) {
        throw new MemoryServiceError('invalid_params', 'Invalid expectedVersion')
      }
      if (before.version !== payload.expectedVersion) {
        throw new MemoryServiceError('conflict', 'Memory changed, reload before retrying', 409)
      }
    }
    if (
      before &&
      (mode === 'create' || before.deleted_at !== null || before.archived_at !== null)
    ) {
      return {
        ok: false,
        code: 'duplicate',
        message: 'ID already exists in memory, archive or trash',
      }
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

    const result = this.db.transaction(() => {
      const current = this.db.getRow(scopeKey, id, true)
      if (
        before?.pk !== current?.pk ||
        before?.version !== current?.version ||
        before?.deleted_at !== current?.deleted_at
      ) {
        throw new MemoryServiceError('conflict', 'Memory changed, reload before retrying', 409)
      }

      const effectiveScope =
        current && scope.layer === 'project' && !payload.scope?.projectName && current.project_name
          ? { ...scope, projectName: current.project_name }
          : current && scope.layer === 'bot' && !payload.scope?.botName && current.bot_name
            ? { ...scope, botName: current.bot_name }
            : scope
      const data = {
        scope: effectiveScope,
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
      // Imports may initialize new entries. Existing local safeguards win on overwrite.
      if (!current && properties) {
        const { manualScore = null, protected: guard = false, expiresAt = null } = properties
        this.db.db
          .prepare('UPDATE memories SET manual_score=?,is_protected=?,expires_at=? WHERE pk=?')
          .run(manualScore, +guard, expiresAt, row.pk)
      }
      if (deletedAt !== null) this.db.softDelete(scopeKey, id, deletedAt, data.maxRevisions)
      else if (this.ai.hasAuth && !this.ai.legacy) this.ai.enqueue(this.db.getRow(scopeKey, id))
      return {
        ok: true,
        entry: this.toKettuEntry(row),
        ...(mode === 'overwrite' ? { replaced: !!current } : {}),
      }
    })
    this.local?.kick()
    return result
  }

  delete(payload) {
    const scope = validateScope(payload?.scope)
    const scopeKey = scopeKeyOf(scope)
    const id = validateId(payload?.id)
    if (
      payload?.expectedVersion != null &&
      (!Number.isSafeInteger(payload.expectedVersion) || payload.expectedVersion < 1)
    ) {
      throw new MemoryServiceError('invalid_params', 'Invalid expectedVersion')
    }
    const deleted = this.db.transaction(() => {
      if (payload?.expectedVersion != null) {
        const current = this.db.getRow(scopeKey, id, false)
        if (!current) {
          throw new MemoryServiceError('not_found', 'Memory entry not found', 404)
        }
        if (current.version !== payload.expectedVersion) {
          throw new MemoryServiceError('conflict', 'Memory changed, reload before retrying', 409)
        }
      }
      return this.db.softDelete(scopeKey, id, this.now(), this.config.maxRevisionsPerEntry)
    })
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
      cleaned: row.cleaned_at != null,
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
      new Organizer(this, key).log('trashRestore', row)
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
        if (item.archivedAt != null || item.cleanedAt != null)
          throw new MemoryServiceError('invalid_params', 'Restore managed records from a snapshot')
        const properties = ['manualScore', 'protected', 'expiresAt'].some((k) =>
          Object.hasOwn(item, k),
        )
          ? item
          : null
        if (properties)
          validateProperties(
            item.manualScore ?? null,
            item.protected === undefined ? false : item.protected,
            item.expiresAt ?? null,
          )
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
          properties,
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

  exportEntries({ includeDeleted = false, includeArchived = false } = {}) {
    return this.db.exportAll(includeDeleted, includeArchived).map((row) => ({
      scope:
        row.layer === 'global'
          ? { layer: 'global' }
          : row.layer === 'project'
            ? { layer: 'project', projectKey: row.project_key, projectName: row.project_name }
            : { layer: 'bot', botId: row.bot_id, botName: row.bot_name },
      deletedAt: row.deleted_at ?? null,
      archivedAt: row.archived_at,
      archiveReason: row.archive_reason,
      cleanedAt: row.cleaned_at,
      protected: !!row.is_protected,
      manualScore: row.manual_score,
      expiresAt: row.expires_at,
      version: Number(row.version),
      ...this.toKettuEntry(row),
    }))
  }
}
