import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const manifest = JSON.parse(readFileSync('plugin/plugin.json', 'utf8'))
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const versions = [manifest.version, lock.version, lock.packages[''].version]
if (!/^\d+\.\d+\.\d+$/.test(version) || versions.some((v) => v !== version))
  throw new Error('Set matching versions in package.json, package-lock.json and plugin/plugin.json')

// Catch stale marketplace links or missing release notes before uploading artifacts.
const notes = readFileSync('CHANGELOG.md', 'utf8').split(/^# /m)
  .filter((part) => part.startsWith(version + '\n'))
if (notes.length !== 1 || !notes[0].slice(version.length).trim())
  throw new Error('Expected one nonempty CHANGELOG section for ' + version)
const kettu = manifest.extensions['sh.kettu']
for (const [locale, copy] of Object.entries(kettu.locales)) {
  if (copy.title !== kettu.title[locale] || copy.description !== kettu.description[locale])
    throw new Error('Inconsistent plugin metadata for ' + locale)
}
const { description, about } = kettu.locales.zh
// Marketplace splits its default summary and detail at the ASCII full stop.
if (manifest.description !== description.replace(/。$/, '') + '. ' + about)
  throw new Error('Marketplace summary or introduction differs from the Chinese locale')
for (const file of ['plugin/plugin.json', 'plugin/README.md']) {
  const copy = readFileSync(file, 'utf8')
  for (const [, linked] of copy.matchAll(/(?:releases\/tag\/v|blob\/v|ghcr\.io\/rladmsrl\/kettu-hybrid-memory:)(\d+\.\d+\.\d+)/g))
    if (linked !== version) throw new Error('Stale version link in ' + file + ': ' + linked)
}
const name = 'kettu-hybrid-memory-' + version
const files = [
  'package.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  '.gitignore',
  '.github/workflows/release.yml',
  'OPERATIONS.md',
  'ROADMAP.md',
  'scripts/archive.py',
  'scripts/setup.mjs',
  'scripts/snapshot.mjs',
  'server/web/app.css',
  'server/web/app.js',
  'server/web/intelligence.js',
  'server/web/controls.js',
  'server/web/usage.js',
  'docs/ai-setup.md',
  'docs/local-semantic.md',
  'server/test/mock-models.mjs',
  'server/web/index.html',
  'README.md',
  'CHANGELOG.md',
  'BENCHMARK.md',
  'Dockerfile',
  'docker-compose.yml',
  '.env.example',
  '.dockerignore',
  'plugin/README.md',
  'plugin/plugin.json',
  'plugin/script.js',
  'plugin/LICENSE',
  'plugin/assets/icon.png',
  'plugin/assets/sidebar-icon.svg',
  'scripts/icon.svg',
  'scripts/bundle.mjs',
  'scripts/benchmark.mjs',
  'scripts/import-kettu-memories.mjs',
  'scripts/reindex.mjs',
  'scripts/fetch-model.mjs',
  'package-lock.json',
  ...[
    'ai-schema',
    'connections',
    'optimization',
    'models',
    'intelligence',
    'judgment',
    'config',
    'db',
    'embeddings',
    'http',
    'index',
    'rules',
    'organize',
    'search',
    'service',
    'similar',
    'local-semantic',
  ].map((n) => 'server/src/' + n + '.mjs'),
  ...[
    'intelligence',
    'db-search',
    'http-api',
    'import',
    'organize',
    'restart',
    'local-vector',
    'local-semantic',
    'snapshot',
    'deployment',
  ].map((n) => 'server/test/' + n + '.test.mjs'),
]
mkdirSync('dist', { recursive: true })
execFileSync('python3', ['scripts/archive.py', name, ...files], { stdio: 'inherit' })
for (const file of [name + '.tar.gz', name + '-plugin.zip']) {
  const digest = createHash('sha256')
    .update(readFileSync('dist/' + file))
    .digest('hex')
  writeFileSync('dist/' + file + '.sha256', digest + '  ' + file + '\n')
  console.log(file, digest)
}
