import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { importBatches } from '../../scripts/import-kettu-memories.mjs'

test(
  'standalone loopback server handles split imports and sweeps trash before serving after restart',
  { timeout: 30000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-restart-'))
    const file = path.join(dir, 'test.db')
    const token = randomBytes(32).toString('hex')
    let child, base
    const stop = async () => {
      if (child?.exitCode == null && child?.pid && !child.signalCode) {
        const exit = once(child, 'exit')
        child.kill('SIGTERM')
        await exit
      }
    }
    t.after(async () => {
      await stop()
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const start = async () => {
      child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../src/index.mjs', import.meta.url))],
        {
          cwd: dir,
          env: { AUTO_PURGE_TRASH: 'true', API_TOKEN: token, PORT: '0', DB_PATH: file, HOST: '127.0.0.1', LOCAL_EMBEDDING: 'off' },
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      )
      base = await new Promise((resolve, reject) => {
        let out = ''
        child.once('error', reject)
        child.once('exit', () => reject(new Error('Server exited before listening')))
        child.stdout.on('data', (buf) => {
          out += buf
          const url = out.match(/http:\/\/127\.0\.0\.1:\d+/)
          if (url) resolve(url[0])
        })
      })
    }
    const request = async (route, body) => {
      const res = await fetch(base + route, {
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body,
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    await start()
    const entries = Array.from({ length: 70 }, (_, i) => ({
      scope: { layer: 'global' },
      id: 'id-' + i,
      title: '记忆' + i,
      body: '中'.repeat(3000),
      deletedAt: i < 69 ? 1 : null,
    }))
    for (const batch of importBatches(entries)) {
      assert.deepEqual((await request('/v1/import', batch)).errors, [])
    }
    assert.equal((await request('/v1/status')).trashCount, 69)
    await stop()
    await start()
    const status = await request('/v1/status')
    assert.equal(status.trashCount, 0)
    assert.equal(status.counts.global, 1)
    assert.deepEqual((await request('/v1/revisions?scopeKey=global&id=id-0')).revisions, [])
    const target = JSON.stringify({ scope: { layer: 'global' }, id: 'id-69' })
    assert.equal((await request('/v1/memory/get', target)).entry.body, entries[69].body)
    await request('/v1/memory/delete', target)
    const { trashId } = (await request('/v1/trash')).items[0]
    assert.equal((await request('/v1/trash/purge', JSON.stringify({ trashId }))).purged, true)
    await stop()
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      for (const table of ['memories', 'memory_revisions', 'memories_fts']) {
        assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
      }
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    } finally {
      db.close()
    }
  },
)
