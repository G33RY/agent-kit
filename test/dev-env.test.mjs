import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { parseConfig, withManagedBlock, fill, placeholders, ConfigError, BLOCK_BEGIN, BLOCK_END, PORT_BASE, PORTS_PER_SLOT } from '../templates/dev-env/dev-env.mjs'

const TEMPLATE = path.resolve(import.meta.dirname, '../templates/dev-env')
const SERVER = path.resolve(import.meta.dirname, 'fixtures/dev-env/server.mjs')
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-state-'))
after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-test-'))
const LOCK = { name: 't', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 't', version: '1.0.0' } } }

// A project with the engine, an npm lockfile without dependencies and a config
// whose servers are the fixture server in the given modes.
function project(config = {}, { dev = 'healthy', prod = 'healthy' } = {}) {
	const dir = tmp()
	fs.copyFileSync(path.join(TEMPLATE, 'dev-env.mjs'), path.join(dir, 'dev-env.mjs'))
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }))
	fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(LOCK))
	const base = {
		env: { vars: { PORT: '{{PORT}}', APP_NAME: 'slot{{SLOT}}' } },
		dev: { run: `node ${SERVER} ${dev}` },
		build: { run: 'echo built > build.txt' },
		prod: { run: `node ${SERVER} ${prod}`, env: { PORT: '{{PORT_1}}', APP_NAME: 'prod' } },
		ready: { routes: [{ path: '/', expect: 'hello' }], timeoutSec: 20 },
		checks: [{ name: 'ok', run: 'true' }],
	}
	fs.writeFileSync(path.join(dir, 'dev-env.json'), JSON.stringify({ ...base, ...config }, null, '\t'))
	return dir
}

const envFor = (extra = {}) => ({ ...process.env, DEV_ENV_STATE_DIR: stateDir, ...extra })
function run(dir, ...args) {
	const started = Date.now()
	const r = spawnSync(process.execPath, [path.join(dir, 'dev-env.mjs'), ...args], { cwd: dir, env: envFor(), encoding: 'utf8', timeout: 120_000 })
	return { code: r.status, out: r.stdout + r.stderr, ms: Date.now() - started }
}
function runAsync(dir, ...args) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [path.join(dir, 'dev-env.mjs'), ...args], { cwd: dir, env: envFor() })
		let out = ''
		child.stdout.on('data', (d) => (out += d))
		child.stderr.on('data', (d) => (out += d))
		child.on('exit', (code) => resolve({ code, out }))
	})
}
const ok = (r) => assert.equal(r.code, 0, r.out)
const prepared = (config, modes) => {
	const dir = project(config, modes)
	ok(run(dir, 'install'))
	ok(run(dir, 'env'))
	return dir
}
const slotOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.dev-env/state.json'), 'utf8')).slot
const portOf = (dir) => PORT_BASE + PORTS_PER_SLOT * slotOf(dir)
const cleanup = (t, dir) => t.after(() => {
	run(dir, 'stop')
	fs.rmSync(dir, { recursive: true, force: true })
})

test('config: unknown keys, bad placeholders and non-"/" routes are refused with the reason', () => {
	assert.throws(() => parseConfig('{"chekcs": []}'), (e) => e instanceof ConfigError && /unknown key "chekcs"/.test(e.message))
	assert.throws(() => parseConfig('{"ready": {"routes": ["notes"]}}'), /must start with "\/"/)
	assert.throws(() => parseConfig('nope'), /not valid JSON/)
	assert.throws(() => fill('x {{PROT}}', placeholders('/w', 2)), /unknown placeholder \{\{PROT\}\}/)
	assert.equal(fill('{{PORT}} {{PORT_1}} {{PORT_9}} {{SLOT}} {{DIR}}', placeholders('/w', 2)), '26020 26021 26029 2 /w')
	assert.deepEqual(parseConfig('{}').ready.routes, [{ path: '/', expect: undefined }])
})

test('env file: the managed block is appended once and replaced in place; lines outside it are kept', () => {
	const original = 'SECRET="keep me"\n# a comment\nPORT=3000'
	const once = withManagedBlock(original, { PORT: '26000', DATABASE_URL: 'file:/w/.dev-env/data.db' })
	assert.ok(once.startsWith(`${original}\n\n${BLOCK_BEGIN}\nPORT='26000'\nDATABASE_URL='file:/w/.dev-env/data.db'\n${BLOCK_END}\n`))
	assert.equal(withManagedBlock(once, { PORT: '26000', DATABASE_URL: 'file:/w/.dev-env/data.db' }), once)
	const edited = `${once}AFTER=1\n`
	const moved = withManagedBlock(edited, { PORT: '26010' })
	assert.equal(moved, `${original}\n\n${BLOCK_BEGIN}\nPORT='26010'\n${BLOCK_END}\nAFTER=1\n`)
	assert.throws(() => withManagedBlock('', { X: "it's" }), /quote or newline/)
})

test('install: installs from the lockfile once, then skips until the lockfile or package.json changes; a stale lockfile fails', (t) => {
	const dir = project({ install: { generate: [{ name: 'gen', run: 'cat schema.txt > generated.txt' }], generateInputs: ['schema.txt'] } })
	cleanup(t, dir)
	fs.writeFileSync(path.join(dir, 'schema.txt'), 'v1')
	const first = run(dir, 'install')
	ok(first)
	assert.match(first.out, /install: ok in .*npm install, gen; package-lock\.json [0-9a-f]{12}/)
	const second = run(dir, 'install')
	ok(second)
	assert.match(second.out, /install: current/)
	fs.writeFileSync(path.join(dir, 'schema.txt'), 'v2')
	const regen = run(dir, 'install')
	ok(regen)
	assert.match(regen.out, /install: ok .*\(gen;/)
	assert.equal(fs.readFileSync(path.join(dir, 'generated.txt'), 'utf8'), 'v2')
	// package.json now wants a dependency the lockfile does not have
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0', dependencies: { 'left-pad': '1.3.0' } }))
	const stale = run(dir, 'install')
	assert.equal(stale.code, 1, stale.out)
	assert.match(stale.out, /install: FAIL, install "npm ci .*" failed \(exit 1\)/)
	assert.match(stale.out, /in sync/)
	assert.equal(fs.existsSync(path.join(dir, '.dev-env/install.json')), false, 'a failed install leaves no sentinel')
})

test('install: a failing generate step fails install; no lockfile is a failure, not a skip', (t) => {
	const dir = project({ install: { generate: ['echo "Error: schema.prisma:3 unknown type" >&2; exit 3'] } })
	cleanup(t, dir)
	const r = run(dir, 'install')
	assert.equal(r.code, 1)
	assert.match(r.out, /generate ".*" failed \(exit 3\)/)
	assert.match(r.out, /Error: schema\.prisma:3 unknown type/)
	fs.rmSync(path.join(dir, 'package-lock.json'))
	const none = run(dir, 'install')
	assert.equal(none.code, 1)
	assert.match(none.out, /no lockfile/)
})

test('env: two worktrees get different port blocks; re-running is a no-op; env files and the database are per worktree', (t) => {
	const db = { kind: 'sqlite', file: '.dev-env/data.db', inputs: ['schema.txt'], migrate: ['cat schema.txt >> .dev-env/data.db'], seed: ['echo seeded >> .dev-env/data.db'] }
	const a = project({ database: db, env: { seedFrom: '.env.example', vars: { PORT: '{{PORT}}', DATABASE_URL: 'file:{{DIR}}/.dev-env/data.db' } } })
	const b = project({ database: db, env: { seedFrom: '.env.example', vars: { PORT: '{{PORT}}', DATABASE_URL: 'file:{{DIR}}/.dev-env/data.db' } } })
	cleanup(t, a)
	cleanup(t, b)
	for (const d of [a, b]) {
		fs.writeFileSync(path.join(d, '.env.example'), 'SECRET=example\n')
		fs.writeFileSync(path.join(d, 'schema.txt'), 'table v1\n')
		ok(run(d, 'install'))
	}
	const ra = run(a, 'env')
	ok(ra)
	assert.match(ra.out, /database migrated \+ seeded/)
	ok(run(b, 'env'))
	assert.notEqual(slotOf(a), slotOf(b))
	const envA = fs.readFileSync(path.join(a, '.env'), 'utf8')
	assert.match(envA, /^SECRET=example\n/)
	assert.match(envA, new RegExp(`PORT='${portOf(a)}'`))
	assert.match(envA, new RegExp(`DATABASE_URL='file:${a}/\\.dev-env/data\\.db'`))
	assert.equal(fs.readFileSync(path.join(a, '.dev-env/env'), 'utf8'), `PORT='${portOf(a)}'\nDATABASE_URL='file:${a}/.dev-env/data.db'\n`)
	assert.equal(fs.readFileSync(path.join(a, '.dev-env/data.db'), 'utf8'), 'table v1\nseeded\n')

	const mtime = fs.statSync(path.join(a, '.env')).mtimeMs
	const again = run(a, 'env')
	ok(again)
	assert.match(again.out, /env: current slot \d+, .*database current/)
	assert.equal(fs.statSync(path.join(a, '.env')).mtimeMs, mtime)

	fs.writeFileSync(path.join(a, 'schema.txt'), 'table v2\n')
	const migrated = run(a, 'env')
	ok(migrated)
	assert.match(migrated.out, /database migrated in/)
	assert.equal(fs.readFileSync(path.join(a, '.dev-env/data.db'), 'utf8'), 'table v1\nseeded\ntable v2\n', 'a migration does not re-seed')
})

test('env: a slot whose ports are held is skipped, and a removed worktree\'s slot is reclaimed', async (t) => {
	const a = prepared()
	cleanup(t, a)
	const next = slotOf(a) + 1
	const holder = net.createServer().listen(PORT_BASE + PORTS_PER_SLOT * next + 7, '127.0.0.1')
	t.after(() => holder.close())
	await new Promise((r) => holder.once('listening', r))
	const b = prepared()
	cleanup(t, b)
	assert.notEqual(slotOf(b), next, 'slot with a held port must be skipped')
	assert.notEqual(slotOf(b), slotOf(a))
	const reclaimed = slotOf(b)
	fs.rmSync(b, { recursive: true, force: true })
	const c = prepared()
	cleanup(t, c)
	assert.ok(slotOf(c) <= reclaimed, `expected slot ${reclaimed} or lower to be reused, got ${slotOf(c)}`)
})

test('env: concurrent allocations in parallel processes get distinct slots', async (t) => {
	const dirs = Array.from({ length: 5 }, () => project())
	for (const d of dirs) {
		cleanup(t, d)
		ok(run(d, 'install'))
	}
	const results = await Promise.all(dirs.map((d) => runAsync(d, 'env')))
	for (const r of results) assert.equal(r.code, 0, r.out)
	assert.equal(new Set(dirs.map(slotOf)).size, dirs.length)
})

test('start/ready/stop: a healthy server is ready; start refuses a second time; stop takes down the whole process group', async (t) => {
	const dir = prepared({ dev: { run: `sleep 300 & echo $! > sleep.pid; exec node ${SERVER} healthy` } })
	cleanup(t, dir)
	ok(run(dir, 'start'))
	const again = run(dir, 'start')
	assert.equal(again.code, 1)
	assert.match(again.out, /already running/)
	const ready = run(dir, 'ready')
	ok(ready)
	assert.match(ready.out, new RegExp(`ready: ok, / on http://localhost:${portOf(dir)}`))
	const sleepPid = Number(fs.readFileSync(path.join(dir, 'sleep.pid'), 'utf8'))
	const stop = run(dir, 'stop')
	ok(stop)
	assert.match(stop.out, /stop: stopped/)
	assert.throws(() => process.kill(sleepPid, 0), /ESRCH/, 'the child in the group is gone too')
	assert.match(run(dir, 'stop').out, /stop: none recorded/)
})

test('ready fails at once on a 500 and shows the cause line from the log with its app frame, not the stack', (t) => {
	const dir = prepared({}, { dev: 'fail500' })
	cleanup(t, dir)
	ok(run(dir, 'start'))
	const r = run(dir, 'ready')
	assert.equal(r.code, 1)
	assert.match(r.out, /ready: FAIL, GET \/ answered 500/)
	assert.match(r.out, /TypeError: Cannot read properties of undefined \(reading 'title'\)/)
	assert.match(r.out, /^ {4}at loader \(\/app\/app\/routes\/notes\.tsx:12:3\)$/m)
	assert.doesNotMatch(r.out, /node_modules/)
	assert.ok(r.ms < 10_000, `took ${r.ms}ms; the ready timeout is 20s`)
})

test('ready fails at once when the server exits, with its last words', (t) => {
	const dir = prepared({}, { dev: 'exits' })
	cleanup(t, dir)
	ok(run(dir, 'start'))
	const r = run(dir, 'ready')
	assert.equal(r.code, 1)
	assert.match(r.out, /ready: FAIL, the dev server exited/)
	assert.match(r.out, /fatal: missing configuration FOO_SECRET/)
	assert.ok(r.ms < 10_000)
})

test('ready fails at once on an error line in the log even while routes answer 200', (t) => {
	const dir = prepared({}, { dev: 'errorlog' })
	cleanup(t, dir)
	ok(run(dir, 'start'))
	const r = run(dir, 'ready')
	assert.equal(r.code, 1)
	assert.match(r.out, /ready: FAIL, error in the dev server log/)
	assert.match(r.out, /Cannot find module '\/app\/build\/server\/index\.js'/)
})

test('ready: missing expected content fails; a route that never answers 2xx/3xx times out with its last status', (t) => {
	const dir = prepared({ ready: { routes: [{ path: '/', expect: 'Welcome' }], timeoutSec: 20 } })
	cleanup(t, dir)
	ok(run(dir, 'start'))
	const r = run(dir, 'ready')
	assert.equal(r.code, 1)
	assert.match(r.out, /GET \/ should contain "Welcome" but answered 200 without it/)
	ok(run(dir, 'stop'))

	const nf = prepared({ ready: { routes: ['/'], timeoutSec: 2 } }, { dev: 'notfound' })
	cleanup(t, nf)
	ok(run(nf, 'start'))
	const r2 = run(nf, 'ready')
	assert.equal(r2.code, 1)
	assert.match(r2.out, /not ready after 2s/)
	assert.match(r2.out, /GET \/: last result 404/)
})

test('check: runs every check, prints only failures and a summary; a check that cannot start or times out fails', (t) => {
	const dir = prepared({
		checks: [
			{ name: 'lint', run: 'echo lint fine' },
			{ name: 'types', run: 'echo "src/a.ts(3,1): error TS2322: Type string is not number"; exit 2' },
			{ name: 'missing', run: 'no-such-tool-xyz --run' },
			{ name: 'slow', run: 'sleep 30', timeoutSec: 1 },
		],
	})
	cleanup(t, dir)
	const r = run(dir, 'check')
	assert.equal(r.code, 1)
	assert.doesNotMatch(r.out, /lint fine/)
	assert.match(r.out, /error TS2322/)
	assert.match(r.out, /check "missing" failed \(exit 127\)/)
	assert.match(r.out, /check "slow" failed \(timed out after 1s\)/)
	assert.match(r.out, /check: FAIL \(3 of 4\): lint 0 \(.*\), types 2 \(.*\), missing 127 \(.*\), slow timeout \(.*\)/)
	assert.ok(r.ms < 15_000)

	const none = prepared({ checks: [] })
	cleanup(t, none)
	const n = run(none, 'check')
	assert.equal(n.code, 1)
	assert.match(n.out, /no checks configured/)
})

test('build: production build, production server ready on the second port, checks, then stopped', (t) => {
	const dir = project()
	cleanup(t, dir)
	const r = run(dir, 'build')
	ok(r)
	assert.match(r.out, /build: production build ok/)
	assert.match(r.out, new RegExp(`build: production server ready on http://localhost:${portOf(dir) + 1}`))
	assert.match(r.out, /check: ok: ok 0/)
	assert.match(r.out, /build: PASS/)
	assert.equal(fs.existsSync(path.join(dir, '.dev-env/prod.pid')), false, 'the production server is stopped')
})

test('build fails on a failing production build, and on a production server that answers 500', (t) => {
	// The shape of react-router build's output for a real failure: the cause has no "error" word.
	const log = ['transforming...', 'x.mjs (1:0): Error when using sourcemap for reporting an error', '✗ Build failed in 1.26s', '[commonjs--resolver] Server-only module referenced by client', '', "    '#app/utils/db.server.ts' imported by route 'app/routes/users/index.tsx'", '', '  React Router automatically removes server-code from these exports:', '    at Object.resolveId (/app/node_modules/@react-router/dev/dist/vite.js:4296:17)']
	const broken = project({ build: { run: `printf '%s\\n' ${log.map((l) => `'${l.replace(/'/g, "'\\''")}'`).join(' ')} >&2; exit 1` } })
	cleanup(t, broken)
	const r = run(broken, 'build')
	assert.equal(r.code, 1)
	assert.match(r.out, /build: FAIL, build "build" failed \(exit 1\)/)
	assert.match(r.out, /\[commonjs--resolver\] Server-only module referenced by client/)
	assert.match(r.out, /'#app\/utils\/db\.server\.ts' imported by route 'app\/routes\/users\/index\.tsx'/)
	assert.doesNotMatch(r.out, /at Object\.resolveId/)

	const five = project({}, { prod: 'fail500' })
	cleanup(t, five)
	const r2 = run(five, 'build')
	assert.equal(r2.code, 1)
	assert.match(r2.out, /build: FAIL, production server: GET \/ answered 500/)
	assert.equal(fs.existsSync(path.join(five, '.dev-env/prod.pid')), false, 'the production server is stopped after a failure too')
})
