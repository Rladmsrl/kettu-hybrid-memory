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
    this.connections = new Connections(service.config)
    this.auto = new Optimization(this)
    this.options = {
      fetchImpl,
      now: this.now,
      charge: (key, role, start) => {
        const result = this.sql
          .prepare(
            `INSERT INTO ai_usage(day,scope_key,role,calls) VALUES (?,?,?,1)
          ON CONFLICT(day,scope_key,role) DO UPDATE SET calls=calls+1 WHERE calls<?`,
          )
          .run(day(start), key, role, this.pool.status(role).limit)
        if (!result.changes) throw new ModelError('budget')
      },
      record: (key, role, usage, failed, ms, start) => {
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
          .run(input, output, +failed, ms, day(start), key, role)
      },
    }
    this.pool = new ModelPool(this.connections.config(), this.options)
    this.restoreDimensions()
  }

  // Prevent the first response after a restart from silently mixing incompatible vectors.
  restoreDimensions() {
    const sample = this.sql
      .prepare(
        `SELECT length(embedding) AS bytes FROM memories
      WHERE embedding_model=? AND embedding_version=version AND length(embedding) BETWEEN 4 AND 32768
      AND length(embedding)%4=0 AND ${active} AND is_protected=0 ORDER BY pk LIMIT 1`,
      )
      .get(this.pool.vectorId)
    this.pool.dimensions = sample ? sample.bytes / 4 : null
  }

  authorization(selected) {
    const signature = this.pool.signature(selected)
    // Prior grants were for suggestions and on-demand drafts, not unattended model calls.
    return selected.some((r) => r === 'decision' || r === 'chat')
      ? digest(['automatic-context-v1', signature])
      : signature
  }

  policy(key) {
    const raw = this.sql.prepare('SELECT * FROM ai_policy WHERE scope_key=?').get(key)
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
      allowed: (row) => this.allowed(row),
      rerank: p.enabled.includes('rerank')
        ? (query, rows, timeout) => {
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
      embed: async (text) => {
        if (blockedText(text) || this.containsKey(text)) {
          client.fallback = 'private'
          return null
        }
        const row = this.sql
          .prepare(`SELECT 1 FROM memories WHERE scope_key=? AND id=?`)
          .get(key, text)
        if (row) {
          client.fallback = 'exact'
          return null
        }
        if (
          !this.db.readAt(this.now(), () =>
            this.sql
              .prepare(
                `SELECT 1 FROM recalled WHERE scope_key=? AND embedding_model=?
          AND embedding_version=version AND is_protected=0 AND pk IN (SELECT pk FROM ai_allowed) LIMIT 1`,
              )
              .get(key, model),
          )
        ) {
          client.fallback = 'unindexed'
          return null
        }
        try {
          return await this.call(key, 'embedding', { input: text }, 500, p.revision)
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

  needsJob(row, kind) {
    if (kind === 'chat') return !!row.body.trim() && !truncated(row)
    if (kind === 'embedding')
      return row.embedding_model !== this.pool.vectorId || row.embedding_version !== row.version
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

  checkVerificationBudget(key) {
    const verifier = this.pool.status('decision')
    if (verifier.retryMs) throw new ModelError('cooldown')
    const used = this.sql
      .prepare("SELECT calls FROM ai_usage WHERE day=? AND scope_key=? AND role='decision'")
      .get(day(this.now()), key)
    if (used?.calls >= verifier.limit) throw new ModelError('budget')
  }

  // Deliberately no external calls from SQL transactions, write requests or session startup.
  async tick() {
    if (this.closed || this.busy || !this.hasAuth || this.legacy) return false
    const job = this.sql
      .prepare(
        `SELECT j.*,m.scope_key FROM ai_jobs j JOIN memories m ON m.pk=j.pk
      JOIN ai_policy a ON a.scope_key=m.scope_key AND a.revision=j.revision
      WHERE a.paused=0 AND j.run_at<=?
        AND (j.kind<>'chat' OR NOT EXISTS (
          SELECT 1 FROM ai_jobs d WHERE d.pk=j.pk AND d.kind='decision' AND d.run_at IS NOT NULL))
        AND (j.kind<>'chat' OR NOT EXISTS (
          SELECT 1 FROM ai_verifications v JOIN ai_jobs w ON w.pk=v.pk AND w.kind=v.kind
          WHERE v.peer=j.pk AND v.pk<>j.pk AND w.run_at IS NOT NULL))
      ORDER BY j.run_at, j.kind='chat', j.kind='decision', j.pk LIMIT 1`,
      )
      .get(this.now())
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

  // Count work the same way as configure(backfill) without granting access,
  // reading vector blobs, or returning any source strings to the browser.
  backfillEstimate(key) {
    const result = {
      eligible: 0,
      embedding: 0,
      chat: 0,
      embeddingInput: 0,
      decisionInput: 0,
      chatInput: 0,
    }
    const rows = this.sql.prepare(
      'SELECT title,description,body,version,embedding_model,embedding_version FROM memories ' +
        'WHERE scope_key=? AND is_protected=0 AND ' +
        active,
    )
    for (const row of rows.iterate(key)) {
      if (!this.canSend(row)) continue
      result.eligible++
      const units = inputUnits(excerpt(row))
      result.decisionInput += units
      if (this.needsJob(row, 'embedding')) {
        result.embedding++
        result.embeddingInput += inputUnits(buildEmbeddingText(row))
      }
      if (this.needsJob(row, 'chat')) {
        result.chat++
        result.chatInput += units
      }
    }
    return result
  }

  status(key, estimate = false) {
    const p = this.policy(key)
    const counts = this.sql
      .prepare(
        `SELECT count(*) AS total,
      count(*) FILTER(WHERE embedding_model=? AND embedding_version=version AND is_protected=0 AND pk IN (SELECT pk FROM ai_allowed)) AS indexed,
      count(*) FILTER(WHERE is_protected=1) AS protected
      FROM memories WHERE scope_key=? AND ${active}`,
      )
      .get(this.pool.vectorId, key)
    if (!p.enabled.includes('embedding')) counts.indexed = 0
    const queue = this.sql
      .prepare(
        `SELECT count(*) FILTER(WHERE run_at IS NOT NULL) AS pending,
       count(*) FILTER(WHERE run_at IS NULL) AS failed,
       count(*) FILTER(WHERE issue IS NOT NULL AND run_at IS NOT NULL) AS retrying
       FROM ai_jobs j JOIN memories m ON j.pk=m.pk WHERE m.scope_key=?`,
      )
      .get(key)
    const usage = this.sql
      .prepare('SELECT role,calls,failed,input,output,ms FROM ai_usage WHERE day=? AND scope_key=?')
      .all(day(this.now()), key)
    const models = roles.map((r) => ({
      ...this.pool.status(r),
      ...this.connections.view(r, this.pool.config),
    }))
    // A count, max PK and version sum can be identical for two different backfill sets.
    const inventory = createHash('sha256')
    for (const row of this.sql
      .prepare(
        `SELECT pk,version,is_protected FROM memories WHERE scope_key=? AND ${active} ORDER BY pk`,
      )
      .iterate(key))
      inventory.update(JSON.stringify([row.pk, row.version, row.is_protected]))
    const proof = digest([
      key,
      p.revision,
      this.pool.signature(roles),
      this.connections.revision,
      inventory.digest('hex'),
    ])
    const changes = this.sql
      .prepare(
        `SELECT c.id,c.effective,a.id AS priorId,b.id AS latestId,a.title AS prior,b.title AS latest
      FROM ai_changes c JOIN memories a ON a.pk=c.prior JOIN memories b ON b.pk=c.latest
      WHERE a.scope_key=? AND b.scope_key=? ORDER BY c.id DESC`,
      )
      .all(key, key)
    const notes = this.sql
      .prepare(
        'SELECT m.id,m.pk,m.title,m.version FROM ai_notes n JOIN memories m ON n.pk=m.pk WHERE m.scope_key=?',
      )
      .all(key)
    const scores = this.sql
      .prepare(
        'SELECT m.id,m.pk,m.title,m.version,s.value FROM ai_scores s JOIN memories m ON s.pk=m.pk WHERE m.scope_key=?',
      )
      .all(key)
    const vectors = this.sql
      .prepare(
        "SELECT count(*) AS n FROM memories WHERE scope_key=? AND embedding_model LIKE 'khm:%'",
      )
      .get(key).n
    return {
      ...(estimate ? { backfillEstimate: this.backfillEstimate(key) } : {}),
      automatic: this.sql
        .prepare(
          'SELECT count(*) AS n FROM ai_auto a JOIN memories m ON m.pk=a.pk WHERE m.scope_key=? AND a.disabled=0',
        )
        .get(key).n,
      notes,
      scores,
      vectors,
      policy: p,
      legacy: this.legacy,
      hasAuth: this.hasAuth,
      counts,
      queue,
      models,
      connectionRevision: this.connections.revision,
      configLocked: !!this.connections.locked,
      changes,
      usage,
      limit: this.pool.config.limit,
      proof,
    }
  }

  configure(key, payload) {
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
    assert(selected.length || !payload.backfill)
    const changed = this.db.transaction(() => {
      const previous = this.status(key)
      check(previous.policy.revision === payload.revision)
      if (selected.length) check(previous.proof === payload.proof)
      if (
        !payload.backfill &&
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
          key,
          revision,
          JSON.stringify(selected),
          this.authorization(selected),
          Number(!!selected.length && previous.policy.paused),
        )
      const reset = !selected.length || previous.policy.changed || payload.backfill
      const whereScope = 'pk IN (SELECT pk FROM memories WHERE scope_key=?)'
      // Keep explicit undo markers across backfill. Drop derived effects when their role is removed.
      if (previous.policy.changed || !selected.length)
        this.sql.prepare('DELETE FROM ai_auto WHERE disabled=0 AND ' + whereScope).run(key)
      else {
        if (!selected.includes('decision'))
          this.sql
            .prepare(
              "DELETE FROM ai_auto WHERE disabled=0 AND (kind<>'summary' OR json_extract(detail,'$.verified')=1) AND " +
                whereScope,
            )
            .run(key)
        if (!selected.includes('chat'))
          this.sql
            .prepare("DELETE FROM ai_auto WHERE disabled=0 AND kind='summary' AND " + whereScope)
            .run(key)
      }
      if (reset) {
        this.sql.prepare('DELETE FROM ai_allowed WHERE ' + whereScope).run(key)
        this.sql.prepare('DELETE FROM ai_jobs WHERE ' + whereScope).run(key)
      } else {
        // Keep existing vector grants, never extend them to a newly selected provider.
        const list = JSON.stringify(selected)
        this.sql
          .prepare(
            `UPDATE ai_allowed SET extras=(SELECT json_group_array(value)
          FROM json_each(ai_allowed.extras) WHERE value IN (SELECT value FROM json_each(?)))
          WHERE ${whereScope}`,
          )
          .run(list, key)
        this.sql
          .prepare(
            `DELETE FROM ai_jobs WHERE kind NOT IN (SELECT value FROM json_each(?)) AND ${whereScope}`,
          )
          .run(list, key)
        this.sql.prepare('UPDATE ai_jobs SET revision=? WHERE ' + whereScope).run(revision, key)
      }
      if (reset || !selected.includes('decision'))
        this.sql.prepare('DELETE FROM ai_reports WHERE ' + whereScope).run(key)
      if (selected.length && payload.backfill === true) {
        const cfg = this.policy(key)
        for (const row of this.sql
          .prepare(`SELECT * FROM memories WHERE scope_key=? AND ${active}`)
          .iterate(key))
          this.enqueue(row, cfg)
      }
      return true
    })
    if (changed) this.cancel(key)
    return this.status(key)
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
            !eligible(other) ||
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
                "SELECT combined_score(?,json_extract(detail,'$.rating')) AS value FROM ai_auto WHERE pk=? AND kind='score' AND disabled=0",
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
    if (action === 'status') return this.status(key, p.estimate === true)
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
      for (const [controller, request] of this.requests)
        if (reconnected.includes(request.role)) controller.abort()
      if (affected.includes('embedding')) this.restoreDimensions()
      // A switch back to the original endpoint must not silently reactivate previous grants.
      if (affected.length) {
        const changed = this.sql
          .prepare(
            `UPDATE ai_policy SET signature='changed',revision=revision+1
        WHERE EXISTS(SELECT 1 FROM json_each(roles) WHERE value IN (SELECT value FROM json_each(?)))
        RETURNING scope_key`,
          )
          .all(JSON.stringify(affected))
        for (const row of changed) this.cancel(row.scope_key)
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
    if (action === 'configure') return this.configure(key, p)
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
              `UPDATE ai_auto SET disabled=1,detail='{}' WHERE id=? AND disabled=0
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
            .prepare("UPDATE ai_auto SET disabled=1,detail='{}' WHERE pk=? AND kind='score'")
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
        this.sql
          .prepare(
            `UPDATE ai_jobs SET issue=NULL,attempts=0,run_at=? WHERE issue IS NOT NULL
          AND pk IN (SELECT pk FROM memories WHERE scope_key=?)`,
          )
          .run(this.now(), key)
      } else if (action === 'pause') {
        assert(typeof p.paused === 'boolean')
        this.sql.prepare('UPDATE ai_policy SET paused=? WHERE scope_key=?').run(+p.paused, key)
      } else if (action === 'clearVectors') {
        check(!policy.enabled.includes('embedding'))
        this.sql
          .prepare(
            `UPDATE memories SET embedding=NULL,embedding_version=NULL,embedding_model=NULL
          WHERE scope_key=? AND embedding_model LIKE 'khm:%'`,
          )
          .run(key)
        this.restoreDimensions()
      } else assert(false)
      return { ok: true }
    })
  }
}
