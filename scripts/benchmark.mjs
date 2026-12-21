// Run each dataset in a separate process so peak RSS is independent.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDatabase } from '../server/src/db.mjs'
import { HybridMemoryService } from '../server/src/service.mjs'
import { LocalEmbedder, bundledModelDir, DEFAULT_LOCAL_MODEL } from '../server/src/local-semantic.mjs'

const size = Number(process.argv[2])
const semanticOnly = process.argv[3] === 'semantic'
if (!size) {
  for (const n of [1000, 10000]) {
    execFileSync(process.execPath, [process.argv[1], String(n)], { stdio: 'inherit' })
  }
  // Built-in semantic search: index 1,000 entries with the bundled model, then query.
  if (existsSync(join(bundledModelDir(), 'model_quantized.onnx'))) {
    execFileSync(process.execPath, [process.argv[1], '1000', 'semantic'], { stdio: 'inherit' })
  } else {
    console.warn('Semantic benchmark skipped. Run npm run fetch-model -- ' + DEFAULT_LOCAL_MODEL)
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-bench-'))
  const file = join(dir, 'bench.db')
  const scope = { layer: 'global' }
  let db = new MemoryDatabase(file)
  try {
    const writer = new HybridMemoryService({ db, config: {} })
    for (let i = 0; i < size; i++) {
      await writer.create({
        id: 'entry-' + i,
        scope,
        draft: {
          title: '项目 ' + i,
          description: 'benchmark',
          body: '中文检索 docker '.repeat(10),
        },
      })
    }
    db.close()
    db = new MemoryDatabase(file)
    let localEmbedder = null
    let indexMs = null
    if (semanticOnly) {
      localEmbedder = new LocalEmbedder({ dirs: [bundledModelDir(DEFAULT_LOCAL_MODEL)] })
    }
    const reader = new HybridMemoryService({ db, config: {}, localEmbedder })
    if (localEmbedder) {
      if (!(await reader.local.start())) throw new Error('Run npm run fetch-model first')
      const t0 = performance.now()
      await reader.local.drain()
      indexMs = Math.round(performance.now() - t0)
    }
    const measure = async (fn) => {
      const times = []
      for (let i = 0; i < 21; i++) {
        const start = performance.now()
        const result = await fn()
        if (result.total !== size) throw new Error('Incorrect result count')
        times.push(Number((performance.now() - start).toFixed(2)))
      }
      const first = times.shift()
      times.sort((a, b) => a - b)
      return { first, warmMedian: (times[9] + times[10]) / 2, warmP95: times[18] }
    }
    const search = await measure(() =>
      reader.list({ scope, query: semanticOnly ? '中文搜索容器' : '检索', limit: 50 }),
    )
    const context = await measure(() => reader.getSessionContext({ scope }))
    reader.close()
    console.log(
      JSON.stringify({
        node: process.version,
        size,
        ...(semanticOnly ? { model: DEFAULT_LOCAL_MODEL, indexMs } : {}),
        search,
        context,
        peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    )
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
