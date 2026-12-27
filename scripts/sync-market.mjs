#!/usr/bin/env node
// Repin docs/market/index.json to the current commit, version and engines after a release commit.
// Usage: npm run market:pin
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const indexPath = join(root, 'docs', 'market', 'index.json')
const index = JSON.parse(readFileSync(indexPath, 'utf8'))
const plugin = index.plugins.find((entry) => entry.name === pkg.name)
if (!plugin) throw new Error(`docs/market/index.json has no plugin named ${pkg.name}`)

const commit = git(['rev-parse', 'HEAD'])
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`unexpected git HEAD: ${commit}`)
const timestamp = Number(git(['show', '-s', '--format=%ct', 'HEAD']))

plugin.versions = [
  {
    version: pkg.version,
    publishTimestamp: timestamp,
    source: { type: 'git', url: 'https://github.com/TKMYM/dsh-opencode-cli', commit },
    engines: { dsh: pkg.engines.dsh },
  },
]
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
console.log(`Pinned ${pkg.name}@${pkg.version} to ${commit} (${new Date(timestamp * 1000).toISOString()})`)
console.log('Next: commit docs/market/index.json and push; then enable GitHub Pages from main /docs.')
