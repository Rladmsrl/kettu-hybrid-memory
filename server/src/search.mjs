import { cosineSimilarity } from './embeddings.mjs'

const RRF_K = 60
const MIN_VECTOR_SIMILARITY = 0.25

/**
 * Hybrid retrieval combining:
 * 1. CJK-aware SQLite FTS5 BM25 keyword ranking (fast, exact identifiers & Chinese substrings)
 * 2. OpenAI-compatible embedding cosine similarity (semantic recall)
 * 3. Reciprocal Rank Fusion (RRF) with exact-substring bonus
 *
 * Automatically falls back to pure keyword FTS5 mode when embeddings are disabled or unavailable.
 */
export async function hybridSearch({
  db,
  embeddings,
  scopeKey,
  query,
  offset = 0,
  limit = 50,
  embedTimeoutMs = 1500,
}) {
  const cleaned = typeof query === 'string' ? query.trim() : ''
  const start = performance.now()
  const vector =
    cleaned && embeddings?.enabled ? await embeddings.embed(cleaned, embedTimeoutMs) : null
  const read = (v) =>
    db.readAt(db.clock(), () => {
      const page = rank(db, scopeKey, cleaned, v, embeddings, offset, limit)
      return { ...page, rows: db.activePage(scopeKey, page.rows) }
    })
  const before = read(vector)
  if (
    !vector ||
    !embeddings.rerank ||
    offset ||
    before.rows.length < 3 ||
    (limit < 8 && before.hasMore)
  )
    return before
  const budget = Math.min(200, Math.floor(450 - (performance.now() - start)))
  if (budget < 100) return before
  // A synchronous skip means there was no network wait or opportunity for edits.
  const request = embeddings.rerank(cleaned, before.rows, budget)
  if (!request) return before
  const ranked = await request
  // Re-read after the network wait. Do not reintroduce deleted, protected,
  // superseded, re-authorized, or edited entries through a stale permutation.
  if (!embeddings.current()) return read(null)
  const fresh = read(vector)
  if (
    !ranked ||
    fresh.rows.length !== before.rows.length ||
    fresh.rows.some((r, i) => r.pk !== before.rows[i].pk || r.version !== before.rows[i].version)
  )
    return fresh
  const { slots, order } = ranked
  const eligible = slots.map((i) => fresh.rows[i])
  slots.forEach((slot, i) => {
    fresh.rows[slot] = eligible[order[i]]
  })
  return { ...fresh, reranked: true }
}

function rank(db, scopeKey, cleaned, vector, embeddings, offset, limit) {
  if (!cleaned) {
    const { rows, total } = db.listActiveByScope(scopeKey, offset, limit)
    return {
      rows,
      total,
      hasMore: offset + rows.length < total,
      mode: 'keyword',
    }
  }

  // Do not retain documents across the external network request. Rank compact
  // identities only, then fetch the selected page with a version check.
  const ranks = new Map(db.searchFts(scopeKey, cleaned).map(({ pk }, i) => [pk, i + 1]))
  const keyword = cleaned.toLowerCase()
  const fused = []
  const semantic = []
  const minSimilarity = embeddings?.minSimilarity ?? MIN_VECTOR_SIMILARITY
  const source =
    vector && embeddings.candidates
      ? embeddings.candidates(scopeKey)
      : db.searchCandidates(scopeKey, vector ? embeddings.model : null, vector?.length ?? 0)
  for (const row of source) {
    const rank = ranks.get(row.pk)
    const titleMatch = row.title.toLowerCase().includes(keyword)
    const exact =
      titleMatch ||
      row.id.toLowerCase().includes(keyword) ||
      row.description.toLowerCase().includes(keyword) ||
      row.body.toLowerCase().includes(keyword)
    const similarity =
      vector &&
      row.vector &&
      (!embeddings.scoped || (!row.is_protected && row.allowed && (!embeddings.allowed || embeddings.allowed(row))))
        ? cosineSimilarity(vector, row.vector)
        : 0
    if (!rank && !exact && similarity < minSimilarity) continue
    const hit = {
      pk: row.pk,
      version: row.version,
      updatedAt: row.updated_at,
      similarity,
      lexical: !!rank || exact,
      score:
        (row.id === cleaned ? 1 : 0) +
        (rank ? 1 / (RRF_K + rank) : 0) +
        (exact ? 0.008 : 0) +
        (titleMatch ? 0.005 : 0),
    }
    if (similarity >= minSimilarity) semantic.push(hit)
    fused.push(hit)
  }
  const newest = (a, b) => b.updatedAt - a.updatedAt || b.pk - a.pk
  semantic.sort((a, b) => b.similarity - a.similarity || newest(a, b))
  // A smaller local model has a flatter similarity tail. Keep only its strongest
  // purely semantic matches so unrelated rows do not pad the result list.
  const cap = embeddings?.maxSemanticOnly ?? Infinity
  let semanticOnly = 0
  semantic.forEach((hit, i) => {
    hit.score += 1.15 / (RRF_K + i + 1)
    if (!hit.lexical && ++semanticOnly > cap) hit.dropped = true
  })
  const kept = semanticOnly > cap ? fused.filter((hit) => !hit.dropped) : fused
  kept.sort((a, b) => b.score - a.score || newest(a, b))
  return {
    rows: kept.slice(offset, offset + limit),
    total: kept.length,
    hasMore: offset + limit < kept.length,
    mode: semantic.length ? 'semantic' : 'keyword',
  }
}
