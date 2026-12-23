import { installAI } from './ai-schema.mjs'
import { priorityHint, importance, combinedScore } from './rules.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildEmbeddingText, decodeVector, encodeVector } from './embeddings.mjs'

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g

/**
 * Produces CJK bigram shadow tokens so SQLite FTS5 unicode61 matches Chinese substrings
 * cleanly alongside standard English/identifier tokens.
 */
export function buildCjkTokens(text) {
  if (!text || typeof text !== 'string') return ''
  const tokens = []
  const matches = text.match(CJK_RUN_RE)
  if (!matches) return ''
  for (const run of matches) {
    const chars = Array.from(run)
    if (chars.length === 1) {
      tokens.push(chars[0])
      continue
    }
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.push(chars[i] + chars[i + 1])
    }
  }
  return tokens.join(' ')
}

/**
 * Builds an FTS5 MATCH expression combining alphanumeric words and CJK bigrams.
 * Uses OR across terms so BM25 naturally ranks documents matching more terms highest.
 */
export function buildFtsQuery(query) {
  if (!query || typeof query !== 'string') return ''
  const trimmed = query.trim()
  if (!trimmed) return ''

  const terms = []
  const seen = new Set()
  const add = (tok) => {
    const clean = tok.replace(/"/g, '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    terms.push(`"${clean}"`)
  }

  // Extract ASCII / alphanumeric / code-like words (preserving hyphens/underscores inside quotes)
  const asciiMatches = trimmed.match(/[A-Za-z0-9][A-Za-z0-9._:/-]*/g)
  if (asciiMatches) {
    for (const word of asciiMatches) {
      add(word)
      // Also split compound identifiers like git-grep or sample_project for recall
      for (const part of word.split(/[._:/-]+/)) {
        if (part.length >= 2) add(part)
      }
    }
  }

  // Extract CJK bigrams (or single CJK char)
  const cjkRuns = trimmed.match(CJK_RUN_RE)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run)
      if (chars.length === 1) {
        add(chars[0])
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          add(chars[i] + chars[i + 1])
        }
      }
    }
  }

  if (terms.length === 0) return ''
  return terms.slice(0, 24).join(' OR ')
}

export function scopeKeyOf(scope) {
  if (scope.layer === 'global') return 'global'
  if (scope.layer === 'project') return `project:${scope.projectKey}`
  if (scope.layer === 'bot') return `bot:${scope.botId}`
  throw new Error(`Invalid scope layer: ${String(scope?.layer)}`)
}

function scopeWhere(filter, alias = '') {
  if (typeof filter === 'string') {
    return { sql: `${alias}scope_key = ?`, args: [filter] }
  }
  if (filter && typeof filter === 'object') {
    if (filter.scopeKey) return { sql: `${alias}scope_key = ?`, args: [filter.scopeKey] }
    if (filter.layer) return { sql: `${alias}layer = ?`, args: [filter.layer] }
  }
  return { sql: '1 = 1', args: [] }
}

export class MemoryDatabase {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    // SQLite lower() handles ASCII only. Match the active search's Unicode conversion.
    this.db.function('khm_lower', { deterministic: true }, (text) => text.toLowerCase())
    this.db.function('combined_score', { deterministic: true }, combinedScore)
    this.db.function(
      'session_score',
      { deterministic: true },
      (priority_hint, updated_at, now) => importance({ priority_hint, updated_at }, now).score,
    )
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS memories (
        pk              INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key       TEXT NOT NULL,
        layer           TEXT NOT NULL,
        project_key     TEXT,
        project_name    TEXT,
        bot_id          TEXT,
        bot_name        TEXT,
        id              TEXT NOT NULL,
        title           TEXT NOT NULL,
        description     TEXT NOT NULL,
        body            TEXT NOT NULL,
        agent_id        TEXT,
        session_id      TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        deleted_at      INTEGER,
        version         INTEGER NOT NULL DEFAULT 1,
        embedding       BLOB,
        embedding_model TEXT,
        UNIQUE(scope_key, id)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_scope_active
        ON memories(scope_key, deleted_at, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_memories_layer_active
        ON memories(layer, deleted_at);

      CREATE INDEX IF NOT EXISTS idx_memories_deleted
        ON memories(deleted_at) WHERE deleted_at IS NOT NULL;

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        title,
        description,
        body,
        cjk_tokens,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS memory_revisions (
        rev_id      INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key   TEXT NOT NULL,
        memory_id   TEXT NOT NULL,
        version     INTEGER NOT NULL,
        title       TEXT NOT NULL,
        description TEXT NOT NULL,
        body        TEXT NOT NULL,
        agent_id    TEXT,
        session_id  TEXT,
        changed_at  INTEGER NOT NULL,
        change_type TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_revisions_lookup
        ON memory_revisions(scope_key, memory_id, rev_id DESC);

      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY,
        token_fp   TEXT NOT NULL,
        remember   INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_web_sessions_expires
        ON web_sessions(expires_at);
    `)
    this.transaction(() => {
      const version = this.db.prepare('PRAGMA user_version').get().user_version
      if (version > 2) throw new Error('Unsupported database version')
      if (version === 2) return
      // Legacy revisions use a reusable public ID. Only the latest incarnation
      // belongs to a surviving row. A fresh insert always starts at version 1.
      if (version === 0)
        this.db.exec(`
        ALTER TABLE memories ADD COLUMN trash_id TEXT;
        ALTER TABLE memories ADD COLUMN embedding_version INTEGER;
        UPDATE memories SET trash_id = lower(hex(randomblob(16))) WHERE deleted_at IS NOT NULL;
        CREATE UNIQUE INDEX idx_trash_id ON memories(trash_id) WHERE trash_id IS NOT NULL;
        UPDATE memories SET embedding = NULL, embedding_model = NULL WHERE embedding IS NOT NULL;
        ALTER TABLE memory_revisions ADD COLUMN memory_pk INTEGER REFERENCES memories(pk) ON DELETE CASCADE;
        UPDATE memory_revisions AS r SET memory_pk = (
          SELECT pk FROM memories WHERE scope_key = r.scope_key AND id = r.memory_id
        );
        DELETE FROM memory_revisions WHERE memory_pk IS NULL;
        DELETE FROM memories_fts WHERE rowid NOT IN (SELECT pk FROM memories WHERE deleted_at IS NULL);
        CREATE INDEX idx_revisions_pk ON memory_revisions(memory_pk, rev_id DESC);
        DELETE FROM memory_revisions AS r WHERE rev_id < (
          SELECT MAX(x.rev_id) FROM memory_revisions x
          WHERE x.memory_pk = r.memory_pk AND x.change_type = 'create' AND x.version = 1
        );
        PRAGMA user_version = 1;
      `)
      this.db.exec(`
        ALTER TABLE memories ADD COLUMN priority_hint TEXT NOT NULL DEFAULT 'normal';
        ALTER TABLE memories ADD COLUMN manual_score INTEGER CHECK(manual_score BETWEEN 0 AND 100);
        ALTER TABLE memories ADD COLUMN is_protected INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE memories ADD COLUMN expires_at INTEGER;
        ALTER TABLE memories ADD COLUMN archived_at INTEGER;
        ALTER TABLE memories ADD COLUMN archive_reason TEXT;
        ALTER TABLE memories ADD COLUMN merged_into INTEGER REFERENCES memories(pk) ON DELETE SET NULL;
        ALTER TABLE memories ADD COLUMN cleaned_at INTEGER;
        CREATE INDEX idx_archive ON memories(scope_key, archived_at, updated_at DESC) WHERE deleted_at IS NULL;
        CREATE INDEX idx_merged ON memories(merged_into) WHERE merged_into IS NOT NULL;
        CREATE TABLE organization (
          scope_key TEXT PRIMARY KEY, policy TEXT NOT NULL, revision INTEGER NOT NULL
        );
        CREATE TABLE dismissed_pairs (
          a INTEGER REFERENCES memories(pk) ON DELETE CASCADE,
          b INTEGER REFERENCES memories(pk) ON DELETE CASCADE,
          va INTEGER NOT NULL, vb INTEGER NOT NULL, PRIMARY KEY(a,b)
        );
        CREATE TABLE activity (
          seq INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
          memory_pk INTEGER REFERENCES memories(pk) ON DELETE CASCADE,
          related_pk INTEGER REFERENCES memories(pk) ON DELETE SET NULL
        );
        CREATE INDEX idx_activity_scope ON activity(scope_key, seq DESC);
        PRAGMA user_version = 2;
      `)
      const update = this.db.prepare('UPDATE memories SET priority_hint=? WHERE pk=?')
      const read = this.db.prepare(
        'SELECT pk,title,description,body FROM memories WHERE pk>? ORDER BY pk LIMIT 200',
      )
      let last = 0
      for (;;) {
        const page = read.all(last)
        if (!page.length) break
        for (const row of page) {
          update.run(priorityHint(row), row.pk)
          last = row.pk
        }
      }
    })
    this.clock = Date.now
    this.db.function('khm_now', () => this.recallTime ?? this.clock())
    this.transaction(() => installAI(this.db))
    // Derived, rebuildable vectors for built-in semantic search. Additive table, schema stays 2.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_vectors (
        pk      INTEGER PRIMARY KEY REFERENCES memories(pk) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        model   TEXT NOT NULL,
        hash    TEXT NOT NULL,
        vector  BLOB NOT NULL
      );
    `)
  }

  // Only wrap synchronous reads. One timestamp covers both sides of a scheduled
  // transition, including counts, ranking and page materialization.
  readAt(time, read) {
    const previous = this.recallTime
    this.recallTime = time
    try {
      return read()
    } finally {
      this.recallTime = previous
    }
  }

  // Only synchronous SQLite work belongs here. Never hold the lock over a network call.
  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.db.close()
  }

  upsertFts(pk, title, description, body) {
    this.db
      .prepare('UPDATE memories SET priority_hint=? WHERE pk=?')
      .run(priorityHint({ title, description, body }), pk)
    const cjkTokens = buildCjkTokens(`${title}\n${description}\n${body}`)
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(pk)
    this.db
      .prepare(
        'INSERT INTO memories_fts(rowid, title, description, body, cjk_tokens) VALUES (?, ?, ?, ?, ?)',
      )
      .run(pk, title, description, body, cjkTokens)
  }

  deleteFts(pk) {
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(pk)
  }

  recordRevision(row, changeType, changedAt, maxRevisions = 30) {
    this.db
      .prepare(
        `INSERT INTO memory_revisions
          (memory_pk, scope_key, memory_id, version, title, description, body, agent_id, session_id, changed_at, change_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.pk,
        row.scope_key,
        row.id,
        row.version,
        row.title,
        row.description,
        row.body,
        row.agent_id ?? null,
        row.session_id ?? null,
        changedAt,
        changeType,
      )

    this.db
      .prepare(
        `DELETE FROM memory_revisions
         WHERE memory_pk = ?
           AND rev_id NOT IN (
             SELECT rev_id FROM memory_revisions
             WHERE memory_pk = ?
             ORDER BY rev_id DESC
             LIMIT ?
           )`,
      )
      .run(row.pk, row.pk, maxRevisions)
  }

  getRow(scopeKey, id, includeDeleted = false) {
    const sql = includeDeleted
      ? 'SELECT * FROM memories WHERE scope_key = ? AND id = ?'
      : 'SELECT * FROM memories WHERE scope_key = ? AND id = ? AND deleted_at IS NULL AND archived_at IS NULL'
    return this.db.prepare(sql).get(scopeKey, id) ?? null
  }

  insertEntry({
    scope,
    id,
    title,
    description,
    body,
    agentId,
    sessionId,
    createdAt,
    updatedAt,
    embedding,
    embeddingModel,
    maxRevisions,
  }) {
    const scopeKey = scopeKeyOf(scope)
    const blob = encodeVector(embedding)

    const res = this.db
      .prepare(
        `INSERT INTO memories
          (scope_key, layer, project_key, project_name, bot_id, bot_name, id, title, description, body,
           agent_id, session_id, created_at, updated_at, deleted_at, version, embedding, embedding_model, embedding_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?)`,
      )
      .run(
        scopeKey,
        scope.layer,
        scope.layer === 'project' ? scope.projectKey : null,
        scope.layer === 'project' ? scope.projectName : null,
        scope.layer === 'bot' ? scope.botId : null,
        scope.layer === 'bot' ? scope.botName : null,
        id,
        title,
        description,
        body,
        agentId ?? null,
        sessionId ?? null,
        createdAt,
        updatedAt,
        blob,
        embeddingModel ?? null,
        blob ? 1 : null,
      )
    const pk = Number(res.lastInsertRowid)
    this.upsertFts(pk, title, description, body)
    const inserted = this.getRow(scopeKey, id, false)
    this.recordRevision(inserted, 'create', updatedAt, maxRevisions)
    return inserted
  }

  updateEntry({
    existing,
    scope,
    id,
    title,
    description,
    body,
    agentId,
    sessionId,
    updatedAt,
    embedding,
    embeddingModel,
    maxRevisions,
  }) {
    const scopeKey = scopeKeyOf(scope)
    const nextVersion = existing.version + 1
    const blob = encodeVector(embedding)

    this.db
      .prepare(
        `UPDATE memories
         SET project_name = COALESCE(?, project_name),
             bot_name = COALESCE(?, bot_name),
             title = ?, description = ?, body = ?,
             agent_id = ?, session_id = ?, updated_at = ?,
             version = ?, embedding = ?, embedding_model = ?, embedding_version = ?
         WHERE pk = ?`,
      )
      .run(
        scope.layer === 'project' ? scope.projectName : null,
        scope.layer === 'bot' ? scope.botName : null,
        title,
        description,
        body,
        agentId ?? existing.agent_id ?? null,
        sessionId ?? existing.session_id ?? null,
        updatedAt,
        nextVersion,
        blob,
        embeddingModel ?? null,
        blob ? nextVersion : null,
        existing.pk,
      )
    this.upsertFts(existing.pk, title, description, body)
    const updated = this.getRow(scopeKey, id, false)
    this.recordRevision(updated, 'update', updatedAt, maxRevisions)
    return updated
  }

  softDelete(scopeKey, id, deletedAt, maxRevisions) {
    const existing = this.getRow(scopeKey, id, false)
    if (!existing) return false

    this.recordRevision(existing, 'delete', deletedAt, maxRevisions)
    this.db
      .prepare(
        'UPDATE memories SET deleted_at = ?, trash_id = lower(hex(randomblob(16))) WHERE pk = ?',
      )
      .run(deletedAt, existing.pk)
    this.deleteFts(existing.pk)
    return true
  }

  restoreFromTrash(scopeKey, id, restoredAt, maxRevisions) {
    const existing = this.getRow(scopeKey, id, true)
    if (!existing || existing.deleted_at === null) return null

    const nextVersion = (existing.version ?? 1) + 1
    this.db
      .prepare(
        'UPDATE memories SET deleted_at = NULL, trash_id = NULL, updated_at = ?, is_protected = 1, expires_at = NULL, cleaned_at = NULL, embedding_version = CASE WHEN embedding_version = version THEN version + 1 END, version = ? WHERE pk = ?',
      )
      .run(restoredAt, nextVersion, existing.pk)
    this.upsertFts(existing.pk, existing.title, existing.description, existing.body)
    const restored = this.getRow(scopeKey, id, false)
    this.recordRevision(restored, 'restore', restoredAt, maxRevisions)
    return restored
  }

  findTrash(trashId) {
    return this.db
      .prepare('SELECT * FROM memories WHERE trash_id = ? AND deleted_at IS NOT NULL')
      .get(trashId)
  }

  purgeDeletedItem(scopeKey, id) {
    const existing = this.getRow(scopeKey, id, true)
    if (!existing || existing.deleted_at === null) return false
    this.deleteFts(existing.pk)
    this.db.prepare('DELETE FROM memories WHERE pk = ?').run(existing.pk)
    return true
  }

  purgeExpiredTrash(cutoffMs) {
    return this.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM memories_fts WHERE rowid IN
        (SELECT pk FROM memories WHERE deleted_at <= ? AND cleaned_at IS NULL)`,
        )
        .run(cutoffMs)
      return Number(
        this.db
          .prepare('DELETE FROM memories WHERE deleted_at <= ? AND cleaned_at IS NULL')
          .run(cutoffMs).changes,
      )
    })
  }

  listTrash(limit = 100, scopeKey = null, offset = 0) {
    if (scopeKey) {
      return this.db
        .prepare(
          `SELECT * FROM memories
           WHERE deleted_at IS NOT NULL AND scope_key = ?
           ORDER BY deleted_at DESC, pk DESC
           LIMIT ? OFFSET ?`,
        )
        .all(scopeKey, limit, offset)
    }
    return this.db
      .prepare(
        `SELECT * FROM memories
         WHERE deleted_at IS NOT NULL
         ORDER BY deleted_at DESC, pk DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset)
  }

  countTrash(scopeKey) {
    return this.db
      .prepare(
        `SELECT count(*) AS n FROM memories WHERE deleted_at IS NOT NULL
      AND (? IS NULL OR scope_key = ?)`,
      )
      .get(scopeKey, scopeKey).n
  }

  listRevisions(scopeKey, id, limit = 30) {
    return this.db
      .prepare(
        `SELECT rev_id, scope_key, memory_id, version, title, description, body,
                agent_id, session_id, changed_at, change_type
         FROM memory_revisions
         WHERE memory_pk = (SELECT pk FROM memories WHERE scope_key = ? AND id = ?)
         ORDER BY rev_id DESC
         LIMIT ?`,
      )
      .all(scopeKey, id, limit)
  }

  listActiveByScope(scopeFilter, offset = 0, limit = 50) {
    const where = scopeWhere(scopeFilter)
    const total = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM recalled WHERE ${where.sql} AND deleted_at IS NULL AND archived_at IS NULL`,
        )
        .get(...where.args)?.cnt ?? 0,
    )
    const rows = this.db
      .prepare(
        `SELECT pk, version, id, title, description, updated_at FROM recalled
         WHERE ${where.sql} AND deleted_at IS NULL AND archived_at IS NULL
         ORDER BY updated_at DESC, pk DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...where.args, limit, offset)
    return { rows, total }
  }

  *searchCandidates(scopeFilter, model, dimensions) {
    const where = scopeWhere(scopeFilter)
    const rows = this.db
      .prepare(
        `
      SELECT pk, version, id, title, description, body, updated_at, is_protected,
        EXISTS(SELECT 1 FROM ai_allowed a WHERE a.pk=recalled.pk AND a.version=recalled.version) AS allowed,
        CASE WHEN embedding_model = ? AND embedding_version = version
          AND length(embedding) = ? THEN embedding END AS vector
      FROM recalled WHERE ${where.sql} AND deleted_at IS NULL AND archived_at IS NULL
    `,
      )
      .iterate(model, dimensions * 4, ...where.args)
    for (const row of rows) {
      row.vector = decodeVector(row.vector)
      yield row
    }
  }

  *searchLocalCandidates(scopeFilter, model, dimensions) {
    const where = scopeWhere(scopeFilter, 'r.')
    const rows = this.db
      .prepare(
        `
      SELECT r.pk, r.version, r.id, r.title, r.description, r.body, r.updated_at, r.is_protected,
        1 AS allowed,
        CASE WHEN v.model = ? AND v.version = r.version AND length(v.vector) = ? THEN v.vector END AS vector
      FROM recalled r LEFT JOIN local_vectors v ON v.pk = r.pk
      WHERE ${where.sql} AND r.deleted_at IS NULL AND r.archived_at IS NULL
    `,
      )
      .iterate(model, dimensions * 4, ...where.args)
    for (const row of rows) {
      row.vector = decodeVector(row.vector)
      yield row
    }
  }

  searchFts(scopeFilter, query) {
    const expr = buildFtsQuery(query)
    if (!expr) return []
    const where = scopeWhere(scopeFilter, 'm.')
    return this.db
      .prepare(
        `
      SELECT m.pk, bm25(memories_fts, 4.0, 2.0, 1.0, 2.5) AS score
      FROM memories_fts f JOIN recalled m ON m.pk = f.rowid
      WHERE memories_fts MATCH ? AND ${where.sql} AND m.deleted_at IS NULL AND m.archived_at IS NULL
      ORDER BY score ASC, m.updated_at DESC, m.pk DESC
    `,
      )
      .all(expr, ...where.args)
  }

  activePage(scopeFilter, candidates) {
    if (!candidates.length) return []
    // CROSS JOIN keeps the small page outermost for indexed PK lookups.
    const where = scopeWhere(scopeFilter, 'm.')
    const ids = candidates.map(({ pk, version }) => [pk, version])
    return this.db
      .prepare(
        `
      SELECT m.* FROM json_each(?) AS page
      CROSS JOIN recalled m ON m.pk = json_extract(page.value, '$[0]')
        AND m.version = json_extract(page.value, '$[1]')
      WHERE ${where.sql} AND m.deleted_at IS NULL AND m.archived_at IS NULL
      ORDER BY page.key
    `,
      )
      .all(JSON.stringify(ids), ...where.args)
  }

  async rebuildVectors(embeddings) {
    if (!embeddings?.enabled) throw new Error('Configure an embedding provider first')
    const next = this.db.prepare(`SELECT pk, version, title, description, body
      FROM memories WHERE pk > ? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY pk LIMIT 1`)
    const save = this.db
      .prepare(`UPDATE memories SET embedding = ?, embedding_model = ?, embedding_version = version
      WHERE pk = ? AND version = ? AND deleted_at IS NULL AND archived_at IS NULL`)
    let updated = 0
    let skipped = 0
    let pk = 0
    for (;;) {
      const row = next.get(pk)
      if (!row) break
      pk = row.pk
      const vector = await embeddings.embed(buildEmbeddingText(row))
      if (vector && save.run(encodeVector(vector), embeddings.model, pk, row.version).changes)
        updated++
      else skipped++
    }
    return { updated, skipped }
  }

  countsByLayer(model = null, dimensions = null) {
    const rows = this.db
      .prepare(
        `SELECT layer, COUNT(*) AS cnt
         FROM memories
         WHERE deleted_at IS NULL AND archived_at IS NULL
         GROUP BY layer`,
      )
      .all()
    const counts = { global: 0, project: 0, bot: 0 }
    for (const r of rows) {
      if (r.layer in counts) counts[r.layer] = Number(r.cnt)
    }
    const trashCount = Number(
      this.db.prepare('SELECT COUNT(*) AS cnt FROM memories WHERE deleted_at IS NOT NULL').get()
        ?.cnt ?? 0,
    )
    const embeddedCount = Number(
      this.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM memories WHERE deleted_at IS NULL AND archived_at IS NULL AND embedding IS NOT NULL AND embedding_version = version AND embedding_model = ? AND (? IS NULL OR length(embedding) = ?)',
        )
        .get(model, dimensions, dimensions * 4)?.cnt ?? 0,
    )
    return { counts, trashCount, embeddedCount }
  }

  scopeKeys() {
    return this.db
      .prepare(
        'SELECT scope_key FROM memories UNION SELECT scope_key FROM organization ORDER BY scope_key',
      )
      .all()
      .map((row) => row.scope_key)
  }

  scopeDetails() {
    const rows = this.db
      .prepare(
        `SELECT scope_key, layer,
                MAX(project_key) AS project_key,
                (SELECT m2.project_name FROM memories m2
                 WHERE m2.scope_key = memories.scope_key AND m2.project_name IS NOT NULL
                 ORDER BY (m2.deleted_at IS NULL AND m2.archived_at IS NULL) DESC, m2.updated_at DESC, m2.pk DESC
                 LIMIT 1) AS project_name,
                MAX(bot_id) AS bot_id,
                (SELECT m2.bot_name FROM memories m2
                 WHERE m2.scope_key = memories.scope_key AND m2.bot_name IS NOT NULL
                 ORDER BY (m2.deleted_at IS NULL AND m2.archived_at IS NULL) DESC, m2.updated_at DESC, m2.pk DESC
                 LIMIT 1) AS bot_name,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND archived_at IS NULL) AS active_count,
                MAX(CASE WHEN deleted_at IS NULL AND archived_at IS NULL THEN updated_at END) AS last_updated_at
         FROM memories
         GROUP BY scope_key, layer`,
      )
      .all()
    const byKey = new Map()
    for (const row of rows) {
      byKey.set(row.scope_key, {
        scopeKey: row.scope_key,
        layer: row.layer,
        projectKey: row.project_key ?? null,
        projectName: row.project_name ?? null,
        botId: row.bot_id ?? null,
        botName: row.bot_name ?? null,
        activeCount: Number(row.active_count ?? 0),
        lastUpdatedAt: row.last_updated_at == null ? null : Number(row.last_updated_at),
      })
    }
    const order = { global: 0, project: 1, bot: 2 }
    const out = []
    for (const scopeKey of this.scopeKeys()) {
      const existing = byKey.get(scopeKey)
      if (existing) {
        out.push(existing)
        continue
      }
      if (scopeKey === 'global') {
        out.push({
          scopeKey,
          layer: 'global',
          projectKey: null,
          projectName: null,
          botId: null,
          botName: null,
          activeCount: 0,
          lastUpdatedAt: null,
        })
      } else if (scopeKey.startsWith('project:')) {
        const projectKey = scopeKey.slice('project:'.length)
        out.push({
          scopeKey,
          layer: 'project',
          projectKey,
          projectName: projectKey,
          botId: null,
          botName: null,
          activeCount: 0,
          lastUpdatedAt: null,
        })
      } else if (scopeKey.startsWith('bot:')) {
        const botId = scopeKey.slice('bot:'.length)
        out.push({
          scopeKey,
          layer: 'bot',
          projectKey: null,
          projectName: null,
          botId,
          botName: botId,
          activeCount: 0,
          lastUpdatedAt: null,
        })
      }
    }
    out.sort(
      (a, b) =>
        (order[a.layer] ?? 9) - (order[b.layer] ?? 9) ||
        b.activeCount - a.activeCount ||
        a.scopeKey.localeCompare(b.scopeKey),
    )
    return out
  }

  exportAll(includeDeleted = false, includeArchived = false) {
    return this.db
      .prepare(
        `SELECT * FROM memories WHERE (? OR deleted_at IS NULL)
      AND (? OR archived_at IS NULL) ORDER BY scope_key, updated_at DESC`,
      )
      .all(+includeDeleted, +includeArchived)
  }

  createWebSession({ tokenHash, tokenFp, remember = true, now = Date.now(), ttlMs }) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ? OR token_fp != ?').run(now, tokenFp)
      this.db
        .prepare(
          'INSERT OR REPLACE INTO web_sessions(token_hash, token_fp, remember, created_at, expires_at) VALUES(?, ?, ?, ?, ?)',
        )
        .run(tokenHash, tokenFp, remember ? 1 : 0, now, now + ttlMs)
      this.db
        .prepare(
          `DELETE FROM web_sessions WHERE token_hash IN (
            SELECT token_hash FROM web_sessions ORDER BY created_at DESC LIMIT -1 OFFSET 100
          )`,
        )
        .run()
    })
  }

  hasValidWebSession(tokenHash, tokenFp, now = Date.now()) {
    const row = this.db
      .prepare('SELECT token_fp, expires_at FROM web_sessions WHERE token_hash = ?')
      .get(tokenHash)
    if (!row) return false
    if (row.expires_at <= now || row.token_fp !== tokenFp) {
      this.db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(tokenHash)
      return false
    }
    return true
  }

  deleteWebSession(tokenHash) {
    if (!tokenHash) return
    this.db.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(tokenHash)
  }
}
