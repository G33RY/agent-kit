import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAgentKit, parseInstalls, externalHosts, findPlan, DEFAULTS } from '../global/plugins/agent-kit/index.js'

// ---------------------------------------------------------------- fakes

const repo = () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-plugin-'))
	fs.writeFileSync(path.join(dir, 'dev-env'), '#!/bin/sh\n')
	return dir
}

const PLAN = '## Need\nA dark mode.\n\n## Acceptance checks\n- A1: the toggle says "Dark"\n\n## Steps\n1. Add it.\n\n## Out of scope\nThemes.\n'

// A fake OpenCode plugin context: sessions with an agent, a directory and messages.
function fakeCtx({ sessions = {}, reviewReply = '{"blocking":[],"notes":[]}' } = {}) {
	const calls = { prompts: [], synthetic: [], created: [] }
	const store = new Map()
	const ctx = {
		location: { directory: '/nowhere' },
		storage: { get: async (k) => store.get(k), set: async (k, v) => store.set(k, v) },
		session: {
			get: async ({ sessionID }) => sessions[sessionID]?.info ?? null,
			context: async ({ sessionID }) => sessions[sessionID]?.messages ?? [],
			create: async (input) => {
				calls.created.push(input)
				const id = `ses_review${calls.created.length}`
				sessions[id] = { info: { id, agent: input.agent, location: input.location }, messages: [] }
				return { id }
			},
			prompt: async (input) => {
				calls.prompts.push(input)
				if (input.sessionID.startsWith('ses_review')) sessions[input.sessionID].messages.push({ type: 'assistant', content: [{ type: 'text', text: reviewReply }] })
			},
			wait: async () => {},
			synthetic: async (input) => calls.synthetic.push(input),
		},
	}
	return { ctx, calls, sessions }
}

// A fake fetch: npm, PyPI and OSV answers by URL, and OpenChamber's start route.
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
const config = (over = {}) => ({ ...DEFAULTS, reviewerModel: 'acme/mid', ...over })
const kit = (opts = {}) => createAgentKit({ env: { OPENCHAMBER_AGENT_TOOL_URL: 'http://127.0.0.1:4100/api/agent-tool' }, run: passing, config: config(opts.config), ...opts })
const blocked = async (p) => {
	try {
		await p
		return null
	} catch (err) {
		return err.message
	}
}
const shell = (command, extra = {}) => ({ tool: 'shell', agent: 'builder', sessionID: 's1', input: { command }, ...extra })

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

// ---------------------------------------------------------------- build trigger

function planChat({ agent = 'plan', messages } = {}) {
	return {
		s1: {
			info: { id: 's1', agent, location: { directory: '/work/app' } },
			messages: messages ?? [
				{ type: 'user', content: [{ type: 'text', text: 'Add a dark mode toggle' }] },
				{ type: 'assistant', content: [{ type: 'text', text: `Here is the plan.\n\n${PLAN}` }] },
			],
		},
	}
}

test('"build" in a Plan chat starts the feature workflow from the latest plan, reporting into that chat, once', async () => {
	const { ctx } = fakeCtx({ sessions: planChat() })
	const { fetchImpl, seen } = fakeFetch({ 'http://127.0.0.1:4100/api/openchamber/workflows/start': [200, { runId: 'run_1' }] })
	const k = kit({ ctx, fetchImpl })
	const event = { sessionID: 's1', prompt: { text: 'build' } }
	await k.onPrompt(event)
	assert.equal(seen.length, 1)
	const body = JSON.parse(seen[0].init.body)
	assert.deepEqual(body, { directory: '/work/app', name: 'feature', sessionId: 's1', args: { goal: 'Add a dark mode toggle', plan: PLAN.trim() } })
	assert.match(event.prompt.text, /started as run_1/)
	const again = { sessionID: 's1', prompt: { text: 'build' } }
	await k.onPrompt(again)
	assert.equal(seen.length, 1, 'the same plan is not started twice')
	assert.match(again.prompt.text, /already running as run_1/)
})

test('/build does the same as "build"', async () => {
	const { ctx, calls } = fakeCtx({ sessions: planChat() })
	const { fetchImpl, seen } = fakeFetch({ 'http://127.0.0.1:4100/api/openchamber/workflows/start': [200, { runId: 'run_2' }] })
	await kit({ ctx, fetchImpl }).onBuildCommand({ sessionID: 's1' })
	assert.equal(seen.length, 1)
	assert.match(calls.prompts[0].text, /started as run_2/)
})

test('only exactly "build" triggers, only in a Plan chat, and never without a settled plan', async () => {
	const start = { 'http://127.0.0.1:4100/api/openchamber/workflows/start': [200, { runId: 'run_x' }] }
	for (const text of ['build it', 'Build the toggle', 'build.', 'please build']) {
		const { fetchImpl, seen } = fakeFetch(start)
		const event = { sessionID: 's1', prompt: { text } }
		await kit({ ctx: fakeCtx({ sessions: planChat() }).ctx, fetchImpl }).onPrompt(event)
		assert.equal(seen.length, 0, text)
		assert.equal(event.prompt.text, text, 'other messages are untouched')
	}
	const { fetchImpl, seen } = fakeFetch(start)
	const inBuild = { sessionID: 's1', prompt: { text: 'build' } }
	await kit({ ctx: fakeCtx({ sessions: planChat({ agent: 'build' }) }).ctx, fetchImpl }).onPrompt(inBuild)
	assert.equal(seen.length, 0)
	assert.equal(inBuild.prompt.text, 'build', 'in a Build chat "build" is an ordinary message')
	const open = planChat({ messages: [{ type: 'user', text: 'Add it' }, { type: 'assistant', text: `${PLAN}\n## Open questions\n- Which colour? Options: grey, black. Recommended: grey.` }] })
	const pending = { sessionID: 's1', prompt: { text: 'build' } }
	await kit({ ctx: fakeCtx({ sessions: open }).ctx, fetchImpl }).onPrompt(pending)
	assert.equal(seen.length, 0)
	assert.match(pending.prompt.text, /Building could not start: the plan still has open questions/)
	assert.match(findPlan([{ type: 'user', text: 'x' }, { type: 'assistant', text: 'Sure, sounds good.' }]).error, /there is no plan yet/)
})

test('without OpenChamber, or when it refuses, the owner is told why building did not start', async () => {
	const { ctx } = fakeCtx({ sessions: planChat() })
	const outside = { sessionID: 's1', prompt: { text: 'build' } }
	await createAgentKit({ ctx, env: {}, run: passing, config: config() }).onPrompt(outside)
	assert.match(outside.prompt.text, /not running under OpenChamber/)
	const { fetchImpl } = fakeFetch({ 'http://127.0.0.1:4100/api/openchamber/workflows/start': [404, { error: 'workflow feature not found' }] })
	const refused = { sessionID: 's1', prompt: { text: 'build' } }
	await kit({ ctx: fakeCtx({ sessions: planChat() }).ctx, fetchImpl }).onPrompt(refused)
	assert.match(refused.prompt.text, /OpenChamber refused to start the workflow \(HTTP 404: .*workflow feature not found/)
})

// ---------------------------------------------------------------- push gate

const gitRun = (checks, record = []) => async (command, opts) => {
	record.push(command)
	if (command.startsWith('git rev-parse')) return { code: 0, output: 'abc123\n' }
	if (command.startsWith('git status')) return { code: 0, output: '' }
	return checks(command, opts)
}

test('a push runs ./dev-env check and build first and is blocked with the failing lines', async () => {
	const dir = repo()
	const { ctx } = fakeCtx()
	const run = gitRun(async () => ({ code: 1, output: 'FAIL test/a.test.js\n  expected 2, got 3\n' }))
	const msg = await blocked(kit({ ctx, run }).beforeTool(shell('git push origin main', { input: { command: 'git push origin main', workdir: dir } })))
	assert.match(msg, /Push blocked: \.\/dev-env check and build failed \(exit 1\):\nFAIL test\/a\.test\.js\n {2}expected 2, got 3/)
})

test('after the checks pass, a cheaper-tier reviewer reads the change; a blocking finding stops the push', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx({ reviewReply: 'Done.\n{"blocking":[{"file":"src/a.js","issue":"deletes user data","evidence":"line 9 drops the table"}],"notes":[]}' })
	const msg = await blocked(kit({ ctx, run: gitRun(passing) }).beforeTool(shell('git push', { input: { command: 'git push', workdir: dir } })))
	assert.match(msg, /review before the push found blocking problems[\s\S]*src\/a\.js: deletes user data \(line 9 drops the table\)/)
	assert.deepEqual(calls.created[0].model, { providerID: 'acme', id: 'mid' })
	assert.equal(calls.created[0].agent, 'reviewer')
	assert.deepEqual(calls.created[0].location, { directory: dir })
	assert.equal(calls.created[0].parentID, undefined, 'the review does not wake the chat that pushes')
})

test('a clean review lets the push through, and the same tree is not checked twice; --no-verify is refused', async () => {
	const dir = repo()
	const { ctx, calls } = fakeCtx()
	const record = []
	const k = kit({ ctx, run: gitRun(passing, record) })
	const push = shell('git push', { input: { command: 'git push', workdir: dir } })
	assert.equal(await blocked(k.beforeTool(push)), null)
	assert.equal(await blocked(k.beforeTool(push)), null)
	assert.equal(record.filter((c) => c.includes('dev-env')).length, 1)
	assert.equal(calls.created.length, 1)
	assert.match(await blocked(k.beforeTool(shell('git push --no-verify', { input: { command: 'git push --no-verify', workdir: dir } }))), /--no-verify is blocked/)
	assert.equal(await blocked(k.beforeTool(shell('gh pr create --fill', { input: { command: 'gh pr create --fill', workdir: dir } }))), null, 'gh pr create on the same green tree')
})

test('a review that answers with no usable verdict blocks the push', async () => {
	const dir = repo()
	const { ctx } = fakeCtx({ reviewReply: 'Looks fine to me!' })
	assert.match(await blocked(kit({ ctx, run: gitRun(passing) }).beforeTool(shell('git push', { input: { command: 'git push', workdir: dir } }))), /gave no usable answer/)
})

// ---------------------------------------------------------------- done gate

test('a Build chat whose checks fail at done gets one extra turn with the failure, not two', async () => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } }, messages: [] } }
	const { ctx, calls } = fakeCtx({ sessions })
	const k = kit({ ctx, run: gitRun(async () => ({ code: 2, output: 'lint: 3 problems\n' })) })
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'fix the typo' } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 1)
	assert.match(calls.synthetic[0].text, /check and \.\/dev-env build and they failed:\n\.\/dev-env check and build failed \(exit 2\):\nlint: 3 problems/)
	await k.onPrompt({ sessionID: 'b1', prompt: { text: calls.synthetic[0].text } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 1, 'at most one extra turn')
	await k.onPrompt({ sessionID: 'b1', prompt: { text: 'try again' } })
	await k.onIdle({ sessionID: 'b1', background: [] })
	assert.equal(calls.synthetic.length, 2, 'a new owner message is a new turn')
})

test('the done gate leaves passing trees, other agents, child sessions and running background work alone', async () => {
	const dir = repo()
	const sessions = {
		ok: { info: { id: 'ok', agent: 'build', location: { directory: dir } } },
		plan: { info: { id: 'plan', agent: 'plan', location: { directory: dir } } },
		child: { info: { id: 'child', agent: 'build', parentID: 'ok', location: { directory: dir } } },
	}
	const { ctx, calls } = fakeCtx({ sessions })
	await kit({ ctx, run: gitRun(passing) }).onIdle({ sessionID: 'ok', background: [] })
	const failing = kit({ ctx, run: gitRun(async () => ({ code: 1, output: 'x' })) })
	await failing.onIdle({ sessionID: 'plan', background: [] })
	await failing.onIdle({ sessionID: 'child', background: [] })
	await failing.onIdle({ sessionID: 'ok', background: ['job_1'] })
	assert.equal(calls.synthetic.length, 0)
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

test('the first new dependency, migration or route stops a small fix; the workflow builder is not gated', async () => {
	const dir = repo()
	const sessions = { b1: { info: { id: 'b1', agent: 'build', location: { directory: dir } } }, b2: { info: { id: 'b2', agent: 'build', location: { directory: dir } } }, b3: { info: { id: 'b3', agent: 'build', location: { directory: dir } } } }
	const { fetchImpl } = fakeFetch({ 'https://registry.npmjs.org/': [200, { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } }], 'https://api.osv.dev/': [200, {}] })
	const k = kit({ ctx: fakeCtx({ sessions }).ctx, fetchImpl })
	assert.match(await blocked(k.beforeTool({ ...shell('npm install dayjs'), agent: 'build', sessionID: 'b1' })), /a new dependency/)
	assert.match(await blocked(k.beforeTool({ tool: 'write', agent: 'build', sessionID: 'b2', input: { path: path.join(dir, 'db/migrations/002_add.sql') } })), /a new migration or schema file/)
	assert.match(await blocked(k.beforeTool({ tool: 'write', agent: 'build', sessionID: 'b3', input: { path: path.join(dir, 'src/routes/admin.js') } })), /a new route/)
	for (let i = 0; i < 20; i++) assert.equal(await blocked(k.beforeTool({ ...edit(path.join(dir, `x${i}.js`)), agent: 'builder', sessionID: 'w1' })), null)
})
