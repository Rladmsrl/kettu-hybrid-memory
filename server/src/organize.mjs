import { createHash } from 'node:crypto'
import {
  DAY,
  combinedScore,
  contentKey,
  describe,
  reference,
  facts,
  conflict,
  riskyDifference,
} from './rules.mjs'
import { closeText } from './similar.mjs'
import { eligible } from './judgment.mjs'

export class MemoryServiceError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'MemoryServiceError'
    this.code = code
    this.status = status
  }
}

function requireInput(ok) {
  if (!ok) throw new MemoryServiceError('invalid_params', 'Invalid management request')
}
function check(ok) {
  if (!ok)
    throw new MemoryServiceError(
      'conflict',
      'Record or policy changed, protected, or not eligible. Review again.',
      409,
    )
}
const defaults = Object.freeze({
  ranking: true,
  autoMerge: false,
  autoArchive: false,
  ttlDays: 0,
  autoCleanup: false,
  cleanupDays: 30,
  revision: 0,
})
const bump =
  'version=version+1, embedding_version=CASE WHEN embedding_version=version THEN version+1 END'
const active = 'deleted_at IS NULL AND archived_at IS NULL'
const readActions = new Set(['info', 'settings', 'preview', 'archives', 'review', 'compare'])
const manageActions = new Set([
  ...readActions,
  'edit',
  'save',
  'run',
  'merge',
  'archive',
  'restore',
  'ignore',
  'resolve',
])
const batchSize = 100
const pairKey = (x, y) => Math.min(x.pk, y.pk) + ':' + Math.max(x.pk, y.pk)

function policyInput(value, current) {
  requireInput(
    value &&
      typeof value === 'object' &&
      Object.keys(value).length === Object.keys(defaults).length,
  )
  for (const [key, type] of Object.entries(defaults)) {
    requireInput(Object.hasOwn(value, key) && typeof value[key] === typeof type)
  }
  for (const key of ['ttlDays', 'cleanupDays']) {
    requireInput(
      Number.isInteger(value[key]) &&
        value[key] >= (key === 'ttlDays' ? 0 : 1) &&
        value[key] <= 3650,
    )
  }
  check(value.revision === current.revision)
  return Object.fromEntries(Object.keys(defaults).map((key) => [key, value[key]]))
}

export function validateProperties(score, guard, expiresAt) {
  requireInput(
    typeof guard === 'boolean' &&
      (score === null || (Number.isInteger(score) && score >= 0 && score <= 100)) &&
      (expiresAt === null ||
        (Number.isSafeInteger(expiresAt) && expiresAt >= 0 && expiresAt <= 8640000000000000)),
  )
}

function page(p) {
  const { offset = 0, limit = 25, query = '' } = p
  requireInput(
    Number.isSafeInteger(offset) &&
      offset >= 0 &&
      Number.isInteger(limit) &&
      limit > 0 &&
      limit <= 100 &&
      typeof query === 'string' &&
      query.length <= 400,
  )
  return { offset, limit, query: query.trim().toLowerCase() }
}

// Construct per operation so a request has one immutable scope and time, including preview.
export class Organizer {
  constructor(service, key) {
    this.ai = service.ai
    this.local = service.local ?? null
    this.db = service.db
    this.sql = this.db.db
    this.key = key
    this.now = service.now()
  }

  policy() {
    const row = this.sql.prepare('SELECT policy FROM organization WHERE scope_key=?').get(this.key)
    return row ? JSON.parse(row.policy) : defaults
  }

  context(limit) {
    const enabled = this.ai?.policy(this.key).enabled || []
    const decision = enabled.includes('decision')
    const chat = enabled.includes('chat')
    const ranking = this.policy().ranking
    if (!ranking && !decision && !chat) return this.db.listActiveByScope(this.key, 0, limit)
    // Apply derived data only to the session projection. The library, FTS and exports keep every original.
    const where =
      ` FROM recalled m WHERE m.scope_key=? AND ${active}` +
      (decision
        ? ` AND NOT EXISTS (SELECT 1 FROM active_auto x WHERE x.pk=m.pk
        AND x.kind IN ('duplicate','supersedes'))`
        : '')
    const rating = decision
      ? "(SELECT json_extract(detail,'$.rating') FROM active_auto WHERE pk=m.pk AND kind='score')"
      : 'NULL'
    const order = ranking
      ? `m.is_protected DESC, coalesce(m.manual_score,
      (SELECT value FROM ai_scores WHERE pk=m.pk AND version=m.version),
       combined_score(session_score(m.priority_hint,m.updated_at,?),${rating})) DESC,`
      : ''
    const rows = this.sql
      .prepare(
        'SELECT m.pk,m.id,m.title,m.description,m.updated_at' +
          where +
          ` ORDER BY ${order}m.updated_at DESC,m.pk DESC LIMIT ?`,
      )
      .all(this.key, ...(ranking ? [this.now] : []), limit)
    const total = this.sql.prepare('SELECT count(*) AS n' + where).get(this.key).n
    if ((decision || chat) && rows.length) {
      const byId = new Map(rows.map((r) => [r.pk, r]))
      const pkList = JSON.stringify([...byId.keys()])
      const annotations = this.sql
        .prepare(
          `SELECT a.kind,a.pk,a.peer,m.id,m.version AS v1,p.id AS other,p.version AS v2,
        json_extract(a.detail,'$.summary') AS summary FROM active_auto a
        JOIN memories m ON m.pk=a.pk JOIN memories p ON p.pk=a.peer
        WHERE m.scope_key=? AND p.scope_key=?
        AND (a.pk IN (SELECT value FROM json_each(?)) OR a.peer IN (SELECT value FROM json_each(?)))
        AND a.kind IN ('summary','conflict') ORDER BY a.id`,
        )
        .all(this.key, this.key, pkList, pkList)
      for (const a of annotations) {
        if (
          this.ai &&
          (!this.ai.eligibilityFor(a.pk, a.v1).canSend ||
            !this.ai.eligibilityFor(a.peer, a.v2).canSend)
        )
          continue
        const first = byId.get(a.pk),
          second = byId.get(a.peer)
        if (a.kind === 'conflict' && decision) {
          if (first) first.conflict = a.other
          if (second) second.conflict = a.id
        } else if (a.kind === 'summary' && chat && first) {
          first.digest = a.pk === a.peer ? a.summary : '[关联 ' + a.other + '] ' + a.summary
        }
      }
    }
    return { rows, total }
  }

  log(action, row = null, related = null) {
    this.sql
      .prepare('INSERT INTO activity(scope_key,action,at,memory_pk,related_pk) VALUES(?,?,?,?,?)')
      .run(this.key, action, this.now, row?.pk ?? null, related?.pk ?? null)
  }

  settings() {
    const events = this.sql
      .prepare(
        `SELECT a.action,a.at,m.id,r.id AS related FROM activity a
      LEFT JOIN memories m ON a.memory_pk=m.pk LEFT JOIN memories r ON a.related_pk=r.pk
      WHERE a.scope_key=? ORDER BY a.seq DESC LIMIT 50`,
      )
      .all(this.key)
    return { policy: this.policy(), events }
  }

  row(ref, archived = false) {
    requireInput(
      typeof ref?.id === 'string' &&
        Number.isSafeInteger(ref.pk) &&
        Number.isSafeInteger(ref.version),
    )
    const row = this.db.getRow(this.key, ref.id, true)
    check(
      row &&
        row.pk === ref.pk &&
        row.version === ref.version &&
        row.deleted_at === null &&
        (row.archived_at !== null) === archived,
    )
    return row
  }

  info({ id }) {
    requireInput(typeof id === 'string')
    const row = this.db.getRow(this.key, id)
    check(row)
    const members = this.sql
      .prepare(
        `SELECT id,title,agent_id AS agent,session_id AS session,archived_at AS at
      FROM memories WHERE scope_key=? AND merged_into=? ORDER BY archived_at DESC`,
      )
      .all(this.key, row.pk)
    return { item: { ...this.describeActive(row), members } }
  }

  describeActive(row) {
    const accepted = this.sql
      .prepare('SELECT value FROM ai_scores WHERE pk=? AND version=?')
      .get(row.pk, row.version)
    const item = describe(row, this.now)
    if (accepted && row.manual_score === null) {
      item.score = accepted.value
      item.accepted = true
    } else if (
      row.manual_score === null &&
      this.ai?.policy(this.key).enabled.includes('decision')
    ) {
      const auto = this.sql
        .prepare(
          "SELECT json_extract(detail,'$.rating') AS rating FROM active_auto WHERE pk=? AND kind='score'",
        )
        .get(row.pk)
      if (auto) {
        item.score = combinedScore(item.score, auto.rating)
        item.automatic = true
      }
    }
    if (
      this.ai &&
      !this.ai.legacy &&
      !row.is_protected &&
      this.ai.policy(this.key).selected.includes('embedding') &&
      !eligible(row)
    ) {
      item.cloudSkipped = 'sensitive'
    }
    return item
  }

  edit({ ref, changes }) {
    const r = this.row(ref)
    requireInput(
      changes &&
        typeof changes === 'object' &&
        Object.keys(changes).length > 0 &&
        Object.keys(changes).every((k) => ['score', 'protected', 'expiresAt'].includes(k)),
    )
    const {
      score = r.manual_score,
      protected: guard = !!r.is_protected,
      expiresAt = r.expires_at,
    } = changes
    validateProperties(score, guard, expiresAt)
    this.sql
      .prepare(`UPDATE memories SET manual_score=?,is_protected=?,expires_at=?,${bump} WHERE pk=?`)
      .run(score, +guard, expiresAt, r.pk)
    this.log('edit', r)
    return this.info(r)
  }

  archiveRow(row, reason, parent = null) {
    check(!row.is_protected && row.archived_at === null && row.deleted_at === null)
    this.sql
      .prepare(
        `UPDATE memories SET archived_at=?,archive_reason=?,merged_into=?,${bump} WHERE pk=?`,
      )
      .run(this.now, reason, parent?.pk ?? null, row.pk)
    this.db.deleteFts(row.pk)
    this.log(reason, row, parent)
  }

  archive({ ref }) {
    this.archiveRow(this.row(ref), 'manual')
    return { ok: true }
  }

  restore({ ref }) {
    const r = this.row(ref, true)
    this.sql
      .prepare(
        `UPDATE memories SET archived_at=NULL,archive_reason=NULL,merged_into=NULL,
      is_protected=1,expires_at=NULL,${bump} WHERE pk=?`,
      )
      .run(r.pk)
    this.db.upsertFts(r.pk, r.title, r.description, r.body)
    this.log('restore', r)
    return this.info(r)
  }

  archives(p) {
    const { offset, limit, query } = page(p)
    const where = `m.scope_key=? AND m.archived_at IS NOT NULL AND m.deleted_at IS NULL
      AND (?='' OR instr(khm_lower(m.id||char(10)||m.title||char(10)||m.description||char(10)||m.body),?)>0)`
    const args = [this.key, query, query]
    const total = this.sql
      .prepare('SELECT count(*) AS n FROM memories m WHERE ' + where)
      .get(...args).n
    const items = this.sql
      .prepare(
        `SELECT m.*,parent.id AS parent_id FROM memories m
      LEFT JOIN memories parent ON parent.pk=m.merged_into WHERE ${where}
      ORDER BY m.archived_at DESC,m.pk DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset)
      .map((r) => describe(r, this.now))
    return { items, total, hasMore: offset + items.length < total }
  }

  dismissed() {
    const pairs = this.sql
      .prepare(
        `SELECT d.a,d.b FROM dismissed_pairs d
      JOIN memories x ON x.pk=d.a AND x.version=d.va JOIN memories y ON y.pk=d.b AND y.version=d.vb
      WHERE x.scope_key=? AND y.scope_key=?
        AND x.deleted_at IS NULL AND x.archived_at IS NULL
        AND y.deleted_at IS NULL AND y.archived_at IS NULL`,
      )
      .all(this.key, this.key)
    return new Set(pairs.map((r) => r.a + ':' + r.b))
  }

  ignore({ ref, peer }) {
    const [a, b] = [this.row(ref), this.row(peer)].sort((x, y) => x.pk - y.pk)
    check(a.pk !== b.pk)
    this.sql
      .prepare('INSERT OR REPLACE INTO dismissed_pairs(a,b,va,vb) VALUES (?,?,?,?)')
      .run(a.pk, b.pk, a.version, b.version)
    this.log('ignore', a, b)
    return { ok: true }
  }

  review(p) {
    const { offset, limit, query } = page(p)
    const dismissed = this.dismissed()
    const heads = new Map(),
      groups = new Map(),
      seen = new Set()
    const items = []
    let total = 0
    const brief = (r) => ({ ref: reference(r), id: r.id, title: r.title, updatedAt: r.updated_at })
    const matches = (a, b, evidence) =>
      !query ||
      [a.id, b.id, a.title, b.title, evidence?.key].some((t) => t?.toLowerCase().includes(query))
    function include(a, b, kind, evidence) {
      const key = pairKey(a.ref, b.ref)
      if (seen.has(key) || dismissed.has(key)) return
      if (!matches(a, b, evidence)) return
      seen.add(key)
      if (total++ >= offset && items.length < limit)
        items.push({ kind, evidence, left: a, right: b })
    }
    // One representative per fact value, rather than an unbounded Cartesian join.
    for (const row of this.sql
      .prepare(
        `SELECT pk,id,version,title,description,body,updated_at
      FROM memories WHERE scope_key=? AND ${active} ORDER BY updated_at DESC,pk ASC`,
      )
      .iterate(this.key)) {
      const item = brief(row)
      const hash = createHash('sha256').update(contentKey(row)).digest('hex')
      if (heads.has(hash)) include(heads.get(hash), item, 'exact', null)
      else heads.set(hash, item)
      for (const [key, fact] of facts(row)) {
        let group = groups.get(key)
        if (!group) groups.set(key, (group = new Map()))
        for (const [value, prior] of group) {
          if (value === fact.value || dismissed.has(pairKey(prior.ref, item.ref))) continue
          include(prior, item, 'conflict', {
            kind: fact.kind,
            key: fact.key,
            left: value,
            right: fact.value,
          })
          break
        }
        if (!group.has(fact.value)) group.set(fact.value, item)
      }
    }
    // Built-in semantic matching: nominate paraphrased duplicates and same-topic rules that
    // the literal checks above miss. The fact rules still decide whether a pair conflicts.
    const local = this.local
    if (local?.ready) {
      // Filter before taking the strongest pairs. Parse each candidate at most once.
      const parsed = new Map()
      const factsFor = (r) => {
        if (!parsed.has(r.pk)) parsed.set(r.pk, facts(r))
        return parsed.get(r.pk)
      }
      const evidenceFor = (a, b) => conflict(factsFor(a), factsFor(b))
      const exclude = (a, b) => {
        const key = pairKey(a, b)
        return (
          seen.has(key) || dismissed.has(key) ||
          (a.title === b.title && a.description === b.description && a.body === b.body) ||
          (!matches(a, b) && !matches(a, b, evidenceFor(a, b)))
        )
      }
      for (const { a, b, cosine } of local.relatedPairs(this.key, { exclude })) {
        const evidence = evidenceFor(a, b)
        include(brief(a), brief(b), evidence ? 'conflict' : 'similar', {
          ...(evidence ?? {}),
          cosine: Math.round(cosine * 100) / 100,
        })
      }
    }
    return { items, total, hasMore: offset + items.length < total }
  }

  compare({ ref, peer }) {
    const a = this.row(ref),
      b = this.row(peer)
    check(a.pk !== b.pk)
    const exact = contentKey(a) === contentKey(b)
    const evidence = exact ? null : conflict(facts(a), facts(b))
    const sameText = !exact && a.body.trim().length >= 8 && a.body === b.body
    const kind = exact ? 'exact' : evidence ? 'conflict' : 'similar'
    const unsafe = riskyDifference(a, b)
    const dismissed = this.dismissed().has(pairKey(a, b))
    const local = this.local
    const cosine = local?.ready ? local.similarity(a, b) : null
    // A near-paraphrase may be merged by hand. Merging archives one side and can be undone.
    const semantic = cosine !== null && cosine >= local.thresholds.mergeSimilarity
    const blocked =
      !!a.is_protected ||
      !!b.is_protected ||
      !!evidence ||
      unsafe ||
      dismissed ||
      (!exact && !sameText && !closeText(a, b) && !semantic)
    const linked = (pk) => !!this.sql.prepare('SELECT 1 FROM memories WHERE merged_into=?').get(pk)
    return {
      kind,
      evidence,
      dismissed,
      ...(cosine !== null ? { cosine: Math.round(cosine * 100) / 100 } : {}),
      canMerge: !blocked && !linked(b.pk),
      canReverse: !blocked && !linked(a.pk),
      left: this.describeActive(a),
      right: this.describeActive(b),
    }
  }

  resolve({ ref, peer }) {
    const keep = this.row(ref),
      drop = this.row(peer)
    check(
      keep.pk !== drop.pk &&
        !this.dismissed().has(pairKey(keep, drop)) &&
        conflict(facts(keep), facts(drop)),
    )
    this.archiveRow(drop, 'resolved')
    this.log('keep', keep, drop)
    return { ok: true }
  }

  // Keep the original and link alternate records without rewriting their text or sources.
  // A restored duplicate becomes protected so the next pass cannot merge it again.
  mergeRows(keep, drop) {
    check(keep.pk !== drop.pk && !keep.is_protected && !drop.is_protected)
    check(!this.sql.prepare('SELECT 1 FROM memories WHERE merged_into=?').get(drop.pk))
    this.archiveRow(drop, 'merge', keep)
  }

  merge(p) {
    const keep = this.row(p.ref),
      drop = this.row(p.peer)
    const pair = this.compare(p)
    check(pair.canMerge)
    this.mergeRows(keep, drop)
    return { ok: true }
  }

  plan(policy) {
    const actions = []
    const add = (action, row, keep) =>
      actions.push({
        action,
        ref: reference(row),
        title: row.title,
        ...(keep ? { keep: reference(keep) } : {}),
      })
    if (policy.autoCleanup) {
      const expired = this.sql
        .prepare(
          `SELECT id,pk,version,title FROM memories
        WHERE scope_key=? AND archived_at<=? AND archive_reason='expired'
        AND is_protected=0 AND deleted_at IS NULL ORDER BY archived_at,pk LIMIT ?`,
        )
        .all(this.key, this.now - policy.cleanupDays * DAY, batchSize)
      for (const row of expired) add('cleanup', row)
    }
    if ((policy.autoArchive || policy.autoMerge) && actions.length < batchSize) {
      const seen = new Map()
      // Neither endpoint of a dismissed pair can be folded into a third duplicate.
      const excluded = new Set()
      if (policy.autoMerge)
        for (const pair of this.dismissed()) {
          for (const pk of pair.split(':')) excluded.add(Number(pk))
        }
      const fields = policy.autoMerge ? 'm.description,m.body,' : ''
      // A linked keeper can be older than the newest copy. Only identical sources
      // extend age-based retention. Keep the original timestamps for provenance.
      const newestCopy =
        policy.autoArchive && policy.ttlDays
          ? this.sql.prepare(`SELECT max(x.updated_at) AS updated_at
          FROM memories m JOIN memories x ON x.merged_into=m.pk
          WHERE m.pk=? AND x.scope_key=m.scope_key AND x.archive_reason='merge'
            AND x.title=m.title AND x.description=m.description AND x.body=m.body`)
          : null
      const entries = this.sql
        .prepare(
          `SELECT m.id,m.pk,m.version,m.title,m.updated_at,m.expires_at,m.manual_score,
        ${fields} EXISTS(SELECT 1 FROM memories x WHERE x.merged_into=m.pk) AS has_members
        FROM memories m WHERE scope_key=? AND ${active} AND is_protected=0
        ORDER BY has_members DESC,m.updated_at DESC,m.pk ASC`,
        )
        .iterate(this.key)
      for (const row of entries) {
        let due =
          row.expires_at ?? (policy.ttlDays ? row.updated_at + policy.ttlDays * DAY : Infinity)
        if (newestCopy && row.expires_at === null && row.has_members && due <= this.now) {
          const latest = newestCopy.get(row.pk).updated_at
          if (latest > row.updated_at) due = latest + policy.ttlDays * DAY
        }
        if (policy.autoArchive && due <= this.now) add('expired', row)
        else if (
          policy.autoMerge &&
          !excluded.has(row.pk) &&
          row.expires_at === null &&
          row.manual_score === null
        ) {
          const hash = createHash('sha256').update(contentKey(row)).digest('hex')
          const keeper = seen.get(hash)
          if (!keeper) seen.set(hash, reference(row))
          else if (!row.has_members) add('merge', row, keeper)
        }
        if (actions.length === batchSize) break
      }
    }
    const counts = { merge: 0, expired: 0, cleanup: 0 }
    for (const a of actions) counts[a.action]++
    const proof = createHash('sha256')
      .update(JSON.stringify([this.key, policy, actions]))
      .digest('hex')
    return { actions, counts, proof, limit: batchSize }
  }

  preview({ policy }) {
    return this.plan(policyInput(policy, this.policy()))
  }

  save(p) {
    const plan = this.preview(p)
    const { proof } = plan
    check(proof === p.proof)
    requireInput(p.applyNow === undefined || typeof p.applyNow === 'boolean')
    const policy = this.storePolicy(p.policy)
    if (p.applyNow === true) return { policy, ...this.execute(plan) }
    return { policy }
  }

  storePolicy(next) {
    const policy = { ...policyInput(next, this.policy()), revision: next.revision + 1 }
    this.sql
      .prepare(
        `INSERT INTO organization(scope_key,policy,revision) VALUES(?,?,?)
      ON CONFLICT(scope_key) DO UPDATE SET policy=excluded.policy,revision=excluded.revision`,
      )
      .run(this.key, JSON.stringify(policy), policy.revision)
    this.log('policy')
    return policy
  }

  execute(plan) {
    for (const action of plan.actions) {
      const row = this.row(action.ref, action.action === 'cleanup')
      if (action.action === 'merge') {
        const keep = this.row(action.keep)
        check(contentKey(keep) === contentKey(row))
        this.mergeRows(keep, row)
      } else if (action.action === 'expired') this.archiveRow(row, 'expired')
      else {
        check(!row.is_protected && row.archive_reason === 'expired')
        this.sql
          .prepare(
            `UPDATE memories SET archived_at=NULL,archive_reason=NULL,
          cleaned_at=?,deleted_at=?,trash_id=lower(hex(randomblob(16))),${bump} WHERE pk=?`,
          )
          .run(this.now, this.now, row.pk)
        this.log('cleanup', row)
      }
    }
    return { ok: true, counts: plan.counts }
  }

  run({ proof }) {
    const plan = this.plan(this.policy())
    check(proof === plan.proof)
    return this.execute(plan)
  }

  dispatch(action, payload) {
    requireInput(manageActions.has(action))
    if (readActions.has(action)) return this[action](payload)
    return this.db.transaction(() => this[action](payload))
  }
}

// Exact snapshots retain the policies. A new deployment made from one needs fresh opt-in.
export function pauseStagedPolicies(db) {
  db.transaction(() => {
    db.db.exec(
      'DELETE FROM ai_allowed; DELETE FROM ai_jobs; DELETE FROM ai_policy; DELETE FROM ai_reports; DELETE FROM ai_auto;',
    )
    for (const { scope_key: key } of db.db.prepare('SELECT scope_key FROM organization').all()) {
      const org = new Organizer({ db, now: Date.now }, key)
      const policy = org.policy()
      if (policy.autoArchive || policy.autoMerge || policy.autoCleanup)
        org.storePolicy({ ...policy, autoMerge: false, autoArchive: false, autoCleanup: false })
    }
  })
}
