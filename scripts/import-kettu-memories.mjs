#!/usr/bin/env node
/**
 * Migrates Kettu's built-in local Markdown memories (global + projects + bots)
 * into a running kettu-hybrid-memory server via POST /v1/import.
 *
 * Usage:
 *   node scripts/import-kettu-memories.mjs --memory-root DIR --dry-run
 */
import fs from 'node:fs'
import { scopeKeyOf } from '../server/src/db.mjs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { validateDraft, validateId, validateScope, validateSource } from '../server/src/service.mjs'
import { validateServerUrl } from '../server/src/config.mjs'

function parseArgs(argv) {
  const out = {
    memoryRoot: '',
    url: '',
    token: process.env.API_TOKEN || '',
    dryRun: false,
    overwrite: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--overwrite') out.overwrite = true
    else if (arg === '--url' && argv[i + 1]) out.url = argv[++i]
    else if (arg === '--verify') out.verify = true
    else if (arg === '--apply') out.apply = true
    else if (arg === '--project-map' && argv[i + 1]) out.projectMap = argv[++i]
    else if (arg === '--memory-root' && argv[i + 1]) out.memoryRoot = argv[++i]
    else throw new Error('Unknown or incomplete option: ' + arg)
  }
  if (!out.memoryRoot || [out.dryRun, out.apply, out.verify].filter(Boolean).length !== 1 ||
      (!out.dryRun && !out.url) || (out.overwrite && !out.apply))
    throw new Error('Specify --memory-root and --dry-run, --verify or --apply. Network operations require --url.')
  out.url = out.url.replace(/\/+$/, '')
  return out
}

function unquoteYaml(val) {
  const s = val.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      return JSON.parse(s)
    } catch {
      return s.slice(1, -1)
    }
  }
  return s === 'null' || s === '~' ? null : s
}

function parseMemoryMarkdown(id, raw) {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  const fields = {}
  let bodyStart = 0
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (['---', '...'].includes(lines[i].trim())) {
        bodyStart = i + 1
        break
      }
      const colon = lines[i].indexOf(':')
      if (colon > 0) {
        const key = lines[i].slice(0, colon).trim()
        const val = lines[i].slice(colon + 1).trim()
        fields[key] = unquoteYaml(val)
      }
    }
  }
  if (!bodyStart && lines[0]?.trim() === '---') throw new Error('Unclosed frontmatter in ' + id)
  const body = lines
    .slice(bodyStart)
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()
  const createdMs = fields.created ? Date.parse(fields.created) : Date.now()
  const updatedMs = fields.updated ? Date.parse(fields.updated) : createdMs

  if (!Number.isFinite(createdMs) || !Number.isFinite(updatedMs) || createdMs < 0 || updatedMs < 0)
    throw new Error('Invalid timestamp in ' + id)
  const deleted = fields.deletedAt ?? fields.deleted
  const deletedAt =
    deleted == null ? null : /^\d+$/.test(deleted) ? Number(deleted) : Date.parse(deleted)
  if (deletedAt !== null && (!Number.isSafeInteger(deletedAt) || deletedAt < 0))
    throw new Error('Invalid deletedAt in ' + id)
  return {
    id,
    deletedAt,
    title: String(fields.title || id),
    description: String(fields.description || ''),
    body,
    createdAt: createdMs,
    updatedAt: updatedMs,
    source: {
      agentId: typeof fields.agent === 'string' ? fields.agent : null,
      sessionId: typeof fields.session === 'string' ? fields.session : null,
    },
  }
}

function readMdEntriesInDir(dir, scope) {
  if (!fs.existsSync(dir)) return []
  const items = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue
    const id = name.slice(0, -3)
    const file = path.join(dir, name)
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected regular file: ' + file)
    try {
      const item = parseMemoryMarkdown(validateId(id), fs.readFileSync(file, 'utf8'))
      validateDraft(item)
      validateSource(item.source)
      items.push({ scope: validateScope(scope), ...item })
    } catch (err) {
      throw new Error(file + ': ' + err.message)
    }
  }
  return items
}

export function collectKettuMemories(memoryRoot, projectMap = {}) {
  const entries = []
  for (const dir of [memoryRoot, ...['global', 'projects', 'bots'].map(d => path.join(memoryRoot, d))]) {
    if ((dir === memoryRoot || fs.existsSync(dir)) && !fs.lstatSync(dir).isDirectory())
      throw new Error('Expected real directory: ' + dir)
  }
  if (!projectMap || typeof projectMap !== 'object' || Array.isArray(projectMap))
    throw new Error('Expected project map object')

  // 1. Global memories
  entries.push(...readMdEntriesInDir(path.join(memoryRoot, 'global'), { layer: 'global' }))

  // Kettu can disambiguate projects using its registry and repo identity.
  // A Markdown folder or a basename alone cannot reconstruct that registry.
  const projectsDir = path.join(memoryRoot, 'projects')
  const projects = new Map()
  const conflicts = []
  if (fs.existsSync(projectsDir)) {
    for (const folder of fs.readdirSync(projectsDir)) {
      const full = path.join(projectsDir, folder)
      if (fs.lstatSync(full).isSymbolicLink()) throw new Error('Refusing symlink: ' + full)
      if (!fs.lstatSync(full).isDirectory()) continue
      if (!fs.readdirSync(full).some((name) => name.endsWith('.md') && name !== 'MEMORY.md'))
        continue
      const file = path.join(full, 'project.json')
      if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) throw new Error('Invalid project.json')
      const meta = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
      const key = Object.hasOwn(projectMap, folder) ? projectMap[folder] : meta.projectKey
      if (typeof key !== 'string' || !key.trim()) {
        conflicts.push(
          'Missing projectKey for ' + folder + ' (' + (meta.path || 'unknown path') + ')',
        )
      } else if (projects.has(key)) {
        conflicts.push(
          'Duplicate projectKey ' + key + ' for ' + projects.get(key).folder + ' and ' + folder,
        )
      } else {
        const projectName = meta.path ? path.basename(meta.path) : folder
        projects.set(key, { folder, full, projectName })
      }
    }
  }
  if (conflicts.length)
    throw new Error(
      conflicts.join('\n') + '\nSupply --project-map with the exact Kettu keys before import.',
    )
  for (const [projectKey, project] of projects) {
    entries.push(
      ...readMdEntriesInDir(project.full, {
        layer: 'project',
        projectKey,
        projectName: project.projectName,
      }),
    )
  }

  // 3. Bot memories
  const botsDir = path.join(memoryRoot, 'bots')
  if (fs.existsSync(botsDir)) {
    for (const botId of fs.readdirSync(botsDir)) {
      const full = path.join(botsDir, botId)
      if (fs.lstatSync(full).isSymbolicLink()) throw new Error('Refusing symlink: ' + full)
      if (!fs.lstatSync(full).isDirectory()) continue
      entries.push(
        ...readMdEntriesInDir(full, {
          layer: 'bot',
          botId,
          botName: botId,
        }),
      )
    }
  }

  return entries
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const mapping = opts.projectMap ? JSON.parse(fs.readFileSync(opts.projectMap, 'utf8')) : {}
  const entries = collectKettuMemories(opts.memoryRoot, mapping)
  if (!entries.length) throw new Error('No Markdown memories found')
  const bodies = importBatches(entries, opts.overwrite)
  console.log(`Discovered ${entries.length} Kettu memories under ${opts.memoryRoot}`)
  for (const e of entries) {
    const scopeLabel =
      e.scope.layer === 'global'
        ? 'global'
        : e.scope.layer === 'project'
          ? `project:${e.scope.projectKey}`
          : `bot:${e.scope.botId}`
    console.log(`  - [${scopeLabel}] ${e.id}`)
  }

  if (opts.dryRun) {
    console.log('Dry-run complete (nothing uploaded).')
    return
  }
  if (!opts.token) {
    console.error('Error: set API_TOKEN in the environment.')
    process.exit(1)
  }

  validateServerUrl(opts.url)
  if (opts.verify) {
    const res = await fetch(opts.url + '/v1/export?includeDeleted=true', {
      redirect: 'error', headers: { authorization: 'Bearer ' + opts.token },
    })
    if (!res.ok) throw new Error('Export failed, HTTP ' + res.status)
    const key = e => JSON.stringify([scopeKeyOf(e.scope), e.id])
    const remote = new Map((await res.json()).entries.map(e => [key(e), e]))
    let mismatches = 0
    for (const item of entries) {
      const match = remote.get(key(item))
      const draft = validateDraft(item)
      if (!match || match.deletedAt !== item.deletedAt ||
          Object.keys(draft).some(k => draft[k] !== match[k]) ||
          ['agentId', 'sessionId'].some(k => match.source?.[k] !== item.source[k])) {
        console.error('Missing or different', key(item))
        mismatches++
      }
      remote.delete(key(item))
    }
    console.log({ expected: entries.length, mismatches, additional: remote.size })
    if (mismatches || remote.size) process.exitCode = 1
    return
  }
  for (const [index, body] of bodies.entries()) {
    const res = await fetch(`${opts.url}/v1/import`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.token}` },
      body,
    })
    const result = await res.json()
    console.log(`Batch ${index + 1}/${bodies.length}`, result)
    if (!res.ok || !Array.isArray(result.errors) || result.errors.length) {
      throw new Error(
        'Import incomplete. Correct errors and rerun without --overwrite to skip existing IDs.',
      )
    }
  }
}

export function importBatches(entries, overwrite = false, maxBytes = 512 * 1024) {
  const batches = []
  const encode = (entries) => JSON.stringify({ entries, overwrite })
  const base = Buffer.byteLength(encode([]))
  let batch = []
  let bytes = base
  for (const item of entries) {
    const size = Buffer.byteLength(JSON.stringify(item))
    if (size + base > maxBytes) throw new Error('Entry exceeds request limit: ' + item.id)
    if (bytes + size + (batch.length ? 1 : 0) > maxBytes) {
      batches.push(encode(batch))
      batch = []
      bytes = base
    }
    bytes += size + (batch.length ? 1 : 0)
    batch.push(item)
  }
  if (batch.length) batches.push(encode(batch))
  return batches
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
