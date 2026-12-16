import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { loadConfig } from '../src/config.mjs'
import { MemoryDatabase } from '../src/db.mjs'
import { createEmbeddingClient } from '../src/embeddings.mjs'
import { HybridMemoryService } from '../src/service.mjs'

const localConfig = {
  host: '127.0.0.1', apiToken: '', embeddingMode: 'local', embeddingApiKey: '',
  embeddingModel: 'local-test', embeddingTimeoutMs: 300,
}

async function endpoint(t, getVector) {
  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, '/v1/embeddings')
    assert.equal(req.headers.authorization, undefined)
    let body = ''
    for await (const chunk of req) body += chunk
    const { input, model } = JSON.parse(body)
    if (input === 'timeout') return
    if (input === 'redirect') {
      res.writeHead(307, { Location: '/unexpected' })
      return res.end()
    }
    res.end(JSON.stringify({ model: input === 'wrong' ? 'other' : model,
      data: [{ embedding: getVector(input) }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const db = new MemoryDatabase(':memory:')
  t.after(() => { server.closeAllConnections(); server.close(); db.close() })
  const config = loadConfig({ ...localConfig,
    embeddingBaseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' })
  return new HybridMemoryService({ db, config, embeddings: createEmbeddingClient(config.embedding) })
}
const scope = { layer: 'global' }

test('loopback only, no redirects or auth, invalid output and timeout degrade to FTS', async t => {
  for (const embeddingBaseUrl of ['https://example.org/v1', 'http://127.0.0.1/a']) {
    assert.throws(() => loadConfig({ ...localConfig, embeddingBaseUrl }), /loopback IP and \/v1/)
  }
  const svc = await endpoint(t, input => input === 'long' ? [1,2,3] : [1,0])
  await svc.create({ scope, draft: { title: 'timeout' } })
  assert.equal(svc.getStatus().embeddingState, 'degraded')
  assert.equal((await svc.list({ scope, query: 'timeout' })).total, 1)
  assert.deepEqual(await svc.embeddings.embed('ok'), Float32Array.of(1,0))
  for (const input of ['long', 'wrong', 'redirect']) assert.equal(await svc.embeddings.embed(input), null)
})

test('similarity hints are scope-local, read-only and exclude trash, self and unrelated text', async t => {
  let calls = 0
  const svc = await endpoint(t, text => {
    calls++
    return text === '苹果' ? [0,1] : [1,0]
  })
  const draft = { title: '数据库部署指南' }
  const target = { scope, id: 'source' }
  await svc.create({ ...target, draft })
  for (const id of ['clone', 'trash']) await svc.create({ scope, draft, id })
  await svc.create({ scope, draft: { title: '苹果' }, id: 'other' })
  await svc.create({ scope, draft: { title: 'database setup' }, id: 'semantic' })
  await svc.create({ scope: { layer: 'bot', botId: 'A' }, draft })
  svc.delete({ scope, id: 'trash' })
  const before = calls
  const changes = () => svc.db.db.prepare('SELECT total_changes() AS n').get().n
  const count = changes()
  assert.deepEqual(svc.similar(target).items.map(i => i.id), ['clone', 'semantic'])
  svc.embeddings = null
  assert.deepEqual(svc.similar(target).items.map(i => i.id), ['clone'])
  assert.equal(changes(), count)
  assert.equal(calls, before)
})

test('on-device Apple sentence embeddings through local HTTP, separate language spaces', {
  skip: process.env.TEST_APPLE_NL !== '1', timeout: 120000,
}, async t => {
  for (const [lang, a, b, q] of [
    ['en', 'A dog runs through the park', 'Software deployment pipeline', 'A puppy playing outside'],
    ['zh-Hans', '小狗在公园里奔跑', '数据库部署流程', '幼犬在户外玩耍'],
  ]) {
    const program = `import NaturalLanguage
      import Foundation
      let model = NLEmbedding.sentenceEmbedding(for: NLLanguage(rawValue: "${lang}"))!
      let vectors = ${JSON.stringify([a,b,q])}.map { model.vector(for: $0)! }
      print(String(data: try! JSONEncoder().encode(vectors), encoding: .utf8)!)`
    const vectors = JSON.parse(execFileSync('swift', ['-e', program], { encoding: 'utf8' }))
    const svc = await endpoint(t, input => vectors[[a,b,q].indexOf(input)])
    for (const title of [a,b]) await svc.create({ scope, draft: { title } })
    assert.equal((await svc.db.rebuildVectors(svc.embeddings)).updated, 2)
    const hits = await svc.list({ scope, query: q })
    console.log(lang, vectors[0].length, hits.mode, hits.items.map(x => x.title))
    assert.equal(hits.mode, 'semantic')
    assert.equal(hits.items[0].title, a)
  }
})
