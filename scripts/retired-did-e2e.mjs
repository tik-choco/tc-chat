// Real-browser check of docs/retired-did-keys.md: the published tc-chat and tc-storage, then this working
// tree, on one origin. Apart from the setup (git, npm), nothing outside this machine is contacted.
//
//   node scripts/retired-did-e2e.mjs [--firefox] [flow] [shared] [stop-chunk] [stop-manifest] [time]
//
// Without names, all scenes run ("flow" needs Chromium). About a minute, plus the first setup. Browsers:
// CHROMIUM_PATH and FIREFOX_PATH, or the ones that the installed Playwright manages. E2E_DIR keeps the builds.
/* global window, indexedDB, FileSystemDirectoryHandle, mist, identity */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFile, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The versions that were published when the check was written: they still store the record as blocks. */
const OLD = {
  'tc-chat': '7239d31',
  'tc-storage': 'ed44c25',
}
const TOOLS = ['playwright-core@1.65.0', '@tik-choco/mistseed@0.4.4']
const BLOCKS = 5000
const SETTLED_MS = 11_000 // a little more than in src/lib/retiredIdentities.ts

const root = resolve(import.meta.dirname, '..')
const work = resolve(process.env.E2E_DIR ?? join(tmpdir(), 'tc-chat-retired-did-e2e'))
const args = process.argv.slice(2)
const isFirefox = args.includes('--firefox')
const all = ['flow', 'shared', 'stop-chunk', 'stop-manifest', 'time']
const named = args.filter((arg) => !arg.startsWith('--'))
const scenes = named.length ? named : all.filter((scene) => !(isFirefox && scene === 'flow'))
if (scenes.some((scene) => !all.includes(scene)) || (isFirefox && scenes.includes('flow'))) {
  console.error(`Scenes: ${all.join(', ')} (flow only without --firefox)`)
  process.exit(2)
}

// ---- setup

const run = (cwd, command, ...rest) => execFileSync(command, rest, { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
const sites = {}
for (const [app, commit] of Object.entries(OLD)) {
  const source = join(work, `${app}-${commit}`)
  sites[app] = join(source, 'e2e-dist')
  if (existsSync(join(sites[app], 'index.html'))) continue
  if (!existsSync(join(source, '.git'))) run(root, 'git', 'clone', '-q', `https://github.com/tik-choco/${app}`, source)
  run(source, 'git', 'checkout', '-q', commit)
  run(source, 'npm', 'ci', '--ignore-scripts', '--silent')
  run(source, 'npx', 'vite', 'build', `--base=/${app}/`, '--outDir', sites[app], '--logLevel', 'error')
}
const tools = join(work, 'tools')
mkdirSync(tools, { recursive: true })
writeFileSync(join(tools, 'package.json'), '{"private":true}')
if (!existsSync(join(tools, 'node_modules/playwright-core'))) run(tools, 'npm', 'i', '--ignore-scripts', '--silent', ...TOOLS)

sites.new = join(work, 'new')
run(root, 'npx', 'vite', 'build', '--base=/tc-chat/', '--outDir', sites.new, '--emptyOutDir', '--logLevel', 'error')
// A page on the same origin with this tree's modules, to prepare and inspect the data and to act as the peer.
sites.lab = join(work, 'lab')
const labSource = join(work, 'lab-src')
mkdirSync(labSource, { recursive: true })
writeFileSync(join(labSource, 'index.html'), '<!doctype html><meta charset=utf-8><script type=module src=./lab.ts></script>')
const src = (file) => JSON.stringify(join(root, 'src', file))
writeFileSync(join(labSource, 'lab.ts'), `
import * as mist from ${src('lib/mistClient')};
import { sweepOrphanedIdentities } from ${src('lib/retiredIdentities')};
import { resolveSharedIdentity } from ${src('lib/identityStorage')};
import { createDidIdentity } from ${src('crypto/didIdentity')};
Object.assign(window, { mist, identity: { sweepOrphanedIdentities, resolveSharedIdentity, createDidIdentity } });
`)
const load = (path) => import(pathToFileURL(path).href)
const { build } = await load(join(root, 'node_modules/vite/dist/node/index.js'))
await build({ configFile: false, root: labSource, base: '/lab/', logLevel: 'error', build: { outDir: sites.lab, emptyOutDir: true } })
const playwright = await load(join(tools, 'node_modules/playwright-core/index.mjs'))
const { LocalRelays, isolatedArgs } = await load(join(tools, 'node_modules/@tik-choco/mistseed/dist/testing.js'))

// ---- helpers

const POINTER = 'tc-shared-did-identity-cid-v1'
const MIRROR = 'tc-chat-did-identity-v1'
const CHAT = '/tc-chat/#/e2e-dummy-room'
const BLOCK = 'mistlib-blocks/'
const kvFile = (key) => 'mistlib-meta/m_' + Buffer.from(key).toString('hex')
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.json': 'application/json', '.svg': 'image/svg+xml',
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(what, ms, check) {
  for (const end = Date.now() + ms; ;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`timeout: ${what}`)
    await sleep(200)
  }
}
const difference = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key])
  .map((key) => (a[key] === undefined ? '+' : b[key] === undefined ? '-' : '~') + key)
const removed = (a, b) => difference(a.files, b.files).filter((change) => change[0] === '-').map((change) => change.slice(1)).sort()
const blockNames = (...cids) => cids.map((cid) => BLOCK + cid).sort()
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const retired = (state) => Object.entries(state.files)
  .filter(([name]) => name.startsWith(kvFile('tc-retired-did-identity-v1:'))).map(([, content]) => content)
const local = (page, key) => page.evaluate((name) => localStorage.getItem(name), key)

/** Every file of the origin's private file system (one character per byte) and localStorage. */
const snapshot = (page) => page.evaluate(async () => {
  const files = {}
  for await (const [folder, dir] of (await navigator.storage.getDirectory()).entries()) {
    if (dir.kind !== 'directory') continue
    for await (const [name, handle] of dir.entries()) {
      const bytes = await handle.getFile().then((file) => file.arrayBuffer()).catch((error) => {
        if (error.name !== 'NotFoundError') throw error // deleted since it was listed
      })
      if (!bytes) continue
      let content = ''
      for (const byte of new Uint8Array(bytes)) content += String.fromCharCode(byte)
      files[`${folder}/${name}`] = content
    }
  }
  return { files, local: { ...localStorage } }
})

async function startScene(name) {
  let chat = sites['tc-chat']
  const server = createServer((request, response) => {
    const [, app, path] = new URL(request.url, 'http://localhost').pathname.match(/^\/(tc-chat|tc-storage|lab)\/([\w./-]*)$/) ?? []
    if (!app || path.includes('..')) return response.writeHead(404).end()
    const file = join(app === 'tc-chat' ? chat : sites[app], path || 'index.html')
    readFile(file, (error, body) => (error ? response.writeHead(404).end() : response
      .writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body)))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://localhost:${server.address().port}`
  const browser = isFirefox
    // LocalRelays does not fit Firefox. A dead proxy keeps it on this machine.
    ? await playwright.firefox.launch({ executablePath: process.env.FIREFOX_PATH, proxy: { server: 'http://127.0.0.1:9', bypass: 'localhost' } })
    : await playwright.chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: isolatedArgs(base) })
  const relays = new LocalRelays()
  const lines = []
  const scene = {
    failed: false,
    log: (line) => lines.push(`     ${line}`),
    check(what, ok, detail = '') {
      lines.push(`${ok ? 'ok  ' : 'FAIL'} ${what} ${detail}`)
      if (!ok) scene.failed = true
    },
    useNewChat() { chat = sites.new },
    async context() {
      const context = await browser.newContext({ serviceWorkers: 'block' })
      if (!isFirefox) await relays.isolate(context, base)
      return context
    },
    async open(context, path, init) {
      const page = await context.newPage()
      if (init) await page.addInitScript(...init)
      await page.goto(base + path)
      if (path === '/lab/') await page.waitForFunction(() => window.mist, null, { timeout: 10_000 })
      return page
    },
    async stop(error) {
      if (error) scene.check('the scene runs to its end', false, error.stack)
      console.log(`== ${name}${isFirefox ? ' (firefox)' : ''}\n${lines.join('\n')}`)
      await browser.close()
      server.close()
      return !scene.failed
    },
  }
  return scene
}

/** The published chat creates DID A, the user has some files, and the published storage replaces the shared DID with B. */
async function oldApps(scene, { whileOldChat, withBackupOfB } = {}) {
  const user = await scene.context()
  await user.addInitScript(() => localStorage.setItem('tc-chat:username', 'dummy'))
  let page = await scene.open(user, CHAT)
  const rootA = await until('the old chat shares a DID', 30_000, () => local(page, POINTER))
  const A = await local(page, MIRROR)
  await whileOldChat?.(rootA, A)
  await page.close()

  page = await scene.open(user, '/lab/')
  const files = await page.evaluate(async () => {
    await mist.getNode()
    const bytes = (text) => new TextEncoder().encode(text)
    const record = async () => bytes(JSON.stringify(await identity.createDidIdentity()))
    const added = {
      profile: await mist.storage_add('tc-shared', bytes(JSON.stringify({ name: 'dummy', about: 'x'.repeat(300) }))),
      notes: await mist.storage_add('did-identity.json', bytes('my own notes '.repeat(30))),
      pinnedKey: await mist.storage_add_pinned('did-identity.json', await record()),
      otherName: await mist.storage_add('backup.json', await record()),
      photo: await mist.storage_add('photo.jpg', new Uint8Array(1_500_000).fill(7)),
    }
    // Keys whose manifest is gone: nobody can tell who stored them.
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mistlib-blocks')
    for (const name of ['backup.json', 'tc-shared']) {
      const cid = await mist.storage_add(name, await record())
      const manifest = await (await (await dir.getFileHandle(cid)).getFile()).text()
      added[`unknown ${name}`] = manifest.match(/bafkrei[a-z2-7]{52}/)[0]
      await dir.removeEntry(cid)
    }
    return added
  })
  await page.close()

  page = await scene.open(user, '/tc-storage/')
  const rootB = await until('the old storage replaces the DID', 40_000, async () => {
    const pointer = await local(page, POINTER)
    return pointer !== rootA && pointer
  })
  const B = await local(page, 'tc-storage-did-identity-v1')
  await page.close()

  page = await scene.open(user, '/lab/')
  if (withBackupOfB) {
    files.backupOfB = await page.evaluate(async (json) => {
      await mist.getNode()
      return mist.storage_add('my-backup.json', new TextEncoder().encode(json))
    }, B)
  }
  await sleep(SETTLED_MS)
  const before = await snapshot(page)
  await page.close()
  const chunkOf = (cid) => before.files[BLOCK + cid].match(/bafkrei[a-z2-7]{52}/)[0]
  const old = { user, files, before, A, B, rootA, rootB, chunkA: chunkOf(rootA), chunkB: chunkOf(rootB) }
  scene.check('the old storage replaced the DID, and the key of the old one is left in a block',
    JSON.parse(A).did !== JSON.parse(B).did && before.files[BLOCK + old.chunkA] === A)
  scene.useNewChat()
  return old
}

const oldBlocksGone = (page, old) => until('the blocks of the old DID are deleted', 20_000, async () => {
  const { files } = await snapshot(page)
  return !files[BLOCK + old.rootA] && !files[BLOCK + old.chunkA]
})

function checkKept(scene, old, state, expectedRemoved) {
  scene.check('only the expected blocks are gone', same(removed(old.before, state), blockNames(...expectedRemoved)))
  scene.check('no file was changed; only the current and the retired key were added',
    same(difference(old.before.files, state.files).filter((change) => change[0] !== '-').map((change) => change[0]), ['+', '+']))
  scene.check('the files of the user and the keys of unknown origin are the same',
    Object.values(old.files).every((cid) => state.files[BLOCK + cid] && state.files[BLOCK + cid] === old.before.files[BLOCK + cid]))
  const pins = kvFile('pins')
  scene.check('the pins are the same', !!state.files[pins] && state.files[pins] === old.before.files[pins])
  scene.check('the current DID is the shared one', state.local[MIRROR] === old.B &&
    state.files[kvFile('tc-shared-did-identity-v1')] === old.B && state.local[POINTER] === 'kv:tc-shared-did-identity-v1')
  scene.check('exactly the key of the old DID was retired', same(retired(state), [old.A]))
  scene.log(`changed in localStorage: ${difference(old.before.local, state.local).join(' ')}`)
}

// ---- scenes

const scenarios = {
  /** The whole sequence, with a real peer that knows the CIDs. */
  async flow(scene) {
    const peer = await scene.open(await scene.context(), '/lab/')
    await peer.evaluate(async () => { await mist.getNode(); await mist.joinAppRoom('e2e-dummy-room') })
    const get = (cid) => peer.evaluate((name) => Promise.race([
      mist.storage_get(name).then((bytes) => new TextDecoder().decode(bytes), (error) => `FAILED ${error}`),
      new Promise((done) => setTimeout(() => done('TIMEOUT'), 10_000)),
    ]), cid)
    const old = await oldApps(scene, {
      async whileOldChat(rootA, A) {
        scene.check('control: a peer reads the key from the old chat',
          await until('the peer reads the key', 25_000, async () => (await get(rootA)) === A))
        // What the peer fetched is stored there too; the later reads must not find it.
        await peer.evaluate(async () => {
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mistlib-blocks')
          const names = []
          for await (const name of dir.keys()) names.push(name)
          for (const name of names) await dir.removeEntry(name)
        })
      },
    })
    let page = await scene.open(old.user, CHAT)
    await oldBlocksGone(page, old)
    await sleep(1500)
    const after = await snapshot(page)
    checkKept(scene, old, after, [old.rootA, old.chunkA, old.rootB, old.chunkB])
    scene.check('control: the peer reads the profile from the new chat',
      await until('the peer reads the profile', 20_000, async () => (await get(old.files.profile)).includes('dummy')))
    const answers = await Promise.all([old.rootA, old.rootB].map(get))
    scene.check('the peer reads neither key', answers.every((answer) => /^(FAILED|TIMEOUT)/.test(answer)),
      answers.map((answer) => answer.slice(0, 40)).join(' | '))
    await page.close()
    page = await scene.open(old.user, CHAT)
    await sleep(4000)
    scene.check('the next start changes no file', !difference(after.files, (await snapshot(page)).files).length)
  },

  /** A file of the user has the content of the current record, so both share a block. */
  async shared(scene) {
    const old = await oldApps(scene, { withBackupOfB: true })
    let page = await scene.open(old.user, CHAT)
    await oldBlocksGone(page, old)
    await sleep(1500)
    const state = await snapshot(page)
    checkKept(scene, old, state, [old.rootA, old.chunkA])
    await page.close()
    page = await scene.open(old.user, '/lab/')
    scene.check('the file of the user can still be opened', old.B === await page.evaluate(async (cid) => {
      await mist.getNode()
      return new TextDecoder().decode(await mist.storage_get(cid))
    }, old.files.backupOfB))
  },

  'stop-chunk': (scene) => stop(scene, 'chunkA'),
  'stop-manifest': (scene) => stop(scene, 'rootA'),

  /** How long the search takes among thousands of blocks of up to 160 kB. */
  async time(scene) {
    const context = await scene.context()
    const setup = await scene.open(context, '/lab/')
    await setup.evaluate(async (count) => {
      await mist.getNode()
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mistlib-blocks', { create: true })
      const cid = (prefix) => prefix + [...crypto.getRandomValues(new Uint8Array(52))]
        .map((byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte & 31]).join('')
      const write = async (name, content) => {
        const file = await (await dir.getFileHandle(name, { create: true })).createWritable()
        await file.write(content)
        await file.close()
      }
      let next = 0
      await Promise.all(Array.from({ length: 16 }, async () => {
        while (next < count / 2) {
          const index = next++
          const chunk = cid('bafkrei')
          await write(chunk, new Uint8Array(index % 5 ? (index % 5) * 40_000 : 300).fill(65))
          await write(cid('bafyrei'), `\u00a3dnameitc-shared${chunk}`)
        }
      }))
    }, BLOCKS)
    /** Milliseconds, deleted blocks and the longest delay of a 10 ms timer, on a new page. */
    const measure = async (what, stopAtManifest = false) => {
      const page = await scene.open(context, '/lab/')
      const result = await page.evaluate(async ([name, stopped]) => {
        await mist.getNode()
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('mistlib-blocks')
        const count = async () => { let sum = 0; for await (const entry of dir.keys()) if (entry) sum++; return sum }
        if (stopped) {
          const remove = FileSystemDirectoryHandle.prototype.removeEntry
          FileSystemDirectoryHandle.prototype.removeEntry = function (entry, ...rest) {
            if (entry.startsWith('bafyrei')) throw new Error('stopped by the check')
            return remove.call(this, entry, ...rest)
          }
        }
        const before = await count()
        let delay = 0
        let last = performance.now()
        const timer = setInterval(() => {
          const now = performance.now()
          delay = Math.max(delay, now - last - 10)
          last = now
        }, 10)
        const start = performance.now()
        await identity[name]()
        const ms = Math.round(performance.now() - start)
        clearInterval(timer)
        return { ms, deleted: before - (await count()), delay: Math.round(delay) }
      }, [what, stopAtManifest])
      await page.close()
      return result
    }
    const repeat = async (what) => JSON.stringify([await measure(what), await measure(what), await measure(what)])
    const addRecord = (share) => setup.evaluate(async ([shared, key]) => {
      const cid = await mist.storage_add('tc-shared', new TextEncoder().encode(JSON.stringify(await identity.createDidIdentity())))
      if (shared) localStorage.setItem(key, cid)
      return cid
    }, [share, POINTER])

    scene.log(`${BLOCKS} blocks, nothing to move: ${await repeat('sweepOrphanedIdentities')}`)
    await addRecord(true)
    const migration = await measure('resolveSharedIdentity')
    scene.check('the shared record is moved', migration.deleted === 2, JSON.stringify(migration))
    scene.log(`later starts: ${await repeat('resolveSharedIdentity')}`)

    const cid = await addRecord(false)
    await setup.evaluate((name) => new Promise((done, fail) => {
      const request = indexedDB.open('dummy-app', 3)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('notes')
        for (let index = 0; index < 500; index++) store.put({ text: 'n'.repeat(5000), blob: new Blob(['b'.repeat(9000)]) }, index)
        store.put({ deep: [new Map([['file', { cid: name }]])] }, 'reference')
      }
      request.onsuccess = () => { request.result.close(); done() }
      request.onerror = () => fail(request.error)
    }), cid)
    await sleep(SETTLED_MS)
    const kept = await measure('sweepOrphanedIdentities')
    scene.check('a record that IndexedDB of another app names is kept', kept.deleted === 0, JSON.stringify(kept))
    await setup.evaluate(() => new Promise((done) => {
      const request = indexedDB.open('dummy-app')
      request.onsuccess = () => {
        const deletion = request.result.transaction('notes', 'readwrite').objectStore('notes').delete('reference')
        deletion.onsuccess = () => { request.result.close(); done() }
      }
    }))
    const partly = await measure('sweepOrphanedIdentities', true)
    scene.check('a retired record is moved, stopping before its manifest', partly.deleted === 1, JSON.stringify(partly))
    const rest = await measure('sweepOrphanedIdentities')
    scene.check('the manifest is deleted on the next start', rest.deleted === 1, JSON.stringify(rest))
  },
}

/** The page is closed while the deletion of `target` is under way, as when a tab is killed. */
async function stop(scene, target) {
  const old = await oldApps(scene)
  let page = await scene.open(old.user, CHAT, [(name) => {
    const remove = FileSystemDirectoryHandle.prototype.removeEntry
    FileSystemDirectoryHandle.prototype.removeEntry = function (entry, ...rest) {
      if (entry !== name) return remove.call(this, entry, ...rest)
      window.stuck = true
      return new Promise(() => {})
    }
  }, old[target]])
  await page.waitForFunction(() => window.stuck, null, { timeout: 20_000 })
  const stopped = await snapshot(page)
  await page.close()
  scene.check('when it stops, the key is in the key-value store', same(retired(stopped), [old.A]))
  scene.check('when it stops, the expected blocks are left', !!stopped.files[BLOCK + old.rootA] &&
    !!stopped.files[BLOCK + old.chunkA] === (target === 'chunkA'))
  page = await scene.open(old.user, CHAT)
  await oldBlocksGone(page, old)
  checkKept(scene, old, await snapshot(page), [old.rootA, old.chunkA, old.rootB, old.chunkB])
}

async function runScene(name) {
  const scene = await startScene(name)
  return scenarios[name](scene).then(() => scene.stop(), (error) => scene.stop(error))
}

// The measurement runs alone, so that the other scenes do not slow it down.
const results = await Promise.all(scenes.filter((name) => name !== 'time').map(runScene))
if (scenes.includes('time')) results.push(await runScene('time'))
process.exit(results.every(Boolean) ? 0 : 1)
