// Fails unless exactly one @tik-choco/mistlib and one @tik-choco/mistlib-web are
// installed, each at the version in package-lock.json. `npm ls` alone is not
// enough: it succeeds when a nested dependency brings its own second engine.
// Usage: node scripts/check-mistlib-pair.mjs [project directory]
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] ?? '.'
const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'))
const locked = readJson('package-lock.json').packages
let failed = false

for (const name of ['@tik-choco/mistlib', '@tik-choco/mistlib-web']) {
  const expected = locked[`node_modules/${name}`]?.version
  const installed = globSync(`node_modules/{,**/node_modules/}${name}/package.json`, { cwd: root })
    .map((path) => ({ path, version: readJson(path).version }))

  if (expected && installed.length === 1 && installed[0].version === expected) {
    console.log(`${name} ${expected}`)
    continue
  }
  failed = true
  console.error(`${name}: expected one copy at ${expected ?? '(not in lockfile)'}, found ${installed.length}`)
  for (const { path, version } of installed) console.error(`  ${version} ${path}`)
}

if (failed) process.exit(1)
