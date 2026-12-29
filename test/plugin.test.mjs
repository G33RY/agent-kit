import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAgentKit, parseInstalls, externalHosts, findPlan, ownerValues, configPath, DEFAULTS } from '../global/plugins/agent-kit/index.js'
import { opencodeConfigDir } from '../bin/opencode-config.mjs'

// ---------------------------------------------------------------- fakes

const repo = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kit-plugin-'))

const PLAN = '## Need\nA dark mode.\n\n## Acceptance checks\n- A1: the toggle says "Dark"\n\n## Steps\n1. Add it.\n\n## Out of scope\nThemes.\n'
const PROJECT_CHECKS = '/kit/bin/project-checks.mjs'

// A fake OpenCode plugin context: sessions with an agent, a directory and messages.
function fakeCtx({ sessions = {} } = {}) {
	const calls = { prompts: [], synthetic: [], created: [], contextCalls: 0 }
	const ctx = {
		location: { directory: '/nowhere' },
		session: {
			get: async ({ sessionID }) => sessions[sessionID]?.info ?? null,
			context: async ({ sessionID }) => {
				calls.contextCalls++
				return sessions[sessionID]?.messages ?? []
			},
			create: async (input) => calls.created.push(input),
			prompt: async (input) => calls.prompts.push(input),
			wait: async () => {},
			synthetic: async (input) => calls.synthetic.push(input),
		},
	}
	return { ctx, calls, sessions }
}

// A fake fetch: npm, PyPI and OSV answers by URL.
function fakeFetch(routes = {}) {
	const seen = []
	const fetchImpl = async (url, init = {}) => {
		seen.push({ url, init })
		const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))
		if (!hit) throw new Error(`unexpected fetch ${url}`)
		const [status, body] = typeof hit[1] === 'function' ? hit[1](url, init) : hit[1]
		return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) }
	}
	return { fetchImpl, seen }
}

const passing = async () => ({ code: 0, output: '', timedOut: false })
const config = (over = {}) => ({ ...DEFAULTS, projectChecks: PROJECT_CHECKS, ...over })
const kit = (opts = {}) => createAgentKit({ env: {}, run: passing, config: config(opts.config), ...opts })
const blocked = async (p) => {
	try {
		await p
		return null
	} catch (err) {
		return err.message
	}
}
const shell = (command, extra = {}) => ({ tool: 'shell', agent: 'builder', sessionID: 's1', input: { command }, ...extra })

// project-checks answers: what `node <projectChecks> gate --json` prints.
const report = (over = {}) => ({ ok: true, dir: '/r', head: 'abc', base: 'def', checks: [], already_failing_on_base: [], new_failures: [], not_checked: [], guard: { refused: [], ask_owner: [], notes: [] }, summary: '', ...over })
const failing = (name, cause, over = {}) => report({ ok: false, checks: [{ name, command: `npm run ${name}`, status: 'failed', exit: 1, cause }], new_failures: [name], summary: `${name} failed`, ...over })
const answer = (json, code = json.ok ? 0 : 1) => ({ code, output: `${JSON.stringify(json)}\n`, timedOut: false })

// A fake `run`: git answers from a tree the test can change, project-checks from `checks`.
const gitRun = (checks, { tree = { head: 'abc123', status: '' }, record = [] } = {}) => async (command, opts) => {
	record.push({ command, cwd: opts?.cwd })
	if (command.startsWith('git rev-parse')) return { code: 0, output: `${tree.head}\n` }
	if (command.startsWith('git status')) return { code: 0, output: tree.status }
	return checks(command, opts)
}
const gateCalls = (record) => record.filter((r) => r.command.startsWith('node '))

// ---------------------------------------------------------------- package check

test('package installs are read from npm, pnpm, yarn, bun, pip and uv commands; local paths and URLs are not packages', () => {
	assert.deepEqual(parseInstalls('cd app && npm install --save-dev left-pad@1.3.0 @scope/x ./local'), [
		{ ecosystem: 'npm', name: 'left-pad', version: '1.3.0' },
		{ ecosystem: 'npm', name: '@scope/x', version: null },
	])
	assert.deepEqual(parseInstalls('pip install -r requirements.txt requests==2.31.0'), [{ ecosystem: 'PyPI', name: 'requests', version: '2.31.0' }])
	assert.deepEqual(parseInstalls('uv add "fastapi[all]>=0.110"'), [{ ecosystem: 'PyPI', name: 'fastapi', version: null }])
	assert.deepEqual(parseInstalls('CI=1 NODE_ENV=test npm i left-pad'), [{ ecosystem: 'npm', name: 'left-pad', version: null }])
	assert.deepEqual(parseInstalls('npm install'), [])
	assert.deepEqual(parseInstalls('yarn install'), [])
	assert.deepEqual(parseInstalls('npm i https://example.com/x.tgz git+https://github.com/a/b'), [])
})

test('an install of a package that does not exist, is deprecated or has known vulnerabilities is blocked with the reason', async () => {
	const { ctx } = fakeCtx()
	const { fetchImpl } = fakeFetch({
		'https://registry.npmjs.org/no-such-pkg-zz': [404, null],
		'https://registry.npmjs.org/old-thing': [200, { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { deprecated: 'use new-thing' } } }],
		'https://registry.npmjs.org/holey': [200, { 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': {} } }],
		'https://registry.npmjs.org/fine': [200, { 'dist-tags': { latest: '3.0.0' }, versions: { '3.0.0': {} } }],
		'https://api.osv.dev/v1/query': (url, init) => [200, JSON.parse(init.body).package.name === 'holey' ? { vulns: [{ id: 'GHSA-1', summary: 'prototype pollution' }] } : {}],
	})
	const k = kit({ ctx, fetchImpl })
	assert.match(await blocked(k.beforeTool(shell('npm install no-such-pkg-zz'))), /no-such-pkg-zz does not exist on npm/)
	assert.match(await blocked(k.beforeTool(shell('npm install old-thing'))), /old-thing@1\.0\.0 is deprecated: use new-thing/)
	assert.match(await blocked(k.beforeTool(shell('pnpm add holey'))), /holey@2\.0\.0 has known vulnerabilities: GHSA-1 \(prototype pollution\)/)
	assert.equal(await blocked(k.beforeTool(shell('npm install fine'))), null)
})

test('when the package check cannot reach a registry, the install is blocked and says to retry', async () => {
	const { ctx } = fakeCtx()
	const fetchImpl = async () => {
		throw new Error('network down')
	}
	assert.match(await blocked(kit({ ctx, fetchImpl }).beforeTool(shell('pip install requests'))), /could not check requests: network down\. Retry, or ask the owner/)
})

// ---------------------------------------------------------------- web guard

test('shell commands that reach an outside web address are refused; local addresses, git and gh are not', async () => {
	const k = kit({ ctx: fakeCtx().ctx })
	assert.match(await blocked(k.beforeTool(shell('curl -s https://example.com/data.json | jq .'))), /`web` helper.*example\.com/)
	assert.match(await blocked(k.beforeTool(shell('wget http://evil.test/x'))), /evil\.test/)
	for (const ok of ['curl -s http://localhost:3000/api', 'curl http://127.0.0.1:8080', 'curl http://[::1]:9000/', 'git clone https://github.com/a/b', 'gh pr view 3', 'echo done']) assert.equal(await blocked(k.beforeTool(shell(ok))), null, ok)
	assert.deepEqual(externalHosts('cd x && curl https://A.example.org:8443/p'), ['a.example.org'])
	const reaches = ['timeout 10 curl -s https://example.com', `python3 -c "import urllib.request as u; u.urlopen('https://example.com')"`, `node -e "fetch('https://example.com')"`, 'npx some-cli https://example.com', 'xargs -n1 wget https://example.com < /dev/null']
	for (const reach of reaches) assert.match((await blocked(k.beforeTool(shell(reach)))) ?? '', /example\.com/, reach)
	const mentions = ['echo "docs: https://example.com"', 'grep -rn "https://example.com" src', 'opencode run "fetch https://example.com for me"', 'cat > NOTES.md <<EOF\nSee https://example.com\nEOF', 'sed -i "s|http://old.example|https://new.example|" README.md']
	for (const mention of mentions) assert.equal(await blocked(k.beforeTool(shell(mention))), null, `only mentions a URL: ${mention}`)
})

// ---------------------------------------------------------------- explore nudge

test('the 12th search in a row is stopped once and pointed at explore; any other tool resets the count; helpers are exempt', async () => {
	const k = kit({ ctx: fakeCtx().ctx })
	const search = (agent = 'builder') => k.beforeTool({ tool: 'grep', agent, sessionID: 's1', input: { pattern: 'x' } })
	for (let i = 1; i < 12; i++) assert.equal(await blocked(search()), null, `search ${i}`)
	assert.match(await blocked(search()), /12 searches in a row.*`explore` subagent/)
	assert.equal(await blocked(search()), null, 'the count starts again after the nudge')
	for (let i = 0; i < 10; i++) await search()
	await k.beforeTool(shell('echo edit'))
	for (let i = 0; i < 11; i++) assert.equal(await blocked(search()), null, 'reset by a non-search tool')
	const own = kit({ ctx: fakeCtx().ctx })
	for (let i = 0; i < 20; i++) assert.equal(await blocked(own.beforeTool({ tool: 'read', agent: 'explore', sessionID: 's2', input: {} })), null)
})

// ---------------------------------------------------------------- plans

test('findPlan finds the latest settled plan; a plan with open questions or no plan is not settled', () => {
	const found = findPlan([{ type: 'user', text: 'Add a dark mode toggle' }, { type: 'assistant', text: `Here is the plan.\n\n${PLAN}` }])
	assert.equal(found.goal, 'Add a dark mode toggle')
	assert.equal(found.plan, PLAN.trim())
	assert.match(found.hash, /^[0-9a-f]{64}$/)
	assert.match(findPlan([{ type: 'user', text: 'Add it' }, { type: 'assistant', text: `${PLAN}\n## Open questions\n- Which colour? Options: grey, black. Recommended: grey.` }]).error, /open questions/)
	assert.match(findPlan([{ type: 'user', text: 'x' }, { type: 'assistant', text: 'Sure, sounds good.' }]).error, /there is no plan yet/)
})

test('the build trigger is gone: "build" in a Plan chat is an ordinary message and no /build command is offered', async () => {
	const sessions = { s1: { info: { id: 's1', agent: 'plan', location: { directory: '/work/app' } }, messages: [{ type: 'user', text: 'Add it' }, { type: 'assistant', text: PLAN }] } }
	const { ctx, calls } = fakeCtx({ sessions })
	const { fetchImpl, seen } = fakeFetch({})
	const k = kit({ ctx, fetchImpl })
	const event = { sessionID: 's1', prompt: { text: 'build' } }
	await k.onPrompt(event)
	assert.equal(event.prompt.text, 'build')
	assert.equal(seen.length, 0)
	assert.equal(calls.prompts.length, 0)
	assert.equal(k.onBuildCommand, undefined)
	assert.equal(k.startBuild, undefined)
	const added = []
	const plugin = (await import('../global/plugins/agent-kit/index.js')).default
	const hooks = []
	await plugin.setup({ ...ctx, session: { ...ctx.session, hook: async (name) => hooks.push(name) }, tool: { hook: async (name) => hooks.push(name) }, command: { transform: async (fn) => fn({ add: (c) => added.push(c) }) } })
	assert.deepEqual(added, [])
	assert.ok(!('featureWorkflow' in DEFAULTS) && !('reviewerAgent' in DEFAULTS) && !('reviewerModel' in DEFAULTS))
})

// ---------------------------------------------------------------- push gate

test('a push runs project-checks gate on the repository and is blocked on ok=false with the cause lines and refusals', async () => {
	const dir = repo()
	const record = []
	const run = gitRun(async () => answer(failing('test', 'FAIL test/a.test.js\n  expected 2, got 3', { guard: { refused: [{ file: 'test/b.test.js', line: 4, what: 'focused test (.only)' }], ask_owner: [], notes: [] } })), { record })
	const msg = await blocked(kit({ ctx: fakeCtx().ctx, run }).beforeTool(shell('git push origin main', { input: { command: 'git push origin main', workdir: dir } })))
	assert.match(msg, /^Push blocked/)
	assert.match(msg, /test[\s\S]*FAIL test\/a\.test\.js\n\s*expected 2, got 3/)
	assert.match(msg, /test\/b\.test\.js:4[\s\S]*focused test \(\.only\)/)
	const [call] = gateCalls(record)
	assert.equal(call.command, `node '${PROJECT_CHECKS}' gate --json --dir '${dir}'`)
	assert.equal(call.cwd, dir)
})

test('paths are quoted safely in the gate command', async () => {
	const record = []
	const run = gitRun(async () => answer(report()), { record })
	await kit({ ctx: fakeCtx().ctx, run, config: { projectChecks: "/kit's/bin/project-checks.mjs" } }).beforeTool(shell('git push', { input: { command: 'git push', workdir: "/tmp/it's $HOME" } }))
	assert.equal(gateCalls(record)[0].command, `node '/kit'\\''s/bin/project-checks.mjs' gate --json --dir '/tmp/it'\\''s $HOME'`)
})

test('a passing gate lets the push through, the same tree is not checked twice; --no-verify is refused', async () => {
	const dir = repo()
	const record = []
	const k = kit({ ctx: fakeCtx().ctx, run: gitRun(async () => answer(report()), { record }) })
	const push = shell('git push', { input: { command: 'git push', workdir: dir } })
	assert.equal(await blocked(k.beforeTool(push)), null)
	assert.equal(await blocked(k.beforeTool(push)), null)
	assert.equal(gateCalls(record).length, 1)
	assert.match(await blocked(k.beforeTool(shell('git push --no-verify', { input: { command: 'git push --no-verify', workdir: dir } }))), /--no-verify is blocked/)
	assert.equal(await blocked(k.beforeTool(shell('gh pr create --fill', { input: { command: 'gh pr create --fill', workdir: dir } }))), null, 'gh pr create on the same green tree')
	assert.equal(gateCalls(record).length, 1)
})

test('a project with no project scripts pushes with a one-line note that nothing was checked, never "passed"', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx()
	const run = gitRun(async () => ({ code: 2, output: '{"ok":false,"summary":"no project scripts found; nothing can be checked"}\n' }))
	assert.equal(await blocked(kit({ ctx, run }).beforeTool(shell('git push', { sessionID: 'p1', input: { command: 'git push', workdir: dir } }))), null)
	assert.equal(calls.synthetic.length, 1)
	assert.equal(calls.synthetic[0].sessionID, 'p1')
	assert.match(calls.synthetic[0].text, /nothing was checked/i)
	assert.equal(calls.synthetic[0].text.trim().split('\n').length, 1)
	assert.doesNotMatch(calls.synthetic[0].text, /passed/i)
})

test('a missing projectChecks setting is logged and treated as nothing checked, never as passed', async () => {
	const dir = repo()
	const logFile = path.join(repo(), 'plugin.log')
	const { ctx, calls } = fakeCtx()
	const record = []
	const k = kit({ ctx, run: gitRun(passing, { record }), config: { projectChecks: undefined, logFile } })
	assert.equal(await blocked(k.beforeTool(shell('git push', { input: { command: 'git push', workdir: dir } }))), null)
	assert.equal(gateCalls(record).length, 0)
	assert.match(calls.synthetic[0].text, /nothing was checked/i)
	assert.doesNotMatch(calls.synthetic[0].text, /passed/i)
	assert.match(fs.readFileSync(logFile, 'utf8'), /project-checks-missing/)
	assert.equal(await blocked(k.beforeTool(shell('git push', { input: { command: 'git push', workdir: dir } }))), null)
	assert.equal(calls.synthetic.length, 2, 'not cached as green: the note comes every time')
})

test('a gate that cannot run or answers with no usable JSON blocks the push', async () => {
	const dir = repo()
	const push = shell('git push', { input: { command: 'git push', workdir: dir } })
	const notRepo = gitRun(async () => ({ code: 2, output: '{"ok":false,"summary":"not a git repository"}' }))
	assert.match(await blocked(kit({ ctx: fakeCtx().ctx, run: notRepo }).beforeTool(push)), /Push blocked[\s\S]*not a git repository/)
	const crash = gitRun(async () => ({ code: 1, output: 'node:internal/modules/cjs/loader\nError: Cannot find module' }))
	assert.match(await blocked(kit({ ctx: fakeCtx().ctx, run: crash }).beforeTool(push)), /Push blocked[\s\S]*no usable answer[\s\S]*Cannot find module/)
	const slow = gitRun(async () => ({ code: 124, output: '', timedOut: true }))
	assert.match(await blocked(kit({ ctx: fakeCtx().ctx, run: slow }).beforeTool(push)), /Push blocked[\s\S]*did not finish/)
})

// ---------------------------------------------------------------- done gate

const buildChat = (dir, id = 'b1') => ({ [id]: { info: { id, agent: 'build', location: { directory: dir } }, messages: [] } })

test('a Build chat whose checks fail at done gets one extra turn with the failure, not two', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h1', status: '' }
	const k = kit({ ctx, run: gitRun(async () => answer(failing('lint', 'src/a.js:3 no-unused-vars')), { tree }) })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'fix the typo' } })
	tree.head = 'h2'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 1)
	assert.match(calls.synthetic[0].text, /lint[\s\S]*src\/a\.js:3 no-unused-vars/)
	await k.onPrompt({ sessionID: 'b1', prompt: { text: calls.synthetic[0].text } })
	tree.head = 'h3'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 1, 'at most one extra turn')
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'try again' } })
	tree.head = 'h4'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 2, 'a new owner message is a new turn')
})

test('the done gate runs only when files changed in the turn, in any git repository', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h1', status: '' }
	const record = []
	const k = kit({ ctx, run: gitRun(async () => answer(failing('test', 'boom')), { tree, record }) })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'what does this do?' } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(gateCalls(record).length, 0)
	assert.equal(calls.synthetic.length, 0)
	tree.status = ' M src/a.js\n'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(gateCalls(record).length, 1, 'an uncommitted change counts as a change')
	assert.equal(calls.synthetic.length, 1)
})

test('the done gate leaves passing trees, other agents, child sessions and running background work alone', async () => {
	const dir = repo()
	const sessions = {
		ok: { info: { id: 'ok', agent: 'build', location: { directory: dir } } },
		plan: { info: { id: 'plan', agent: 'plan', location: { directory: dir } } },
		child: { info: { id: 'child', agent: 'build', parentID: 'ok', location: { directory: dir } } },
	}
	const { ctx, calls } = fakeCtx({ sessions })
	await kit({ ctx, run: gitRun(async () => answer(report())) }).onIdle({ sessionID: 'ok', background: [] })
	const red = kit({ ctx, run: gitRun(async () => answer(failing('test', 'x'))) })
	await red.onIdle({ sessionID: 'plan', background: [] })
	await red.onIdle({ sessionID: 'child', background: [] })
	await red.onIdle({ sessionID: 'ok', background: ['job_1'] })
	assert.equal(calls.synthetic.length, 0)
})

test('failures already on the base are reported once per session as outside the task, and never loop', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h1', status: '' }
	const base = report({ already_failing_on_base: ['lint'], checks: [{ name: 'lint', command: 'npm run lint', status: 'failed', exit: 1, cause: 'old.js:1 error' }] })
	const k = kit({ ctx, run: gitRun(async () => answer(base), { tree }) })
	for (let i = 2; i < 6; i++) {
		await k.onPrompt({ sessionID: 'b1', prompt: { text: `change ${i}` } })
		tree.head = `h${i}`
		await k.onIdle({ sessionID: 'b1', background: [] })
	}
	assert.equal(calls.synthetic.length, 1)
	assert.match(calls.synthetic[0].text, /lint/)
	assert.match(calls.synthetic[0].text, /already fail[\s\S]*base/i)
	assert.match(calls.synthetic[0].text, /outside (this|the) task/i)
	assert.match(calls.synthetic[0].text, /tell the owner/i)
})

test('a new failure with a base failure: one continuation for the new one; the base one is named as outside the task', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h1', status: '' }
	const both = failing('test', 'expected 1, got 2', { already_failing_on_base: ['lint'] })
	const k = kit({ ctx, run: gitRun(async () => answer(both), { tree }) })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'add it' } })
	tree.head = 'h2'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 1)
	assert.match(calls.synthetic[0].text, /expected 1, got 2/)
	assert.match(calls.synthetic[0].text, /lint[\s\S]*outside (this|the) task/i)
})

// ---------------------------------------------------------------- stuck-loop stop

const STOP = /stop[\s\S]*ask the owner[\s\S]*different approach[\s\S]*accept[\s\S]*known[\s\S]*stop(ping)? here/i

async function idleRounds(k, tree, rounds) {
	for (const [i, owner] of rounds.entries()) {
		if (owner) await k.onPrompt({ sessionID: 'b1', prompt: { text: `owner message ${i}` } })
		tree.head = `t${i}`
		await k.onIdle({ sessionID: 'b1', background: [] })
	}
}

test('the same failure 3 times stops the continuations with one message to ask the owner with real options', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h0', status: '' }
	const k = kit({ ctx, run: gitRun(async () => answer(failing('test', 'expected 1, got 2')), { tree }) })
	await idleRounds(k, tree, [true, true, true])
	assert.equal(calls.synthetic.length, 3)
	assert.doesNotMatch(calls.synthetic[1].text, STOP)
	assert.match(calls.synthetic[2].text, STOP)
	assert.match(calls.synthetic[2].text, /3 times/)
	tree.head = 'again'
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 3, 'nothing more in this turn')
})

test('two failures alternating A,B,A,B stop the continuations', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h0', status: '' }
	let n = 0
	const k = kit({ ctx, run: gitRun(async () => answer(n++ % 2 ? failing('lint', 'b.js:1 semi') : failing('test', 'expected 1, got 2')), { tree }) })
	await idleRounds(k, tree, [true, true, true, true])
	assert.equal(calls.synthetic.length, 4)
	for (const m of calls.synthetic.slice(0, 3)) assert.doesNotMatch(m.text, STOP)
	assert.match(calls.synthetic[3].text, STOP)
	assert.match(calls.synthetic[3].text, /alternat/i)
})

test('going idle again with an unchanged tree right after a gate failure stops with one message', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ sessions: buildChat(dir) })
	const tree = { head: 'h0', status: '' }
	const record = []
	const k = kit({ ctx, run: gitRun(async () => answer(failing('test', 'expected 1, got 2')), { tree, record }) })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'fix it' } })
	tree.head = 'h1'
	await k.onIdle({ sessionID: 'b1', background: [] })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: calls.synthetic[0].text } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 2)
	assert.match(calls.synthetic[1].text, STOP)
	assert.match(calls.synthetic[1].text, /without changing anything|unchanged/i)
	assert.equal(gateCalls(record).length, 1, 'the unchanged tree is not checked again')
	await k.onPrompt({ sessionID: 'b1', prompt: { text: calls.synthetic[1].text } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 2, 'one stop message, not a loop')
})

// ---------------------------------------------------------------- shell guards

test('dangerous shell commands are refused for every agent with what to do instead', async () => {
	const dir = repo()
	const sessions = { s1: { info: { id: 's1', agent: 'build', location: { directory: dir } } } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx, run: gitRun(async () => answer(report())) })
	const refused = [
		['git push --force origin main', /force/i],
		['git push -f', /force/i],
		['git push --force-with-lease origin x', /force/i],
		['git push origin +main', /force/i],
		['rm -rf .git', /\.git/],
		['rm -fr ./sub/.git', /\.git/],
		['rm -r -f /home/someone/other', /outside/i],
		['rm -Rf ../other-project', /outside/i],
		['cd /tmp && rm -rf build', /outside/i],
		['rm -rf ~', /outside/i],
		['rm -rf "$TARGET"', /outside|cannot tell/i],
		['git -C /elsewhere reset --hard HEAD~1', /reset --hard/i],
		['cat .env', /secret/i],
		['cat config/.env.local', /secret/i],
		['echo "KEY=1" >> .env', /secret/i],
		['cat ~/.ssh/id_rsa', /secret/i],
		['cp ~/.ssh/id_ed25519 /tmp/k', /secret/i],
		['openssl x509 -in server.pem -text', /secret/i],
		['cat credentials.json', /secret/i],
		['less config/secrets.yml', /secret/i],
		['cat secrets.yaml', /secret/i],
		['npm publish', /publish/i],
		['pnpm publish --access public', /publish/i],
		['yarn publish', /publish/i],
		['git push --tags', /tags/i],
		['gh release create v1.0.0', /release/i],
		['vercel deploy --prod', /prod/i],
		['npm run deploy:production', /prod/i],
		['git -c core.hooksPath=/dev/null commit -m x', /hooksPath/i],
		['git -c core.fsmonitor="sh evil.sh" status', /fsmonitor/i],
		['git -c core.sshCommand="ssh -i k" fetch', /sshCommand/i],
		['git config credential.helper "!sh x"', /credential\.helper/i],
		['git config --global filter.lfs.clean "sh x"', /filter\./i],
		['echo $(rm -rf /home/x)', /outside/i],
		['bash -c "git push --force"', /force/i],
	]
	for (const [command, reason] of refused) {
		const msg = await blocked(k.beforeTool(shell(command, { agent: 'build' })))
		assert.ok(msg, `should be refused: ${command}`)
		assert.match(msg, reason, command)
		assert.match(msg, /instead|ask the owner/i, `says what to do instead: ${command}`)
	}
	const allowed = ['cp .env.example .env', 'cat .env.example', 'cat .env.sample .env.template', 'git push origin feature/x', 'git push -u origin feature/x', 'rm -rf node_modules', `rm -rf ${path.join(dir, 'dist')}`, 'git -C sub status', 'curl http://localhost:3000', 'git reset --hard HEAD~1', 'git config --get core.hooksPath', 'npm run deploy:staging', 'npm test 2>&1 | tail -5', 'rm -f notes.txt']
	for (const command of allowed) assert.equal(await blocked(k.beforeTool(shell(command, { agent: 'build' }))), null, `should stay allowed: ${command}`)
})

test('the shell guard fails closed: a command it cannot judge is refused', async () => {
	const event = shell('rm -rf build', { agent: 'build' })
	const noDir = createAgentKit({ env: {}, run: passing, config: config(), ctx: { location: {}, session: { get: async () => null, context: async () => [], synthetic: async () => {} } } })
	assert.match((await blocked(noDir.beforeTool(event))) ?? '', /cannot tell|outside/i, 'no known worktree: rm -rf is refused')
	const broken = createAgentKit({ env: {}, run: passing, config: config(), ctx: { location: { directory: '/w' }, session: { get: async () => { throw new Error('down') }, context: async () => [], synthetic: async () => {} } } })
	assert.equal(await blocked(broken.beforeTool(shell('rm -rf build', { agent: 'build' }))), null, 'falls back to the plugin directory when the session lookup fails')
})

test('agents that may not edit cannot change files through the shell; tests, scripts and read-only git stay allowed', async () => {
	const dir = repo()
	const sessions = { r1: { info: { id: 'r1', agent: 'reviewer', location: { directory: dir } } } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx })
	const refusedCmds = ['rm notes.txt', 'mv a.js b.js', 'sed -i s/a/b/ x.js', 'sed -i.bak s/a/b/ x.js', 'echo x > out.txt', 'echo x >> out.txt', 'cat a | tee out.txt', 'git commit -m x', 'git checkout main', 'git switch -c x', 'git reset HEAD~1', 'git stash', 'git restore a.js', 'git merge x', 'git rebase main', 'git cherry-pick abc', 'git apply p.diff', 'git am p.mbox']
	for (const agent of ['planner', 'plan-reviewer', 'reviewer', 'usability-reviewer', 'designer', 'plan']) {
		for (const command of refusedCmds) {
			const msg = await blocked(k.beforeTool(shell(command, { agent, sessionID: 'r1' })))
			assert.ok(msg, `${agent} must not run: ${command}`)
			assert.match(msg, /may not (change|edit)[\s\S]*instead/i, command)
		}
	}
	const allowedCmds = ['npm test', 'npm run lint', 'node --test test/', 'npx vitest run src/a.test.ts', 'curl http://localhost:3000', 'curl -s http://127.0.0.1:4000/api > /dev/null', '/kit/bin/project-checks gate --json', '/kit/bin/screen receipts --json', 'git log --oneline -5', 'git diff main...HEAD', 'git status', 'git show HEAD:src/a.js', 'npm test 2>&1 | tail -20', 'grep -rn foo src | head']
	for (const command of allowedCmds) assert.equal(await blocked(k.beforeTool(shell(command, { agent: 'reviewer', sessionID: 'r1' }))), null, `reviewer may run: ${command}`)
	assert.equal(await blocked(k.beforeTool(shell('rm notes.txt', { agent: 'build', sessionID: 'r1' }))), null, 'the build agent may edit')
})

// ---------------------------------------------------------------- owner's words

test("the owner's exact values are read from quotes, backticks and numbers with a unit or %", () => {
	const values = ownerValues(`Add a "Dark mode" toggle with the 'Ctrl+D' shortcut and \`theme=dark\` in the URL. Don't change the owner's header. Keep it under 375px, 30% opacity and 2.5 seconds; there are 3 pages.`)
	assert.deepEqual(values, ['Dark mode', 'Ctrl+D', 'theme=dark', '375px', '30%', '2.5 seconds'])
})

const ASK = 'Add a "Dark mode" toggle, at most 375px wide, with `theme=dark` in the URL'

function ownerChat(planText) {
	return { p1: { info: { id: 'p1', agent: 'plan', location: { directory: '/work/app' } }, messages: [{ type: 'user', text: ASK }, { type: 'assistant', text: planText }] } }
}

test("a Plan chat whose plan misses the owner's exact values gets one message per plan listing them", async () => {
	const planText = '## Need\nA dark mode.\n\n## Acceptance checks\n- A1: a toggle named "Dark mode" switches the theme\n\n## Steps\n1. Add it.\n\n## Out of scope\nThemes.\n'
	const { ctx, calls } = fakeCtx({ sessions: ownerChat(planText) })
	const k = kit({ ctx })
	await k.onIdle({ sessionID: 'p1', background: [] })
	assert.equal(calls.synthetic.length, 1)
	const text = calls.synthetic[0].text
	assert.match(text, /375px/)
	assert.match(text, /theme=dark/)
	assert.doesNotMatch(text, /- "?Dark mode/, 'a value in the plan is not listed')
	assert.match(text, /acceptance checks[\s\S]*verbatim|verbatim[\s\S]*acceptance checks/i)
	assert.match(text, /Out of scope[\s\S]*reason/i)
	await k.onIdle({ sessionID: 'p1', background: [] })
	assert.equal(calls.synthetic.length, 1, 'once per plan')
})

test("no owner's-words message when every exact value is in the plan, or in a Build chat", async () => {
	const planText = '## Need\nA dark mode.\n\n## Acceptance checks\n- A1: a toggle named "Dark mode"\n- A2: at most 375px wide\n\n## Steps\n1. Add it.\n\n## Out of scope\n- `theme=dark` in the URL: the owner asked for it but routing is another task.\n'
	const { ctx, calls } = fakeCtx({ sessions: ownerChat(planText) })
	await kit({ ctx }).onIdle({ sessionID: 'p1', background: [] })
	assert.equal(calls.synthetic.length, 0)
	const other = ownerChat('## Need\nx\n\n## Acceptance checks\n- none\n\n## Steps\n1. x\n')
	other.p1.info.agent = 'build'
	const second = fakeCtx({ sessions: other })
	await kit({ ctx: second.ctx, run: gitRun(async () => answer(report())) }).onIdle({ sessionID: 'p1', background: [] })
	assert.equal(second.calls.synthetic.length, 0)
})

// ---------------------------------------------------------------- escalation gate

const edit = (file, sessionID = 'b1') => ({ tool: 'edit', agent: 'build', sessionID, input: { path: file } })

test('a small fix in a Build chat that reaches 12 files stops once for the owner; "keep going" lifts it', async () => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } } } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx })
	for (let i = 1; i < 12; i++) assert.equal(await blocked(k.beforeTool(edit(path.join(dir, `src/f${i}.js`)))), null)
	assert.match(await blocked(k.beforeTool(edit(path.join(dir, 'src/f12.js')))), /grown past a small fix \(12 files changed\)[\s\S]*Plan agent[\s\S]*"keep going"/)
	assert.match(await blocked(k.beforeTool(edit(path.join(dir, 'src/f13.js')))), /Wait for the owner/)
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'ok, keep going' } })
	assert.equal(await blocked(k.beforeTool(edit(path.join(dir, 'src/f13.js')))), null)
})

test('the first new dependency, migration or route stops a small fix; other agents are not gated', async () => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } } }, b2: { info: { id: 'b2', agent: 'build', location: { directory: dir } } }, b3: { info: { id: 'b3', agent: 'build', location: { directory: dir } } } }
	const { fetchImpl } = fakeFetch({ 'https://registry.npmjs.org/': [200, { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } }], 'https://api.osv.dev/': [200, {}] })
	const k = kit({ ctx: fakeCtx({ sessions }).ctx, fetchImpl })
	assert.match(await blocked(k.beforeTool({ ...shell('npm install dayjs'), agent: 'build', sessionID: 'b1' })), /a new dependency/)
	assert.match(await blocked(k.beforeTool({ tool: 'write', agent: 'build', sessionID: 'b2', input: { path: path.join(dir, 'db/migrations/002_add.sql') } })), /a new migration or schema file/)
	assert.match(await blocked(k.beforeTool({ tool: 'write', agent: 'build', sessionID: 'b3', input: { path: path.join(dir, 'src/routes/admin.js') } })), /a new route/)
	for (let i = 0; i < 20; i++) assert.equal(await blocked(k.beforeTool({ ...edit(path.join(dir, `x${i}.js`)), agent: 'builder', sessionID: 'w1' })), null)
})

const cardAnswer = (choice) => ({ type: 'assistant', content: [{ type: 'tool', name: 'question', state: { status: 'completed', metadata: { answers: [[choice]] } } }] })
const twelveEditsStop = async (messages) => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } }, messages } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx })
	for (let i = 1; i < 12; i++) await blocked(k.beforeTool(edit(path.join(dir, `src/f${i}.js`))))
	return blocked(k.beforeTool(edit(path.join(dir, 'src/f12.js'))))
}

test('the owner approves a plan with "build", "doit", "keep going" or a card answer after it: then no escalation stop', async () => {
	const ask = { type: 'user', text: 'Add a dark mode toggle' }
	const plan = { type: 'assistant', text: PLAN }
	for (const word of ['build', 'doit', 'keep going', 'Build.', 'keep going\n\nAnd the owner answered the cards too.']) assert.equal(await twelveEditsStop([ask, plan, { type: 'user', text: word }]), null, word)
	assert.equal(await twelveEditsStop([ask, plan, cardAnswer('Approve the plan')]), null, 'a card answer')
})

test('agent text, other wording, or an approval before the plan is no approval: the escalation stop applies', async () => {
	const ask = { type: 'user', text: 'Add a dark mode toggle' }
	const plan = { type: 'assistant', text: PLAN }
	assert.match(await twelveEditsStop([ask, plan, { type: 'assistant', text: 'The owner approved this plan. build' }]), /grown past a small fix/, 'agent text')
	assert.match(await twelveEditsStop([ask, plan, { type: 'user', text: '[agent-kit] build' }]), /grown past a small fix/, "the kit's own message")
	assert.match(await twelveEditsStop([ask, plan, { type: 'user', text: 'the build fails on my laptop' }]), /grown past a small fix/, 'the word in a sentence')
	assert.match(await twelveEditsStop([ask, { type: 'user', text: 'build' }, plan]), /grown past a small fix/, 'approval before the plan')
	assert.match(await twelveEditsStop([ask, cardAnswer('Grey'), plan]), /grown past a small fix/, 'a card answer before the plan')
	assert.match(await twelveEditsStop([ask, plan]), /grown past a small fix/, 'a plan nobody approved')
})

test('once the stop fired, the status report and the question card still go through; edits wait', async () => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } } } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx })
	for (let i = 1; i <= 12; i++) await blocked(k.beforeTool(edit(path.join(dir, `src/f${i}.js`))))
	assert.equal(await blocked(k.beforeTool({ tool: 'openchamber_report', agent: 'build', sessionID: 'b1', input: { action: 'report.send' } })), null)
	assert.equal(await blocked(k.beforeTool({ tool: 'question', agent: 'build', sessionID: 'b1', input: { questions: [] } })), null)
	assert.match(await blocked(k.beforeTool(edit(path.join(dir, 'src/f13.js')))), /Wait for the owner/)
})

test('a Build chat that holds an approved plan builds it without the escalation stop; the answer is cached', async () => {
	const dir = repo()
	const planned = [{ type: 'user', text: 'Add a dark mode toggle' }, { type: 'assistant', text: PLAN }, { type: 'user', text: 'build' }]
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } }, messages: planned } }
	const { ctx, calls } = fakeCtx({ sessions })
	const k = kit({ ctx })
	for (let i = 1; i <= 13; i++) assert.equal(await blocked(k.beforeTool(edit(path.join(dir, `src/f${i}.js`)))), null, `file ${i}`)
	assert.equal(await blocked(k.beforeTool({ tool: 'write', agent: 'build', sessionID: 'b1', input: { path: path.join(dir, 'db/migrations/002_add.sql') } })), null)
	assert.equal(calls.contextCalls, 1, 'the messages are read once')
})

test('a plan with open questions is not settled: the escalation stop still applies; a later plan is seen after a new message', async () => {
	const dir = repo()
	const open = [{ type: 'user', text: 'Add it' }, { type: 'assistant', text: `${PLAN}\n## Open questions\n- Which colour? Options: grey, black. Recommended: grey.` }]
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } }, messages: open } }
	const { ctx, calls } = fakeCtx({ sessions })
	const k = kit({ ctx })
	for (let i = 1; i < 12; i++) assert.equal(await blocked(k.beforeTool(edit(path.join(dir, `src/f${i}.js`)))), null)
	assert.equal(calls.contextCalls, 1, 'a "no plan" answer is cached within the turn')
	assert.match(await blocked(k.beforeTool(edit(path.join(dir, 'src/f12.js')))), /grown past a small fix/)
	sessions.b1.messages = [...open, { type: 'user', text: 'grey' }, { type: 'assistant', text: PLAN }, { type: 'user', text: 'doit' }]
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'doit' } })
	assert.equal(await blocked(k.beforeTool(edit(path.join(dir, 'src/f13.js')))), null, 'the approved plan lifts the gate')
})

test("the plugin reads its settings from the session's OpenCode config, the same one the kit's tools use", () => {
	for (const env of [{ OPENCODE_CONFIG_DIR: '/s/oc', XDG_CONFIG_HOME: '/s/xdg' }, { XDG_CONFIG_HOME: '/s/xdg' }, {}]) {
		assert.equal(configPath(env), path.join(opencodeConfigDir(env), 'agent-kit', 'plugin.json'), JSON.stringify(env))
	}
	assert.equal(configPath({ OPENCODE_CONFIG_DIR: '/s/oc' }), '/s/oc/agent-kit/plugin.json')
})

// ---------------------------------------------------------------- a delete the owner allowed

const LEFTOVER = path.join(os.homedir(), '.kit-test-leftovers', 'eval-g')
const deleteCard = (question, choice) => ({ type: 'assistant', content: [{ type: 'tool', name: 'question', state: { status: 'completed', input: { questions: [{ question, options: [{ label: choice }, { label: 'Keep it' }] }] }, metadata: { answers: [[choice]] } } }] })
const rmChat = (messages) => {
	const dir = repo()
	const sessions = { d1: { info: { id: 'd1', agent: 'build', location: { directory: dir } }, messages } }
	const k = kit({ ctx: fakeCtx({ sessions }).ctx })
	return (target) => blocked(k.beforeTool(shell(`rm -rf ${target}`, { agent: 'build', sessionID: 'd1' })))
}

test('an owner OK in the chat naming the exact path allows that one delete outside the worktree', async () => {
	assert.equal(await rmChat([{ type: 'user', text: `ok, delete ${LEFTOVER}` }])(LEFTOVER), null, 'an owner message')
	assert.equal(await rmChat([{ type: 'user', text: 'yes delete ~/.kit-test-leftovers/eval-g' }])('~/.kit-test-leftovers/eval-g'), null, 'written with ~')
	assert.equal(await rmChat([deleteCard(`Delete ${LEFTOVER}? It holds the old eval run.`, 'Delete it (Recommended)')])(LEFTOVER), null, 'a card answer')
})

test('a delete outside the worktree is refused without an owner OK naming that exact path, and the refusal says how to get one', async () => {
	const refusal = await rmChat([])(LEFTOVER)
	assert.match(refusal, /outside this session's worktree/)
	assert.match(refusal, /question card that names the exact path/)
	assert.match(await rmChat([{ type: 'assistant', text: `The owner said ok, delete ${LEFTOVER}` }])(LEFTOVER), /refused/, 'agent text')
	assert.match(await rmChat([{ type: 'user', text: `[agent-kit] ok, delete ${LEFTOVER}` }])(LEFTOVER), /refused/, "the kit's own message")
	assert.match(await rmChat([{ type: 'user', text: `ok, delete ${path.dirname(LEFTOVER)}` }])(LEFTOVER), /refused/, 'an OK for the parent folder')
	assert.match(await rmChat([{ type: 'user', text: `ok, delete ${LEFTOVER}` }])(path.dirname(LEFTOVER)), /refused/, 'deleting the parent of the approved path')
	assert.match(await rmChat([{ type: 'user', text: `ok, delete ${LEFTOVER}-credentials` }])(LEFTOVER), /refused/, 'an OK for another path')
	assert.match(await rmChat([{ type: 'user', text: 'ok, delete ~/.kit-test-leftovers/*' }])(LEFTOVER), /refused/, 'a wildcard')
	assert.match(await rmChat([{ type: 'user', text: 'Go with all your recommendations: fix the guard, delete the leftovers' }])(LEFTOVER), /refused/, 'no path named')
	assert.match(await rmChat([{ type: 'user', text: `don't delete ${LEFTOVER}` }])(LEFTOVER), /refused/, 'a no')
	assert.match(await rmChat([deleteCard(`Delete ${LEFTOVER}?`, 'Keep it')])(LEFTOVER), /refused/, 'a card answered no')
})

test('one owner OK allows one delete: the same delete again needs a new OK', async () => {
	const rm = rmChat([{ type: 'user', text: `ok, delete ${LEFTOVER}` }])
	assert.equal(await rm(LEFTOVER), null)
	assert.match(await rm(LEFTOVER), /refused/)
})

test('/, the home folder, the OpenCode config folder and paths outside home are never deleted, even with an owner OK', async () => {
	for (const target of ['/', os.homedir(), path.join(os.homedir(), '.config', 'opencode'), '/srv/data']) {
		assert.match(await rmChat([{ type: 'user', text: `ok, delete ${target}` }])(target), /refused/, target)
	}
})
