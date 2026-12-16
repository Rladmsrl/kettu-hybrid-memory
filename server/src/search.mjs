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
  const vector =
    cleaned && embeddings?.enabled ? await embeddings.embed(cleaned, embedTimeoutMs) : null
  return db.readAt(db.clock(), () => {
    const page = rank(db, scopeKey, cleaned, vector, embeddings, offset, limit)
    return { ...page, rows: db.activePage(scopeKey, page.rows) }
  })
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
  for (const row of db.searchCandidates(
    scopeKey,
    vector ? embeddings.model : null,
    vector?.length ?? 0,
  )) {
    const rank = ranks.get(row.pk)
    const titleMatch = row.title.toLowerCase().includes(keyword)
    const exact =
      titleMatch ||
      row.id.toLowerCase().includes(keyword) ||
      row.description.toLowerCase().includes(keyword) ||
      row.body.toLowerCase().includes(keyword)
    const similarity =
      vector && row.vector && (!embeddings.scoped || (!row.is_protected && row.allowed))
        ? cosineSimilarity(vector, row.vector)
        : 0
    if (!rank && !exact && similarity < MIN_VECTOR_SIMILARITY) continue
    const hit = {
      pk: row.pk,
      version: row.version,
      updatedAt: row.updated_at,
      similarity,
      score:
        (row.id === cleaned ? 1 : 0) +
        (rank ? 1 / (RRF_K + rank) : 0) +
        (exact ? 0.008 : 0) +
        (titleMatch ? 0.005 : 0),
    }
    if (similarity >= MIN_VECTOR_SIMILARITY) semantic.push(hit)
    fused.push(hit)
  }
  const newest = (a, b) => b.updatedAt - a.updatedAt || b.pk - a.pk
  semantic.sort((a, b) => b.similarity - a.similarity || newest(a, b))
  semantic.forEach((hit, i) => {
    hit.score += 1.15 / (RRF_K + i + 1)
  })
  fused.sort((a, b) => b.score - a.score || newest(a, b))
  return {
    rows: fused.slice(offset, offset + limit),
    total: fused.length,
    hasMore: offset + limit < fused.length,
    mode: semantic.length ? 'semantic' : 'keyword',
  }
}
