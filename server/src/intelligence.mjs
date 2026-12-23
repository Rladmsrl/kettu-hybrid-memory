import { createHash, randomUUID } from 'node:crypto'
import { Connections } from './connections.mjs'
import { Optimization } from './optimization.mjs'
import {
  ModelPool,
  ModelError,
  roles,
  chatRequest,
  probeState,
  probeQuestions,
  digest,
} from './models.mjs'
import {
  candidates,
  eligible,
  blockedText,
  excerpt,
  truncated,
  judgmentRequest,
  reportFor,
  verifyDraft,
} from './judgment.mjs'
import { encodeVector, buildEmbeddingText } from './embeddings.mjs'
import { Organizer, MemoryServiceError } from './organize.mjs'
import { combinedScore, importance, reference } from './rules.mjs'

const assert = (ok) => {
  if (!ok) throw new MemoryServiceError('invalid_params', 'Invalid AI parameters')
}
const check = (ok) => {
  if (!ok) throw new MemoryServiceError('conflict', 'Refresh and review this scope again', 409)
}
const SITE = '*'
const active = 'deleted_at IS NULL AND archived_at IS NULL'
const day = (time) => new Date(time).toISOString().slice(0, 10)
const tokens = (n) => (Number.isSafeInteger(n) && n > 0 && n < 1e8 ? n : 0)
// Approximate only. No network request, external tokenizer or persisted content.
function inputUnits(text) {
  let quarters = 0
  for (const ch of text) quarters += ch.codePointAt(0) <= 127 ? 1 : 4
  return Math.ceil(quarters / 4)
}
const probePair = { A: '示例项目从周三发布。', B: '示例项目改为周五发布。' }

export class Intelligence {
  constructor(service, fetchImpl) {
    this.service = service
    this.db = service.db
    this.sql = this.db.db
    this.now = service.now
    this.closed = false
    this.legacy = !!service.embeddings?.enabled
    this.hasAuth = !!service.config.apiToken
    this.requests = new Map()
    this.drafts = new Map()
    this.eligibilityCache = new Map()
    this.connections = new Connections(service.config)
    this.auto = new Optimization(this)
    this.options = {
      fetchImpl,
      now: this.now,
      charge: (_key, role, start) => {
        const result = this.sql
          .prepare(
            `INSERT INTO ai_usage(day,scope_key,role,calls) VALUES (?,?,?,1)
          ON CONFLICT(day,scope_key,role) DO UPDATE SET calls=calls+1 WHERE calls<?`,
          )
          .run(day(start), SITE, role, this.pool.status(role).limit)
        if (!result.changes) throw new ModelError('budget')
      },
      record: (_key, role, usage, failed, ms, start) => {
        if (this.closed) return
        const total = tokens(usage?.total_tokens)
        const out = usage?.output_tokens ?? usage?.completion_tokens
        const input = tokens(usage?.input_tokens ?? usage?.prompt_tokens ?? total - tokens(out))
        const output = tokens(out ?? total - input)
        this.sql
          .prepare(
            `UPDATE ai_usage SET input=input+?,output=output+?,failed=failed+?,ms=ms+?
          WHERE day=? AND scope_key=? AND role=?`,
          )
          .run(input, output, +failed, ms, day(start), SITE, role)
      },
    }
    this.pool = new ModelPool(this.connections.config(), this.options)
    this.restoreDimensions()
    this.reconcileEligibility()
  }

  // Prune grants, jobs, review reports and active derived automation whose sources are no longer
  // sendable (e.g. after a restart with rotated environment keys or stricter sensitivity rules),
  // while preserving explicit disabled=1 undo markers.
  reconcileEligibility() {
    const candidates = this.sql
      .prepare(
        `SELECT pk,version FROM memories WHERE pk IN (
          SELECT pk FROM ai_allowed
          UNION SELECT pk FROM ai_jobs
          UNION SELECT pk FROM ai_auto WHERE disabled=0
          UNION SELECT peer FROM ai_auto WHERE disabled=0
          UNION SELECT pk FROM ai_reports
        )`,
      )
      .all()
    if (!candidates.length) return
    const ineligible = []
    for (const row of candidates) {
      if (!this.eligibilityFor(row.pk, row.version).canSend) ineligible.push(row.pk)
    }
    if (!ineligible.length) return
    const removeGrant = this.sql.prepare('DELETE FROM ai_allowed WHERE pk=?')
    const removeJobs = this.sql.prepare('DELETE FROM ai_jobs WHERE pk=?')
    const removeReports = this.sql.prepare('DELETE FROM ai_reports WHERE pk=?')
    const removeAuto = this.sql.prepare('DELETE FROM ai_auto WHERE disabled=0 AND (pk=? OR peer=?)')
    for (const pk of ineligible) {
      removeGrant.run(pk)
      removeJobs.run(pk)
      removeReports.run(pk)
      removeAuto.run(pk, pk)
    }
  }

  vectorClearGen() {
    const row = this.sql.prepare("SELECT value FROM ai_meta WHERE key='vector_clear_gen'").get()
    return Number(row?.value) || 0
  }

  bumpVectorClearGen() {
    const next = this.vectorClearGen() + 1
    this.sql
      .prepare("INSERT OR REPLACE INTO ai_meta(key,value) VALUES('vector_clear_gen',?)")
      .run(String(next))
    return next
  }

  // Prevent the first response after a restart from silently mixing incompatible vectors.
  restoreDimensions() {
    const sample = this.sql
      .prepare(
        `SELECT length(embedding) AS bytes FROM memories
      WHERE embedding_model=? AND embedding_version=version AND embedding IS NOT NULL
      AND length(embedding) BETWEEN 4 AND 32768 AND length(embedding)%4=0 AND ${active}
      ORDER BY updated_at DESC, pk DESC LIMIT 1`,
      )
      .get(this.pool.vectorId)
    this.pool.dimensions = sample ? sample.bytes / 4 : null
  }

  authorization(selected) {
    const canonical = roles.filter((r) => selected.includes(r))
    const signature = this.pool.signature(canonical)
    // Prior grants were for suggestions and on-demand drafts, not unattended model calls.
    return canonical.some((r) => r === 'decision' || r === 'chat')
      ? digest(['automatic-context-v1', signature])
      : signature
  }

  policy(_key) {
    const raw = this.sql.prepare('SELECT * FROM ai_policy WHERE scope_key=?').get(SITE)
    const selected = raw ? JSON.parse(raw.roles) : []
    const configured = selected.filter((role) => this.pool.status(role).ready)
    const changed =
      !!raw &&
      (raw.signature !== this.authorization(selected) ||
        (selected.length > 0 && !selected.includes('embedding')))
    const enabled =
      this.hasAuth && !this.legacy && !changed && configured.includes('embedding')
        ? configured.filter(
            (role) =>
              role !== 'chat' || !selected.includes('decision') || configured.includes('decision'),
          )
        : []
    return {
      revision: raw?.revision ?? 0,
      selected,
      enabled,
      changed: !!changed,
      paused: !!raw?.paused,
    }
  }

  cancelAll() {
    for (const controller of this.requests.keys()) controller.abort()
    this.drafts.clear()
  }

  cancel(key) {
    for (const [id, v] of this.drafts) if (v.key === key) this.drafts.delete(id)
    for (const [controller, request] of this.requests) if (request.key === key) controller.abort()
  }

  close() {
    this.closed = true
    for (const controller of this.requests.keys()) controller.abort()
    this.drafts.clear()
  }

  async call(key, role, payload, timeout, revision, probe = false, validate = null) {
    const allowed = () => {
      const p = this.policy(key)
      return p.revision === revision && (probe || p.enabled.includes(role))
    }
    if (this.closed || !this.hasAuth || this.legacy || !allowed()) throw new ModelError('cancelled')
    const ctrl = new AbortController()
    this.requests.set(ctrl, { key, role })
    try {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeout)])
      const result = await this.pool.call(key, role, payload, signal, probe, validate)
      if (ctrl.signal.aborted || this.closed || !allowed()) throw new ModelError('cancelled')
      return result
    } finally {
      this.requests.delete(ctrl)
    }
  }

  containsKey(text) {
    return this.pool.config.secrets.some((secret) => text.includes(secret))
  }

  canSend(row) {
    return eligible(row) && !this.containsKey(buildEmbeddingText(row))
  }

  client(key) {
    if (this.legacy) return this.service.embeddings
    const p = this.policy(key)
    if (!p.enabled.includes('embedding')) return null
    const model = this.pool.vectorId
    const client = {
      enabled: true,
      model,
      dimensions: this.pool.dimensions,
      scoped: true,
      current: () =>
        this.policy(key).revision === p.revision &&
        this.policy(key).enabled.includes('rerank') &&
        this.pool.vectorId === model,
      allowed: (row) => this.allowed(row) && this.eligibilityFor(row.pk, row.version).canSend,
      rerank: p.enabled.includes('rerank')
        ? (query, rows, timeout) => {
            if (blockedText(query) || this.containsKey(query)) {
              client.rerankIssue = 'private'
              return null
            }
            if (rows[0].title.toLowerCase() === query.toLowerCase()) return null
            const slots = []
            rows.slice(0, 8).forEach((row, i) => {
              if (this.allowed(row, 'rerank') && this.canSend(row)) slots.push(i)
            })
            if (slots.length < 3) return null
            const documents = slots.map((i) => Array.from(excerpt(rows[i])).slice(0, 480).join(''))
            return this.call(
              key,
              'rerank',
              { query, documents, top_n: documents.length, return_documents: false },
              timeout,
              p.revision,
            ).then(
              (order) => ({ slots, order }),
              (err) => {
                client.rerankIssue = err.code || 'offline'
                return null
              },
            )
          }
        : null,
      embed: async (text, timeoutMs = 1200) => {
        if (blockedText(text) || this.containsKey(text)) {
          client.fallback = 'private'
          return null
        }
        const isSite = key === SITE
        if (!isSite) {
          const row = this.sql
            .prepare(`SELECT 1 FROM memories WHERE scope_key=? AND id=?`)
            .get(key, text)
          if (row) {
            client.fallback = 'exact'
            return null
          }
        }
        const dims = this.pool.dimensions
        const dimBytes = dims ? dims * 4 : null
        const hasEligibleIndexed = this.db.readAt(this.now(), () => {
          const stmt = isSite
            ? this.sql.prepare(
                `SELECT pk,version FROM recalled WHERE embedding_model=?
          AND embedding_version=version AND embedding IS NOT NULL
          AND length(embedding)>=4 AND length(embedding)%4=0
          AND (? IS NULL OR length(embedding)=?) AND is_protected=0
          AND EXISTS(SELECT 1 FROM ai_allowed a WHERE a.pk=recalled.pk AND a.version=recalled.version)`,
              )
            : this.sql.prepare(
                `SELECT pk,version FROM recalled WHERE scope_key=? AND embedding_model=?
          AND embedding_version=version AND embedding IS NOT NULL
          AND length(embedding)>=4 AND length(embedding)%4=0
          AND (? IS NULL OR length(embedding)=?) AND is_protected=0
          AND EXISTS(SELECT 1 FROM ai_allowed a WHERE a.pk=recalled.pk AND a.version=recalled.version)`,
              )
          const iter = isSite
            ? stmt.iterate(model, dims, dimBytes)
            : stmt.iterate(key, model, dims, dimBytes)
          for (const r of iter) {
            if (this.eligibilityFor(r.pk, r.version).canSend) return true
          }
          return false
        })
        if (!hasEligibleIndexed) {
          client.fallback = 'unindexed'
          return null
        }
        try {
          return await this.call(
            key,
            'embedding',
            { input: text },
            Math.min(timeoutMs ?? 1200, 1200),
            p.revision,
          )
        } catch (e) {
          client.fallback = e.code || 'offline'
          return null
        }
      },
    }
    return client
  }

  allowed(row, role = 'embedding') {
    const grant = this.sql
      .prepare('SELECT extras FROM ai_allowed WHERE pk=? AND version=?')
      .get(row.pk, row.version)
    return !!grant && (role === 'embedding' || JSON.parse(grant.extras).includes(role))
  }

  hasValidVector(row) {
    if (!row || row.embedding_model !== this.pool.vectorId || row.embedding_version !== row.version)
      return false
    const bytes =
      row.embedding_bytes != null
        ? Number(row.embedding_bytes)
        : row.embedding
          ? (row.embedding.byteLength ?? row.embedding.length ?? 0)
          : 0
    if (bytes < 4 || bytes % 4 !== 0) return false
    return this.pool.dimensions == null || bytes === this.pool.dimensions * 4
  }

  eligibilityFor(pk, version) {
    const hit = this.eligibilityCache.get(pk)
    if (hit && hit.version === version) return hit
    const row = this.sql
      .prepare(
        'SELECT title,description,body,is_protected,deleted_at,archived_at FROM memories WHERE pk=? AND version=?',
      )
      .get(pk, version)
    if (!row) {
      return { version, canSend: false, embedUnits: 0, excerptUnits: 0, chatEligible: false }
    }
    const ok = this.canSend(row)
    const entry = ok
      ? {
          version,
          canSend: true,
          embedUnits: inputUnits(buildEmbeddingText(row)),
          excerptUnits: inputUnits(excerpt(row)),
          chatEligible: !!row.body.trim() && !truncated(row),
        }
      : { version, canSend: false, embedUnits: 0, excerptUnits: 0, chatEligible: false }
    this.eligibilityCache.set(pk, entry)
    return entry
  }

  async warmEligibility() {
    const rows = this.sql
      .prepare(`SELECT pk,version FROM memories WHERE is_protected=0 AND ${active}`)
      .all()
    if (this.eligibilityCache.size > rows.length + 10000) {
      const live = new Set(rows.map((r) => r.pk))
      for (const pk of this.eligibilityCache.keys()) {
        if (!live.has(pk)) this.eligibilityCache.delete(pk)
      }
    }
    let scanned = 0
    for (const row of rows) {
      const hit = this.eligibilityCache.get(row.pk)
      if (hit && hit.version === row.version) continue
      this.eligibilityFor(row.pk, row.version)
      if (++scanned % 200 === 0) await new Promise((r) => setImmediate(r))
    }
  }

  needsJob(row, kind) {
    if (kind === 'chat') return !!row.body.trim() && !truncated(row)
    if (kind === 'embedding') return !this.hasValidVector(row)
    return kind === 'decision'
  }

  enqueue(row, policy = this.policy(row.scope_key)) {
    if (!policy.enabled.length || !this.canSend(row)) return
    this.sql
      .prepare('INSERT OR REPLACE INTO ai_allowed(pk,version,extras) VALUES(?,?,?)')
      .run(row.pk, row.version, JSON.stringify(policy.enabled.filter((r) => r !== 'embedding')))
    const insert = this.sql.prepare(`INSERT OR IGNORE INTO ai_jobs(pk,kind,version,revision,run_at)
      VALUES(?,?,?,?,?)`)
    for (const kind of policy.enabled) {
      if (!this.needsJob(row, kind)) continue
      insert.run(row.pk, kind, row.version, policy.revision, this.now())
    }
  }

  checkVerificationBudget(_key) {
    const verifier = this.pool.status('decision')
    if (verifier.retryMs) throw new ModelError('cooldown')
    const used = this.sql
      .prepare("SELECT calls FROM ai_usage WHERE day=? AND scope_key=? AND role='decision'")
      .get(day(this.now()), SITE)
    if (used?.calls >= verifier.limit) throw new ModelError('budget')
  }

  // Deliberately no external calls from SQL transactions, write requests or session startup.
  async tick() {
    if (this.closed || this.busy || !this.hasAuth || this.legacy) return false
    const sitePolicy = this.policy()
    if (sitePolicy.changed || !sitePolicy.enabled.length) return false
    const job = this.sql
      .prepare(
        `SELECT j.*,m.scope_key FROM ai_jobs j JOIN memories m ON m.pk=j.pk
      JOIN ai_policy a ON a.scope_key=? AND a.revision=j.revision
      WHERE a.paused=0 AND j.run_at<=?
        AND (j.kind<>'chat' OR NOT EXISTS (
          SELECT 1 FROM ai_jobs d WHERE d.pk=j.pk AND d.kind='decision' AND d.run_at IS NOT NULL))
        AND (j.kind<>'chat' OR NOT EXISTS (
          SELECT 1 FROM ai_verifications v JOIN ai_jobs w ON w.pk=v.pk AND w.kind=v.kind
          WHERE v.peer=j.pk AND v.pk<>j.pk AND w.run_at IS NOT NULL))
      ORDER BY j.run_at, j.kind='chat', j.kind='decision', j.pk LIMIT 1`,
      )
      .get(SITE, this.now())
    if (!job) return false
    const key = job.scope_key,
      args = [job.pk, job.kind, job.version, job.revision]
    const policy = this.policy(key)
    const del = () =>
      this.sql
        .prepare('DELETE FROM ai_jobs WHERE pk=? AND kind=? AND version=? AND revision=?')
        .run(...args)
    const get = () =>
      this.sql
        .prepare(`SELECT * FROM memories WHERE pk=? AND version=? AND scope_key=? AND ${active}`)
        .get(job.pk, job.version, key)
    const row = get()
    if (!this.canSend(row) || !this.allowed(row, job.kind)) {
      del()
      return true
    }
    if (!policy.enabled.includes(job.kind)) {
      this.sql
        .prepare('UPDATE ai_jobs SET run_at=?,issue=? WHERE pk=? AND kind=?')
        .run(this.now() + 60000, 'unconfigured', job.pk, job.kind)
      return true
    }
    this.busy = true
    try {
      if (job.kind === 'embedding') {
        const vector = await this.call(
          key,
          'embedding',
          { input: buildEmbeddingText(row) },
          3500,
          job.revision,
        )
        if (!this.closed && eligible(get()) && this.policy(key).revision === job.revision) {
          this.sql
            .prepare(
              `UPDATE memories SET embedding=?,embedding_version=version,embedding_model=?
            WHERE pk=? AND version=?`,
            )
            .run(encodeVector(vector), this.pool.vectorId, job.pk, job.version)
        }
      } else if (job.kind === 'chat') {
        const verify = policy.enabled.includes('decision') && this.allowed(row, 'decision')
        if ((await this.auto.summarize(row, job, verify)) === false) return false
      } else {
        const org = new Organizer(this.service, key)
        const cancelled = () => {
          if (this.closed) return true
          const current = this.policy(key)
          return (
            current.paused ||
            current.revision !== job.revision ||
            !current.enabled.includes('decision')
          )
        }
        const matches = await candidates(
          this.db,
          row,
          policy.enabled.includes('embedding') ? this.pool.vectorId : null,
          org.dismissed(),
          (other) => this.canSend(other) && this.allowed(other, 'decision'),
          cancelled,
        )
        if (!matches || cancelled() || !this.canSend(get()) || !this.allowed(row)) return false
        // The user may have protected, deleted, edited or dismissed a candidate during a yield.
        const ignored = org.dismissed()
        const peers = matches.filter(({ row: peer }) => {
          const current = this.db.getRow(key, peer.id)
          return (
            current?.pk === peer.pk &&
            current.version === peer.version &&
            this.allowed(current, 'decision') &&
            this.canSend(current) &&
            !ignored.has(Math.min(peer.pk, row.pk) + ':' + Math.max(peer.pk, row.pk))
          )
        })
        const answers = await this.call(
          key,
          'decision',
          judgmentRequest(row, peers),
          5500,
          job.revision,
        )
        if (cancelled()) return false
        if (this.canSend(get()) && this.allowed(row, 'decision')) {
          const report = reportFor(row, peers, answers)
          this.db.transaction(() => {
            this.sql
              .prepare('INSERT OR REPLACE INTO ai_reports(pk,version,report,at) VALUES(?,?,?,?)')
              .run(job.pk, job.version, JSON.stringify(report), this.now())
            this.auto.decide(row, report)
          })
        }
      }
      if (!this.closed) del()
    } catch (e) {
      if (this.closed) return false
      const issue = e instanceof ModelError ? e.code : 'failed'
      const now = this.now()
      const wait = Math.max(
        this.pool.status(job.kind).retryMs,
        job.kind === 'chat' && policy.enabled.includes('decision') && this.allowed(row, 'decision')
          ? this.pool.status('decision').retryMs
          : 0,
      )
      if (job.kind === 'chat' && issue === 'unsupported') {
        this.sql
          .prepare(
            'UPDATE ai_jobs SET run_at=NULL,issue=? WHERE pk=? AND kind=? AND version=? AND revision=?',
          )
          .run(issue, ...args)
        return true
      }
      const deferred = ['budget', 'cooldown', 'busy'].includes(issue)
      const next =
        issue === 'budget'
          ? Date.parse(day(now)) + 86400000
          : deferred
            ? now + Math.max(wait, 5000)
            : job.attempts >= 4
              ? null
              : now + Math.max(wait, 5000 * 2 ** job.attempts)
      this.sql
        .prepare(
          `UPDATE ai_jobs SET attempts=attempts+?,run_at=?,issue=?
        WHERE pk=? AND kind=? AND version=? AND revision=?`,
        )
        .run(deferred ? 0 : 1, next, issue, ...args)
    } finally {
      this.busy = false
    }
    return true
  }

  // Count work across all scopes the same way as configure(backfill) without granting access,
  // reading vector blobs, or returning any source strings to the browser.
  backfillEstimate() {
    const p = this.policy()
    const embEnabled = p.enabled.includes('embedding')
    const cached = this.auto.cachedJobs()
    const result = {
      eligible: 0,
      sensitive: 0,
      embedding: 0,
      unindexed: 0,
      waiting: 0,
      pending: 0,
      waitingEmbedding: 0,
      waitingEmbeddingInput: 0,
      reusable: 0,
      chat: 0,
      embeddingInput: 0,
      decisionInput: 0,
      chatInput: 0,
      saved: {
        decision: { calls: 0, input: 0 },
        chat: { calls: 0, input: 0 },
        verified: { calls: 0, input: 0 },
      },
    }
    const rows = this.sql.prepare(
      `SELECT pk,version,embedding_model,embedding_version,length(embedding) AS embedding_bytes,
        EXISTS(SELECT 1 FROM ai_allowed a WHERE a.pk=memories.pk AND a.version=memories.version) AS has_grant,
        EXISTS(SELECT 1 FROM ai_jobs j WHERE j.pk=memories.pk AND j.kind='embedding'
          AND j.version=memories.version AND j.revision=? AND j.run_at IS NOT NULL) AS queued
      FROM memories WHERE is_protected=0 AND ${active}`,
    )
    for (const row of rows.iterate(p.revision)) {
      const info = this.eligibilityFor(row.pk, row.version)
      if (!info.canSend) {
        result.sensitive++
        continue
      }
      result.eligible++
      result.decisionInput += info.excerptUnits
      for (const role of ['decision', 'chat', 'verified']) {
        if (!cached[role].has(row.pk) || (role !== 'decision' && !info.chatEligible)) continue
        result.saved[role].calls++
        result.saved[role].input += info.excerptUnits
      }
      const needsVec = !this.hasValidVector(row)
      const hasGrant = embEnabled && Boolean(row.has_grant)
      if (needsVec) {
        result.embedding++
        result.embeddingInput += info.embedUnits
      }
      if (!hasGrant || needsVec) {
        result.unindexed++
        if (embEnabled && row.queued && needsVec) {
          result.pending++
        } else {
          result.waiting++
          if (needsVec) {
            result.waitingEmbedding++
            result.waitingEmbeddingInput += info.embedUnits
          } else {
            result.reusable++
          }
        }
      }
      if (info.chatEligible) {
        result.chat++
        result.chatInput += info.excerptUnits
      }
    }
    return result
  }

  status(key, opts = false) {
    const estimate = typeof opts === 'boolean' ? opts : opts?.estimate === true
    const light = typeof opts === 'object' && opts?.light === true
    const p = this.policy()
    const baseCounts = this.sql
      .prepare(
        `SELECT count(*) AS total,
      count(*) FILTER(WHERE is_protected=1) AS protected
      FROM memories WHERE ${active}`,
      )
      .get()
    const embEnabled = p.enabled.includes('embedding')
    let indexed = 0
    let sensitive = 0
    let unindexed = 0
    let unindexedPending = 0
    let unindexedFailed = 0
    const activeRows = embEnabled
      ? this.sql
          .prepare(
            `SELECT pk,version,embedding_model,embedding_version,length(embedding) AS embedding_bytes,
          EXISTS(SELECT 1 FROM ai_allowed a WHERE a.pk=memories.pk AND a.version=memories.version) AS has_grant,
          EXISTS(SELECT 1 FROM ai_jobs j WHERE j.pk=memories.pk AND j.kind='embedding'
            AND j.version=memories.version AND j.revision=? AND j.run_at IS NOT NULL) AS queued,
          EXISTS(SELECT 1 FROM ai_jobs j WHERE j.pk=memories.pk AND j.kind='embedding'
            AND j.version=memories.version AND j.revision=? AND j.run_at IS NULL) AS failed
        FROM memories WHERE is_protected=0 AND ${active}`,
          )
          .iterate(p.revision, p.revision)
      : this.sql
          .prepare(
            `SELECT pk,version,0 AS has_grant,0 AS queued,0 AS failed
        FROM memories WHERE is_protected=0 AND ${active}`,
          )
          .iterate()
    for (const row of activeRows) {
      if (!this.eligibilityFor(row.pk, row.version).canSend) {
        sensitive++
        continue
      }
      const hasVec = embEnabled && this.hasValidVector(row)
      if (embEnabled && row.has_grant && hasVec) {
        indexed++
        continue
      }
      unindexed++
      if (embEnabled && row.queued && !hasVec) unindexedPending++
      else if (embEnabled && row.failed) unindexedFailed++
    }
    const counts = {
      total: baseCounts.total,
      indexed,
      protected: baseCounts.protected,
      sensitive,
      skipped: baseCounts.protected + sensitive,
      unindexed,
      unindexedPending,
      unindexedFailed,
      unindexedWaiting: Math.max(0, unindexed - unindexedPending),
    }
    const queue = this.sql
      .prepare(
        `SELECT count(*) FILTER(WHERE run_at IS NOT NULL) AS pending,
       count(*) FILTER(WHERE run_at IS NULL) AS failed,
       count(*) FILTER(WHERE issue IS NOT NULL AND run_at IS NOT NULL) AS retrying
       FROM ai_jobs`,
      )
      .get()
    const usage = this.sql
      .prepare('SELECT role,calls,failed,input,output,ms FROM ai_usage WHERE day=? AND scope_key=?')
      .all(day(this.now()), SITE)
    const models = roles.map((r) => ({
      ...this.pool.status(r),
      ...this.connections.view(r, this.pool.config),
    }))
    let proof = null
    if (!light) {
      // A count, max PK and version sum can be identical for two different backfill sets.
      const inventory = createHash('sha256')
      for (const row of this.sql
        .prepare(`SELECT pk,version,is_protected FROM memories WHERE ${active} ORDER BY pk`)
        .iterate())
        inventory.update(JSON.stringify([row.pk, row.version, row.is_protected]))
      const failedEmbeddings = this.sql
        .prepare("SELECT pk,version FROM ai_jobs WHERE kind='embedding' AND run_at IS NULL ORDER BY pk")
        .all()
        .map((r) => [r.pk, r.version])
      proof = digest([
        SITE,
        p.revision,
        Number(p.paused),
        this.vectorClearGen(),
        this.pool.dimensions,
        failedEmbeddings,
        this.pool.signature(roles),
        this.connections.revision,
        inventory.digest('hex'),
      ])
    }
    const changes = light
      ? []
      : this.sql
          .prepare(
            `SELECT c.id,c.effective,a.id AS priorId,b.id AS latestId,a.title AS prior,b.title AS latest
      FROM ai_changes c JOIN memories a ON a.pk=c.prior JOIN memories b ON b.pk=c.latest
      WHERE a.scope_key=? AND b.scope_key=? ORDER BY c.id DESC`,
          )
          .all(key, key)
    const notes = light
      ? []
      : this.sql
          .prepare(
            'SELECT m.id,m.pk,m.title,m.version FROM ai_notes n JOIN memories m ON n.pk=m.pk WHERE m.scope_key=?',
          )
          .all(key)
    const scores = light
      ? []
      : this.sql
          .prepare(
            'SELECT m.id,m.pk,m.title,m.version,s.value FROM ai_scores s JOIN memories m ON s.pk=m.pk WHERE m.scope_key=?',
          )
          .all(key)
    const vectors = this.sql
      .prepare("SELECT count(*) AS n FROM memories WHERE embedding_model LIKE 'khm:%'")
      .get().n
    const totalAutomatic = this.sql
      .prepare('SELECT count(*) AS n FROM active_auto')
      .get().n
    const hasScopedHistory = light
      ? false
      : Boolean(
          totalAutomatic > 0 ||
            changes.length ||
            notes.length ||
            scores.length ||
            this.sql
              .prepare(
                `SELECT EXISTS(SELECT 1 FROM ai_changes c JOIN memories a ON a.pk=c.prior JOIN memories b ON b.pk=c.latest WHERE a.scope_key=b.scope_key)
                 OR EXISTS(SELECT 1 FROM ai_notes n JOIN memories m ON n.pk=m.pk)
                 OR EXISTS(SELECT 1 FROM ai_scores s JOIN memories m ON s.pk=m.pk) AS ok`,
              )
              .get().ok,
        )
    return {
      ...(estimate ? { backfillEstimate: this.backfillEstimate() } : {}),
      automatic: this.sql
        .prepare(
          'SELECT count(*) AS n FROM active_auto a JOIN memories m ON m.pk=a.pk WHERE m.scope_key=?',
        )
        .get(key).n,
      totalAutomatic,
      pausedAutomatic: this.sql
        .prepare('SELECT count(*) AS n FROM ai_auto WHERE disabled=0 AND paused_for IS NOT NULL')
        .get().n,
      hasScopedHistory,
      notes,
      scores,
      vectors,
      policy: p,
      legacy: this.legacy,
      ...(this.service.local ? { localSemantic: this.service.local.summary() } : {}),
      hasAuth: this.hasAuth,
      counts,
      queue,
      models,
      connectionRevision: this.connections.revision,
      configLocked: !!this.connections.locked,
      changes,
      usage,
      limit: this.pool.config.limit,
      ...(proof ? { proof } : {}),
    }
  }

  requireSiteWide(payload) {
    if (payload?.siteWide !== true)
      throw new MemoryServiceError('conflict', 'Reload dashboard to confirm site-wide action', 409)
  }

  configure(key, payload) {
    this.requireSiteWide(payload)
    const selected = payload.roles
    assert(
      Array.isArray(selected) &&
        selected.length <= roles.length &&
        new Set(selected).size === selected.length,
    )
    assert(selected.every((role) => roles.includes(role) && this.pool.status(role).ready))
    assert(!selected.length || selected.includes('embedding'))
    assert(!selected.length || (this.hasAuth && !this.legacy))
    assert(payload.backfill === undefined || typeof payload.backfill === 'boolean')
    assert(payload.restoreCached === undefined || typeof payload.restoreCached === 'boolean')
    assert(!(payload.restoreCached && payload.backfill))
    assert(selected.length || (!payload.backfill && !payload.restoreCached))
    const changed = this.db.transaction(() => {
      const previous = this.status(key)
      check(previous.policy.revision === payload.revision)
      if (selected.length) check(previous.proof === payload.proof)
      if (
        !payload.backfill &&
        !payload.restoreCached &&
        !previous.policy.changed &&
        selected.length === previous.policy.selected.length &&
        selected.every((role) => previous.policy.selected.includes(role))
      )
        return false
      const revision = previous.policy.revision + 1
      this.sql
        .prepare(
          `INSERT OR REPLACE INTO ai_policy(scope_key,revision,roles,signature,paused)
        VALUES(?,?,?,?,?)`,
        )
        .run(
          SITE,
          revision,
          JSON.stringify(selected),
          this.authorization(selected),
          Number(!!selected.length && previous.policy.paused),
        )
      const reset = !selected.length || previous.policy.changed || payload.backfill
      this.auto.suspend(selected, previous.policy.changed)
      if (reset) {
        this.sql.prepare('DELETE FROM ai_allowed').run()
        this.sql.prepare('DELETE FROM ai_jobs').run()
      } else {
        // Keep existing vector grants, never extend them to a newly selected provider.
        const list = JSON.stringify(selected)
        this.sql
          .prepare(
            `UPDATE ai_allowed SET extras=(SELECT json_group_array(value)
          FROM json_each(ai_allowed.extras) WHERE value IN (SELECT value FROM json_each(?)))`,
          )
          .run(list)
        this.sql
          .prepare('DELETE FROM ai_jobs WHERE kind NOT IN (SELECT value FROM json_each(?))')
          .run(list)
        this.sql.prepare('UPDATE ai_jobs SET revision=?').run(revision)
      }
      if (reset || !selected.includes('decision')) this.sql.prepare('DELETE FROM ai_reports').run()
      if (payload.restoreCached) {
        // A cached vector can participate in a local similarity comparison. Do
        // not extend historical Rerank, Decision or Chat grants or enqueue work.
        const grant = this.sql.prepare(
          "INSERT OR IGNORE INTO ai_allowed(pk,version,extras) VALUES(?,?,'[]')",
        )
        for (const row of this.sql.prepare(
          `SELECT pk,version,embedding_model,embedding_version,length(embedding) AS embedding_bytes
           FROM memories WHERE is_protected=0 AND ${active}`,
        ).iterate()) {
          if (this.hasValidVector(row) && this.eligibilityFor(row.pk, row.version).canSend)
            grant.run(row.pk, row.version)
        }
        this.auto.resume(selected, { localOnly: true })
      } else if (payload.backfill) {
        const cfg = this.policy()
        const results = this.auto.reusable()
        const cached = this.auto.cachedJobs(results)
        const summaries = cfg.enabled.includes('decision') ? cached.verified : cached.chat
        for (const row of this.sql
          .prepare(
            `SELECT pk,scope_key,version,embedding_model,embedding_version,length(embedding) AS embedding_bytes
          FROM memories WHERE is_protected=0 AND ${active}`,
          )
          .iterate()) {
          const info = this.eligibilityFor(row.pk, row.version)
          if (!info.canSend) continue
          this.sql
            .prepare('INSERT OR REPLACE INTO ai_allowed(pk,version,extras) VALUES(?,?,?)')
            .run(row.pk, row.version, JSON.stringify(cfg.enabled.filter((r) => r !== 'embedding')))
          const insert = this.sql.prepare(
            'INSERT OR IGNORE INTO ai_jobs(pk,kind,version,revision,run_at) VALUES(?,?,?,?,?)',
          )
          for (const kind of cfg.enabled) {
            const needed =
              kind === 'embedding'
                ? !this.hasValidVector(row)
                : kind === 'chat'
                  ? info.chatEligible && !summaries.has(row.pk)
                  : kind === 'decision' && !cached.decision.has(row.pk)
            if (needed) insert.run(row.pk, kind, row.version, cfg.revision, this.now())
          }
        }
        this.auto.resume(cfg.enabled, { results })
      }
      return true
    })
    if (changed) this.cancelAll()
    return this.status(key)
  }

  // One-click vector backfill across all scopes without expanding or resetting optional AI roles.
  backfillVectors(key, payload) {
    this.requireSiteWide(payload)
    assert(this.hasAuth && !this.legacy)
    assert(this.pool.status('embedding').ready)
    return this.db.transaction(() => {
      const previous = this.status(key)
      check(previous.policy.revision === payload.revision)
      check(previous.proof === payload.proof)
      check(previous.policy.enabled.includes('embedding') && !previous.policy.changed)
      const insertGrant = this.sql.prepare(
        "INSERT OR IGNORE INTO ai_allowed(pk,version,extras) VALUES(?,?,'[]')",
      )
      const upsertJob = this.sql.prepare(
        `INSERT INTO ai_jobs(pk,kind,version,revision,run_at,attempts,issue)
         VALUES(?,'embedding',?,?,?,0,NULL)
         ON CONFLICT(pk,kind) DO UPDATE SET
           version=excluded.version,revision=excluded.revision,run_at=excluded.run_at,attempts=0,issue=NULL
         WHERE ai_jobs.run_at IS NULL OR ai_jobs.version<>excluded.version OR ai_jobs.revision<>excluded.revision`,
      )
      let granted = 0,
        queued = 0,
        reused = 0,
        alreadyPending = 0
      const now = this.now()
      for (const row of this.sql
        .prepare(
          `SELECT pk,version,embedding_model,embedding_version,length(embedding) AS embedding_bytes
        FROM memories WHERE is_protected=0 AND ${active}`,
        )
        .iterate()) {
        if (!this.eligibilityFor(row.pk, row.version).canSend) continue
        const hasGrant = this.allowed(row, 'embedding')
        const needsVec = !this.hasValidVector(row)
        if (hasGrant && !needsVec) continue
        if (!hasGrant && insertGrant.run(row.pk, row.version).changes) granted++
        if (needsVec) {
          if (upsertJob.run(row.pk, row.version, previous.policy.revision, now).changes) queued++
          else alreadyPending++
        } else reused++
      }
      return { ok: true, granted, queued, reused, alreadyPending }
    })
  }

  review(key, { offset = 0, limit = 20 }) {
    assert(
      Number.isSafeInteger(offset) &&
        offset >= 0 &&
        Number.isInteger(limit) &&
        limit > 0 &&
        limit <= 50,
    )
    if (!this.policy(key).enabled.includes('decision')) return { items: [], total: 0 }
    const ignored = new Organizer(this.service, key).dismissed()
    const occupied = new Set(
      this.sql
        .prepare(
          `SELECT m.pk FROM memories m JOIN ai_changes c ON m.pk=c.prior OR m.pk=c.latest WHERE m.scope_key=?`,
        )
        .all(key)
        .map((r) => r.pk),
    )
    const query = ` FROM ai_reports r JOIN memories m ON r.pk=m.pk AND r.version=m.version
        WHERE m.scope_key=? AND ${active} AND m.is_protected=0`
    const total = this.sql.prepare('SELECT COUNT(*) AS n' + query).get(key).n
    const items = this.sql
      .prepare(
        'SELECT m.*,r.report,r.at' + query + ' ORDER BY r.at DESC,m.pk DESC LIMIT ? OFFSET ?',
      )
      .all(key, limit, offset)
      .map((row) => {
        const { importance: rating, time, pairs } = JSON.parse(row.report)
        const score = importance(row, this.now())
        const suggested = combinedScore(score.score, rating.score)
        const adopted = this.sql
          .prepare('SELECT value FROM ai_scores WHERE pk=? AND version=?')
          .get(row.pk, row.version)
        const live = pairs.flatMap((pair) => {
          const other = this.db.getRow(key, pair.ref.id)
          if (
            !this.canSend(other) ||
            !this.allowed(other, 'decision') ||
            other.pk !== pair.ref.pk ||
            other.version !== pair.ref.version ||
            ignored.has(Math.min(other.pk, row.pk) + ':' + Math.max(other.pk, row.pk))
          )
            return []
          return [
            {
              ...pair,
              canDraft: this.allowed(row, 'chat') && this.allowed(other, 'chat'),
              scheduled: occupied.has(other.pk) || occupied.has(row.pk),
              title: other.title,
              excerpt: excerpt(other),
              truncated: truncated(other),
            },
          ]
        })
        return {
          ref: reference(row),
          title: row.title,
          excerpt: excerpt(row),
          truncated: truncated(row),
          pairs: live,
          time,
          rating,
          manual: row.manual_score !== null,
          rule: score.score,
          suggested,
          adopted: adopted?.value ?? null,
          automatic:
            this.sql
              .prepare(
                "SELECT combined_score(?,json_extract(detail,'$.rating')) AS value FROM active_auto WHERE pk=? AND kind='score'",
              )
              .get(score.score, row.pk)?.value ?? null,
          at: row.at,
        }
      })
    return { items, total }
  }

  sources(key, payload) {
    const policy = this.policy(key)
    check(policy.enabled.includes('chat') && payload.revision === policy.revision)
    const query = payload.query ?? ''
    assert(typeof query === 'string' && query.length <= 200)
    const items = []
    for (const row of this.sql
      .prepare(
        `SELECT m.* FROM memories m JOIN ai_allowed a
      ON m.pk=a.pk AND m.version=a.version WHERE m.scope_key=? AND ${active} AND m.is_protected=0
      AND EXISTS (SELECT 1 FROM json_each(a.extras) WHERE value='chat') ORDER BY m.updated_at DESC,m.pk DESC`,
      )
      .iterate(key)) {
      if (
        !this.canSend(row) ||
        truncated(row) ||
        !buildEmbeddingText(row).toLowerCase().includes(query.trim().toLowerCase())
      )
        continue
      if (policy.enabled.includes('decision') && !this.allowed(row, 'decision')) continue
      items.push({ ref: reference(row), title: row.title, excerpt: excerpt(row) })
      if (items.length === 50) break
    }
    return { items }
  }

  pair(key, payload, role = 'decision') {
    const org = new Organizer(this.service, key)
    const first = org.row(payload.ref),
      second = org.row(payload.peer)
    check(first.pk !== second.pk && this.canSend(first) && this.canSend(second))
    check(this.allowed(first, role) && this.allowed(second, role))
    check(!org.dismissed().has(Math.min(first.pk, second.pk) + ':' + Math.max(first.pk, second.pk)))
    return [first, second]
  }

  async draft(key, payload) {
    const p = this.policy(key)
    check(p.enabled.includes('chat') && payload.revision === p.revision)
    const [a, b] = this.pair(key, payload, 'chat')
    const verifyWithDecision = p.enabled.includes('decision')
    if (verifyWithDecision) this.pair(key, payload)
    if (truncated(a) || truncated(b)) throw new ModelError('truncated')
    const state = { A: excerpt(a), B: excerpt(b) }
    const { draft, verify } = await this.call(
      key,
      'chat',
      chatRequest(state),
      8500,
      p.revision,
      false,
      (draft) => ({
        draft,
        verify: verifyDraft(state, draft, (v) => blockedText(v) || this.containsKey(v)),
      }),
    )
    this.pair(key, payload, 'chat')
    if (!verifyWithDecision) {
      // An unreviewed draft is display-only. Never issue a save ticket here.
      return { facts: verify.state.facts, unresolved: draft.unresolved, ok: false, manual: true }
    }
    this.pair(key, payload)
    const answers = await this.call(key, 'decision', verify, 4500, p.revision)
    this.pair(key, payload)
    const ok = !draft.unresolved.length && Object.values(answers).every((v) => v >= 0.9)
    const result = { facts: verify.state.facts, unresolved: draft.unresolved, ok }
    if (ok) {
      // One-use approvals are bound to the checked output, scope, records and opt-in revision.
      const id = randomUUID()
      for (const [k, v] of this.drafts) if (v.expires <= this.now()) this.drafts.delete(k)
      if (this.drafts.size >= 64) this.drafts.delete(this.drafts.keys().next().value)
      this.drafts.set(id, {
        key,
        payload: { ref: reference(a), peer: reference(b) },
        revision: p.revision,
        expires: this.now() + 600000,
        body: result.facts.map((f) => f.text).join('\n'),
      })
      result.ticket = id
    }
    return result
  }

  applyDraft(key, scope, payload) {
    const d = this.drafts.get(payload.ticket)
    const p = this.policy(key)
    check(
      d &&
        d.key === key &&
        p.enabled.includes('chat') &&
        p.revision === d.revision &&
        d.expires > this.now(),
    )
    const [a, b] = this.pair(key, d.payload)
    const now = this.now()
    const entry = this.db.insertEntry({
      scope,
      id: 'summary-' + randomUUID(),
      title: Array.from('核对摘要 · ' + a.title)
        .slice(0, 80)
        .join(''),
      description: Array.from('A · ' + a.id + ' / B · ' + b.id)
        .slice(0, 200)
        .join(''),
      body: d.body,
      createdAt: now,
      updatedAt: now,
      maxRevisions: this.service.config.maxRevisionsPerEntry || 30,
    })
    this.sql.prepare('UPDATE memories SET is_protected=1 WHERE pk=?').run(entry.pk)
    this.sql
      .prepare('INSERT INTO ai_notes(pk,source_a,source_b) VALUES(?,?,?)')
      .run(entry.pk, a.pk, b.pk)
    this.drafts.delete(payload.ticket)
    return { ref: reference(entry) }
  }

  async handle(action, key, scope, p) {
    const policy = this.policy(key)
    if (action === 'status') {
      await this.warmEligibility()
      return this.status(key, { estimate: p.estimate === true, light: p.light === true })
    }
    if (action === 'optimizations') {
      const { offset = 0, limit = 20 } = p
      assert(
        Number.isSafeInteger(offset) &&
          offset >= 0 &&
          Number.isInteger(limit) &&
          limit > 0 &&
          limit <= 50,
      )
      return this.auto.list(key, { offset, limit })
    }
    if (action === 'connection') {
      const config = this.connections.update(p)
      const oldLimit = this.pool.status(p.role).limit
      const { affected, reconnected } = this.pool.reconfigure(config)
      this.eligibilityCache.clear()
      if (reconnected.length) this.reconcileEligibility()
      for (const [controller, request] of this.requests)
        if (reconnected.includes(request.role)) controller.abort()
      if (affected.includes('embedding')) this.restoreDimensions()
      // A switch back to the original endpoint must not silently reactivate previous grants.
      if (affected.length) {
        const changed = this.sql
          .prepare(
            `UPDATE ai_policy SET signature='changed',revision=revision+1
        WHERE scope_key=? AND EXISTS(SELECT 1 FROM json_each(roles) WHERE value IN (SELECT value FROM json_each(?)))
        RETURNING scope_key`,
          )
          .all(SITE, JSON.stringify(affected))
        if (changed.length) this.cancelAll()
      }
      // Budget deferrals normally sleep until UTC midnight. A Decision limit
      // can also be blocking a Chat verification. The worker rechecks grants,
      // pause and both quotas before making any call.
      if (this.pool.status(p.role).limit > oldLimit) {
        this.sql
          .prepare(
            `UPDATE ai_jobs SET run_at=?,issue=NULL
          WHERE issue='budget' AND run_at IS NOT NULL
          AND (kind=? OR (?='decision' AND kind='chat'))`,
          )
          .run(this.now(), p.role, p.role)
      }
      return { ok: true }
    }
    if (action === 'sources') return this.sources(key, p)
    if (action === 'configure') {
      if (p.backfill === true) await this.warmEligibility()
      return this.configure(key, p)
    }
    if (action === 'backfillVectors') {
      await this.warmEligibility()
      return this.backfillVectors(key, p)
    }
    if (action === 'review') return this.review(key, p)
    if (action === 'probe') {
      if (p.connectionRevision !== undefined)
        check(p.connectionRevision === this.connections.revision)
      assert(roles.includes(p.role))
      const body =
        p.role === 'embedding'
          ? { input: probeState.text }
          : p.role === 'rerank'
            ? {
                query: '发布日',
                documents: [probePair.A, probePair.B],
                top_n: 2,
                return_documents: false,
              }
            : p.role === 'decision'
              ? { state: probeState, questions: probeQuestions }
              : chatRequest(probePair)
      const value = await this.call(
        key,
        p.role,
        body,
        9000,
        policy.revision,
        true,
        p.role === 'chat' ? (draft) => verifyDraft(probePair, draft) : null,
      )
      return {
        ok: true,
        role: p.role,
        dimensions: p.role === 'embedding' ? value.length : undefined,
      }
    }
    if (action === 'draft') return this.draft(key, p)
    if (action === 'discard') {
      assert(typeof p.ticket === 'string')
      const pending = this.drafts.get(p.ticket)
      check(policy.revision === p.revision && (!pending || pending.key === key))
      this.drafts.delete(p.ticket)
      return { ok: true }
    }
    assert(
      [
        'apply',
        'undoNote',
        'undoAuto',
        'score',
        'schedule',
        'undoChange',
        'retry',
        'pause',
        'clearVectors',
      ].includes(action),
    )
    return this.db.transaction(() => {
      const org = new Organizer(this.service, key)
      check(p.revision === policy.revision && this.policy(key).revision === p.revision)
      if (action === 'apply') return this.applyDraft(key, scope, p)
      if (action === 'undoAuto') {
        assert(Number.isSafeInteger(p.id))
        check(
          this.sql
            .prepare(
              `UPDATE ai_auto SET disabled=1,detail='{}' WHERE id=? AND disabled=0 AND paused_for IS NULL
          AND pk IN (SELECT pk FROM memories WHERE scope_key=?)`,
            )
            .run(p.id, key).changes === 1,
        )
      } else if (action === 'undoNote') {
        const row = org.row(p.ref)
        check(!!this.sql.prepare('SELECT 1 FROM ai_notes WHERE pk=?').get(row.pk))
        this.db.softDelete(key, row.id, this.now(), this.service.config.maxRevisionsPerEntry || 30)
      } else if (action === 'score') {
        const row = org.row(p.ref)
        check(eligible(row) && row.manual_score === null)
        if (p.undo === true) {
          const expected = p.ref.value
          if (expected !== undefined) assert(Number.isInteger(expected))
          check(
            this.sql
              .prepare('DELETE FROM ai_scores WHERE pk=? AND version=? AND (? IS NULL OR value=?)')
              .run(row.pk, row.version, expected ?? null, expected ?? null).changes === 1,
          )
        } else {
          const report = this.sql
            .prepare('SELECT report FROM ai_reports WHERE pk=? AND version=?')
            .get(row.pk, row.version)
          check(report && policy.enabled.includes('decision'))
          const value = combinedScore(
            importance(row, this.now()).score,
            JSON.parse(report.report).importance.score,
          )
          check(value === p.value)
          this.sql
            .prepare("UPDATE ai_auto SET disabled=1,detail='{}',paused_for=NULL WHERE pk=? AND kind='score'")
            .run(row.pk)
          check(
            this.sql
              .prepare('INSERT OR IGNORE INTO ai_scores(pk,version,value) VALUES(?,?,?)')
              .run(row.pk, row.version, value).changes === 1,
          )
        }
      } else if (action === 'schedule') {
        check(policy.enabled.includes('decision'))
        const [prior, latest] = this.pair(key, p)
        check(!truncated(prior) && !truncated(latest))
        assert(
          Number.isSafeInteger(p.effective) && p.effective > 0 && p.effective <= 8640000000000000,
        )
        check(
          !this.sql
            .prepare('SELECT id FROM ai_changes WHERE prior IN (?,?) OR latest IN (?,?)')
            .get(prior.pk, latest.pk, prior.pk, latest.pk),
        )
        this.sql
          .prepare('INSERT INTO ai_changes(prior,latest,effective) VALUES(?,?,?)')
          .run(prior.pk, latest.pk, p.effective)
        org.log('schedule', prior, latest)
      } else if (action === 'undoChange') {
        assert(Number.isSafeInteger(p.id))
        check(
          this.sql
            .prepare(
              `DELETE FROM ai_changes WHERE id=? AND prior IN
          (SELECT pk FROM memories WHERE scope_key=?)`,
            )
            .run(p.id, key).changes === 1,
        )
        org.log('undoChange')
      } else if (action === 'retry') {
        this.requireSiteWide(p)
        this.sql
          .prepare('UPDATE ai_jobs SET issue=NULL,attempts=0,run_at=? WHERE issue IS NOT NULL')
          .run(this.now())
      } else if (action === 'pause') {
        this.requireSiteWide(p)
        assert(typeof p.paused === 'boolean')
        this.sql.prepare('UPDATE ai_policy SET paused=? WHERE scope_key=?').run(+p.paused, SITE)
      } else if (action === 'clearVectors') {
        this.requireSiteWide(p)
        check(!policy.enabled.includes('embedding'))
        this.sql
          .prepare(
            `UPDATE memories SET embedding=NULL,embedding_version=NULL,embedding_model=NULL
          WHERE embedding_model LIKE 'khm:%'`,
          )
          .run()
        this.bumpVectorClearGen()
        this.restoreDimensions()
      } else assert(false)
      return { ok: true }
    })
  }
}
