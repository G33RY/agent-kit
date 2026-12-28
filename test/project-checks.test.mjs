import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { analyse, gate, failsBefore, startApp, stopApp, projectStateDir, NO_SCRIPTS } from '../bin/project-checks.mjs'

// Every fixture is a small temp git repo whose package.json scripts are node one-liners.
// None has dependencies, so no install runs (by design: the tests never hit a registry).
const CLI = path.resolve(import.meta.dirname, '../bin/project-checks.mjs')
const PASS = 'node -e "process.exit(0)"'
const FAIL = 'node -e "console.error(\'Error: it broke\'); process.exit(1)"'
const STUB = 'echo "Error: no test specified" && exit 1'

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function write(dir, files) {
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
		fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2))
	}
}
function commit(dir, files, message = 'change') {
	write(dir, files)
	git(dir, 'add', '-A')
	git(dir, 'commit', '-q', '-m', message)
	return git(dir, 'rev-parse', 'HEAD')
}
function repo(files) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-checks-')))
	git(dir, 'init', '-q', '-b', 'main')
	git(dir, 'config', 'user.email', 'test@example.com')
	git(dir, 'config', 'user.name', 'Test')
	commit(dir, files, 'initial')
	return dir
}
function testEnv() {
	const env = { ...process.env, AGENT_KIT_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'project-checks-state-')) }
	delete env.NODE_TEST_CONTEXT
	return env
}
const pkg = (scripts) => ({ name: 'app', version: '1.0.0', private: true, scripts })
const byName = (checks, name) => checks.find((c) => c.name === name)
const cli = (args, env) => {
	const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', env })
	return { code: r.status, json: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr }
}
const alive = (pid) => {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
		return stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z'
	} catch (err) {
		if (err.code === 'ENOENT') return false
		throw err
	}
}

test('analyse finds the scripts, the missing ones, a stub and hard-coded ports, and never calls a missing check passed', async () => {
	const dir = repo({
		'package.json': pkg({ lint: PASS, test: STUB, build: PASS, start: 'node server.js', dev: 'PORT=3000 node server.js' }),
		'test/api.test.js': "const res = await fetch('http://localhost:3000/notes')\n",
		'server.js': 'require("http").createServer((q, s) => s.end("ok")).listen(process.env.PORT)\n',
	})
	const env = testEnv()
	const a = await analyse({ dir, env })
	assert.equal(a.cached, false)
	assert.equal(byName(a.checks, 'lint').status, 'passed')
	assert.equal(byName(a.checks, 'lint').command, 'npm run lint')
	assert.equal(byName(a.checks, 'build').status, 'passed')
	assert.equal(byName(a.checks, 'typecheck').found, false)
	assert.equal(byName(a.checks, 'typecheck').status, 'missing')
	assert.equal(byName(a.checks, 'test').stub, true)
	assert.deepEqual(a.stubs.map((s) => s.name), ['test'])
	assert.equal(a.start.script, 'start')
	assert.ok(a.hazards.some((h) => h.file === 'test/api.test.js' && h.line === 1 && /localhost:3000/.test(h.text)), JSON.stringify(a.hazards))
	assert.ok(a.hazards.some((h) => h.file === 'package.json' && /PORT=3000/.test(h.text)), JSON.stringify(a.hazards))
	assert.equal(a.ok, false)
	assert.ok(a.suggestions.length > 0)
	assert.deepEqual(git(dir, 'status', '--porcelain'), '', 'nothing written into the repository')
	assert.ok(fs.existsSync(path.join(projectStateDir(dir, env), 'analysis.json')))
})

test('analyse reuses its result until package.json or the lockfile changes, or --force', async () => {
	const dir = repo({ 'package.json': pkg({ test: PASS }) })
	const env = testEnv()
	assert.equal((await analyse({ dir, env })).cached, false)
	commit(dir, { 'notes.md': 'other code changed' })
	assert.equal((await analyse({ dir, env })).cached, true)
	assert.equal((await analyse({ dir, env, force: true })).cached, false)
	commit(dir, { 'package.json': pkg({ test: PASS, lint: PASS }) })
	const changed = await analyse({ dir, env })
	assert.equal(changed.cached, false)
	assert.equal(byName(changed.checks, 'lint').status, 'passed')
	assert.equal((await analyse({ dir, env })).cached, true)
	commit(dir, { 'package-lock.json': { name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0' } } } })
	assert.equal((await analyse({ dir, env })).cached, false)
})

test('no package.json: exit 2 with "no project scripts found"; not a git repo: exit 2', () => {
	const dir = repo({ 'README.md': 'docs only' })
	const env = testEnv()
	for (const sub of ['analyse', 'gate']) {
		const r = cli([sub, '--dir', dir], env)
		assert.equal(r.code, 2)
		assert.equal(r.json.ok, false)
		assert.equal(r.json.reason, 'no-scripts')
		assert.equal(r.json.error, NO_SCRIPTS)
		assert.equal(NO_SCRIPTS, 'no project scripts found; nothing can be checked')
	}
	const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'project-checks-norepo-'))
	assert.equal(cli(['gate', '--dir', notRepo], env).code, 2)
	assert.equal(cli(['frobnicate', '--dir', dir], env).code, 2)
})

test('gate runs in a clean checkout of HEAD: an uncommitted fix and an ignored file do not count', async () => {
	const dir = repo({ 'package.json': pkg({ test: PASS, build: PASS }), '.gitignore': 'generated.txt\n' })
	git(dir, 'checkout', '-q', '-b', 'feature')
	commit(dir, {
		'package.json': pkg({
			test: 'node -e "process.exit(require(\'fs\').readFileSync(\'flag.txt\', \'utf8\').trim() === \'ok\' ? 0 : 1)"',
			build: 'node -e "process.exit(require(\'fs\').existsSync(\'generated.txt\') ? 0 : 1)"',
		}),
		'flag.txt': 'bad\n',
	})
	write(dir, { 'flag.txt': 'ok\n', 'generated.txt': 'made locally' })
	const before = git(dir, 'status', '--porcelain')
	const env = testEnv()
	const g = await gate({ dir, base: 'main', env, deps: { loadGuard: async () => async () => ({ refused: [], ask_owner: [], notes: [] }) } })
	assert.equal(byName(g.checks, 'test').status, 'failed')
	assert.equal(byName(g.checks, 'build').status, 'failed')
	assert.deepEqual(g.new_failures.sort(), ['build', 'test'])
	assert.equal(g.ok, false)
	assert.equal(g.head, git(dir, 'rev-parse', 'HEAD'))
	assert.equal(git(dir, 'status', '--porcelain'), before, 'the working tree is untouched')
	assert.equal(fs.readFileSync(path.join(dir, 'flag.txt'), 'utf8'), 'ok\n')
	assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1, 'the clean checkout is removed afterwards')
})

test('gate separates a failure already on the base from a new one, and never counts either as passed', async () => {
	const dir = repo({ 'package.json': pkg({ lint: PASS, test: FAIL }) })
	git(dir, 'checkout', '-q', '-b', 'feature')
	commit(dir, { 'package.json': pkg({ lint: FAIL, test: FAIL }) })
	const env = testEnv()
	const guard = { loadGuard: async () => async () => ({ refused: [], ask_owner: [], notes: [] }) }
	const g = await gate({ dir, base: 'main', env, deps: guard })
	assert.deepEqual(g.already_failing_on_base, ['test'])
	assert.deepEqual(g.new_failures, ['lint'])
	assert.equal(g.ok, false)
	assert.equal(g.base, git(dir, 'merge-base', 'HEAD', 'main'))
	assert.equal(byName(g.checks, 'test').status, 'failed')
	assert.match(byName(g.checks, 'lint').cause, /Error: it broke/)
	assert.ok(fs.existsSync(path.join(projectStateDir(dir, env), 'base', `${g.base}.json`)), 'base results are cached per base sha')

	commit(dir, { 'package.json': pkg({ lint: PASS, test: FAIL }) })
	const fixed = await gate({ dir, base: 'main', env, deps: guard })
	assert.equal(fixed.ok, true)
	assert.deepEqual(fixed.new_failures, [])
	assert.deepEqual(fixed.already_failing_on_base, ['test'])
	assert.equal(byName(fixed.checks, 'test').status, 'failed')
})

test('on a branch whose only base is HEAD itself (main, no upstream), a failure counts as new, so the gate does not pass', async () => {
	const dir = repo({ 'package.json': pkg({ lint: PASS, test: PASS }) })
	commit(dir, { 'package.json': pkg({ lint: PASS, test: FAIL }) })
	const guard = { loadGuard: async () => async () => ({ refused: [], ask_owner: [], notes: [] }) }
	const g = await gate({ dir, env: testEnv(), deps: guard })
	assert.deepEqual(g.new_failures, ['test'])
	assert.deepEqual(g.already_failing_on_base, [])
	assert.equal(g.base, null)
	assert.equal(g.ok, false)
	assert.match(g.summary, /no base commit before HEAD/)
})

test('missing checks are listed as not checked, never passed; a stub is not a check', async () => {
	const dir = repo({ 'package.json': pkg({ test: PASS, lint: 'echo ok' }) })
	const env = testEnv()
	const g = await gate({ dir, env, deps: { loadGuard: async () => async () => ({ refused: [], ask_owner: [], notes: [] }) } })
	assert.equal(byName(g.checks, 'test').status, 'passed')
	for (const name of ['lint', 'typecheck', 'build']) {
		assert.equal(byName(g.checks, name).status, 'missing', name)
		assert.ok(g.not_checked.includes(name), name)
	}
	assert.equal(g.ok, true)
	assert.ok(!g.not_checked.includes('test'))
})

test('the protected-checks guard: a refusal fails the gate; a guard that cannot load is reported not run, never passed', async () => {
	const dir = repo({ 'package.json': pkg({ test: PASS }) })
	git(dir, 'checkout', '-q', '-b', 'feature')
	commit(dir, { 'a.test.js': 'it.only("x", () => {})\n' })
	const env = testEnv()
	const seen = []
	const refusing = async () => async (repoDir, base) => {
		seen.push([repoDir, base])
		return { refused: [{ file: 'a.test.js', line: 1, what: 'focused test (.only)' }], ask_owner: [], notes: [] }
	}
	const g = await gate({ dir, base: 'main', env, deps: { loadGuard: refusing } })
	assert.equal(g.ok, false)
	assert.equal(g.guard.ran, true)
	assert.equal(g.guard.refused[0].file, 'a.test.js')
	assert.deepEqual(seen, [[dir, git(dir, 'rev-parse', 'main')]])

	const broken = await gate({ dir, base: 'main', env, deps: { loadGuard: async () => { throw new Error('Cannot find module check-guard.mjs') } } })
	assert.equal(broken.guard.ran, false)
	assert.match(broken.guard.error, /Cannot find module/)
	assert.ok(broken.not_checked.includes('guard'))
	assert.deepEqual(broken.guard.refused, [])
})

test("the clean checkout reuses the main checkout's node_modules when the lockfile is identical, and leaves it intact", async () => {
	const lock = { name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', dependencies: { marker: '1.0.0' } }, 'node_modules/marker': { version: '1.0.0' } } }
	const dir = repo({ 'package.json': { ...pkg({ test: 'node -e "require(\'marker\')"' }), dependencies: { marker: '1.0.0' } }, 'package-lock.json': lock, '.gitignore': 'node_modules\n' })
	write(dir, { 'node_modules/marker/package.json': { name: 'marker', version: '1.0.0', main: 'index.js' }, 'node_modules/marker/index.js': 'module.exports = 1\n' })
	const g = await gate({ dir, env: testEnv(), deps: { loadGuard: async () => async () => ({ refused: [], ask_owner: [], notes: [] }) } })
	assert.equal(g.install.action, 'reused')
	assert.equal(byName(g.checks, 'test').status, 'passed')
	assert.ok(fs.existsSync(path.join(dir, 'node_modules/marker/index.js')))
})

test('the gate CLI prints one JSON object with the contract fields', () => {
	const dir = repo({ 'package.json': pkg({ test: PASS }) })
	git(dir, 'checkout', '-q', '-b', 'feature')
	commit(dir, { 'package.json': pkg({ test: FAIL }) })
	const r = cli(['gate', '--dir', dir], testEnv())
	assert.equal(r.code, 1)
	for (const key of ['ok', 'dir', 'head', 'base', 'checks', 'already_failing_on_base', 'new_failures', 'not_checked', 'guard', 'summary']) assert.ok(key in r.json, key)
	for (const key of ['refused', 'ask_owner', 'notes']) assert.ok(Array.isArray(r.json.guard[key]), key)
	assert.equal(typeof r.json.summary, 'string')
})

test('fails-before: ok when the test fails at the parent, not ok when it already passed there', async () => {
	const dir = repo({ 'package.json': pkg({ test: 'node' }), 'add.js': 'module.exports = (a, b) => a - b\n' })
	const fix = commit(dir, {
		'add.js': 'module.exports = (a, b) => a + b\n',
		'test/add.test.js': 'require("node:assert").equal(require("../add.js")(2, 2), 4)\n',
	})
	const env = testEnv()
	const good = await failsBefore({ dir, test: 'test/add.test.js', commit: fix, env })
	assert.equal(good.ok, true)
	assert.equal(good.commit, fix)
	assert.notEqual(good.exit, 0)

	const noProof = commit(dir, { 'test/same.test.js': 'require("node:assert").equal(require("../add.js")(1, 1), 2)\n', 'notes.md': 'x' })
	const bad = await failsBefore({ dir, test: 'test/same.test.js', commit: noProof, env })
	assert.equal(bad.ok, false)
	assert.equal(bad.exit, 0)

	const r = cli(['fails-before', '--dir', dir, '--test', 'test/add.test.js', '--commit', fix], env)
	assert.equal(r.code, 0)
	for (const key of ['ok', 'test', 'commit', 'exit', 'cause']) assert.ok(key in r.json, key)
})

const SERVER = (status) => `require("http").createServer((q, s) => { s.statusCode = ${status}; s.end("hello") }).listen(Number(process.env.PORT))\n`

test('start waits for a non-5xx answer on PORT, and stop ends only its own process group', async () => {
	const dir = repo({ 'package.json': pkg({ start: 'node server.js' }), 'server.js': SERVER(200) })
	const env = testEnv()
	const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' })
	try {
		const s = await startApp({ dir, env, waitMs: 20_000 })
		assert.equal(s.ok, true, s.cause)
		const body = await new Promise((resolve, reject) => http.get(s.url, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(b)) }).on('error', reject))
		assert.equal(body, 'hello')
		assert.ok(alive(s.pid))
		const stopped = await stopApp({ dir, env })
		assert.equal(stopped.ok, true)
		assert.equal(stopped.stopped, true)
		assert.equal(alive(s.pid), false)
		await assert.rejects(new Promise((resolve, reject) => http.get(s.url, resolve).on('error', reject)), 'the server in the group ended too')
		assert.equal(alive(other.pid), true, 'a process outside the recorded group keeps running')
		assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1)
		assert.equal((await stopApp({ dir, env })).stopped, false)
	} finally {
		process.kill(-other.pid, 'SIGKILL')
	}
})

test('start reports a 500 answer as failure, and a start that ignores PORT as such', async () => {
	const env = testEnv()
	const failing = repo({ 'package.json': pkg({ start: 'node server.js' }), 'server.js': SERVER(500) })
	const s = await startApp({ dir: failing, env, waitMs: 2_000 })
	assert.equal(s.ok, false)
	assert.match(s.cause, /500/)
	assert.equal(alive(s.pid), false, 'a failed start is stopped')

	const deaf = repo({ 'package.json': pkg({ start: 'node server.js' }), 'server.js': 'require("http").createServer((q, s) => s.end("x")).listen(0)\n' })
	const d = await startApp({ dir: deaf, env, waitMs: 2_000 })
	assert.equal(d.ok, false)
	assert.match(d.cause, /PORT/)
	assert.equal(alive(d.pid), false)
})
