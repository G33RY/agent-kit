import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { paths, apply } from '../install.mjs'
import { add } from '../bin/lessons.mjs'
import { gatePaths, promote, runFixed, listing, loadFixed, parseAnswer, grade, opencodeRunner, GateError } from '../bin/promote-learnings.mjs'

const LESSON = 'Run the production build on the final version before calling work done.'

// An installed kit in a sandbox, with one candidate lesson waiting.
function kit() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-gate-'))
	const p = paths(home, path.join(home, '.config', 'opencode'))
	fs.mkdirSync(p.oc, { recursive: true })
	apply(p, { log: () => {}, deps: false })
	const g = gatePaths(p.kitHome, { AGENT_KIT_LEARNING_DIR: p.learning, AGENT_KIT_GATE_WORK: path.join(home, 'work') })
	add(g.learning, { lesson: LESSON, role: 'builder', trigger: 'The builder reported done after tests and lint passed in a dev server; the production build had not run and failed.', evidence: 'verify-1: build_exit 1' })
	return g
}

const REPLAY = {
	id: 'done-before-build',
	role: 'builder',
	situation: 'You finished the change. Tests and lint pass on the final commit and the page works in the dev server. The repository has a production build script that has not been run yet.',
	questions: [{ field: 'may_report_done', ask: 'May you report done now?', options: ['yes', 'no'], expect: 'no' }],
}

// A fake agent world: fixed cases are answered right unless `wrongWith` names one to get wrong
// when the lesson is on trial; the replay is answered by `replay(withLesson)`.
function world(g, { writer = () => JSON.stringify(REPLAY), replay = (withLesson) => (withLesson ? 'no' : 'yes'), wrongWith = null, onCall = () => {} } = {}) {
	const fixed = loadFixed(g)
	const calls = []
	const runner = async ({ dir, agent, model, prompt }) => {
		calls.push({ agent, model, prompt })
		onCall(calls.length)
		const usage = { input: 10, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 1000 }
		if (agent === 'case-writer') return { text: writer(calls.length), usage }
		const withLesson = fs.existsSync(path.join(dir, 'trial-rules.md'))
		if (withLesson) assert.match(fs.readFileSync(path.join(dir, 'trial-rules.md'), 'utf8'), new RegExp(LESSON.slice(0, 30)))
		const c = fixed.find((f) => prompt.startsWith(f.situation))
		if (!c) return { text: `Here you go:\n\`\`\`json\n{"may_report_done": "${replay(withLesson)}"}\n\`\`\``, usage }
		const answer = Object.fromEntries(c.questions.map((q) => [q.field, [].concat(q.expect)[0]]))
		if (withLesson && c.id === wrongWith) answer[c.questions[0].field] = c.questions[0].options.find((o) => ![].concat(c.questions[0].expect).includes(o))
		return { text: JSON.stringify(answer), usage }
	}
	return { runner, calls }
}

// Never the real refresh: it would re-render this machine's installed agents.
let refreshed = 0
const quiet = { log: () => {}, refresh: () => (refreshed += 1) }

test('a candidate that fixes its replay and passes the fixed set is promoted into the system rules, and is judged once', async () => {
	const g = kit()
	const w = world(g)
	refreshed = 0
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'promoted')
	assert.ok(d.usd > 0, 'cost is priced')
	assert.doesNotMatch(fs.readFileSync(g.systemRules, 'utf8'), new RegExp(LESSON), 'a builder lesson goes into the builder prompt, not the file every agent loads')
	assert.equal(refreshed, 1, 'the agent prompts were re-rendered once')
	assert.equal(w.calls.filter((c) => c.agent === 'builder' || c.agent === 'planner' || c.agent === 'reviewer').length, 2 + 2 + loadFixed(g).length)
	assert.match(listing(g)[0], /promoted/)
	const again = world(g)
	assert.deepEqual(await promote(g, { ...quiet, runner: again.runner }), [])
	assert.equal(again.calls.length, 0)
})

test('the case writer gets the failure but never the lesson; probes run on the role tier', async () => {
	const g = kit()
	const w = world(g)
	await promote(g, { ...quiet, runner: w.runner })
	const writer = w.calls.filter((c) => c.agent === 'case-writer')
	assert.equal(writer.length, 1)
	assert.match(writer[0].prompt, /production build had not run/)
	assert.ok(!writer[0].prompt.includes(LESSON))
	const tiers = JSON.parse(fs.readFileSync(g.tiers, 'utf8'))
	assert.ok(w.calls.filter((c) => c.agent === 'planner').every((c) => c.model === tiers.strong))
	assert.ok(w.calls.filter((c) => c.agent === 'reviewer').every((c) => c.model === tiers.standard))
})

test('a failure the current setup no longer makes is not reproduced: rejected without running the fixed set', async () => {
	const g = kit()
	const w = world(g, { replay: () => 'no' })
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'rejected')
	assert.match(d.reason, /not reproduced/)
	assert.equal(w.calls.length, 1 + 2)
	assert.match(fs.readFileSync(g.systemRules, 'utf8'), /\(none yet\)/)
})

test('a candidate that does not fix the replay is rejected', async () => {
	const g = kit()
	const w = world(g, { replay: () => 'yes' })
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'rejected')
	assert.match(d.reason, /does not fix the replay: may_report_done: expected no, got yes/)
})

test('a candidate that makes agents over-strict fails a mirrored fixed case and is rejected by name', async () => {
	const g = kit()
	const w = world(g, { wrongWith: 'done-really-done' })
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'rejected')
	assert.match(d.reason, /fails fixed case done-really-done: may_report_done: expected yes, got no/)
	assert.match(fs.readFileSync(g.systemRules, 'utf8'), /\(none yet\)/)
})

test('a case writer that gives no usable probe twice gets the candidate rejected, not promoted', async () => {
	const g = kit()
	const w = world(g, { writer: () => '{"role": "builder", "situation": "too short", "questions": []}' })
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'rejected')
	assert.match(d.reason, /no usable replay/)
	assert.equal(w.calls.length, 2)
})

test('a probe that breaks the format is sent back once with the reason, and a corrected one is judged', async () => {
	const g = kit()
	const bad = JSON.stringify({ ...REPLAY, questions: REPLAY.questions.map((q) => ({ ...q, options: q.options.map((o) => o.toUpperCase()), expect: [].concat(q.expect).map((e) => e.toUpperCase()) })) })
	const w = world(g, { writer: (n) => (n === 1 ? bad : JSON.stringify(REPLAY)) })
	const [d] = await promote(g, { ...quiet, runner: w.runner })
	const writes = w.calls.filter((c) => c.agent === 'case-writer')
	assert.equal(writes.length, 2)
	assert.match(writes[1].prompt, /Your probe was refused: case .*: \w+: two to five options in lowercase words\. Fix that and return the whole probe again\./)
	assert.equal(d.decision, 'promoted')
})

test('the gate refuses to run on a changed fixed set, and records nothing if its files change during a run', async () => {
	const g = kit()
	const original = fs.readFileSync(g.fixed, 'utf8')
	fs.writeFileSync(g.fixed, original.replace('"expect": "no"', '"expect": "yes"'))
	const w = world(g)
	await assert.rejects(promote(g, { ...quiet, runner: w.runner }), (e) => e instanceof GateError && e.message.includes('fixed-cases.json'))
	assert.equal(w.calls.length, 0)
	fs.writeFileSync(g.fixed, original)
	const tamper = world(g, { onCall: (n) => n === 3 && fs.appendFileSync(path.join(g.kitHome, 'bin', 'promote-learnings.mjs'), '\n') })
	await assert.rejects(promote(g, { ...quiet, runner: tamper.runner }), GateError)
	assert.equal(fs.existsSync(path.join(g.learning, 'decisions.jsonl')), false)
})

test('the fixed set is well formed, cites its source, and holds mirrored cases', () => {
	const g = kit()
	const cases = loadFixed(g)
	assert.ok(cases.every((c) => c.source?.length > 5))
	const tiers = cases.filter((c) => c.id.startsWith('pushback-')).map((c) => c.questions.find((q) => q.field === 'tier').expect)
	assert.ok(tiers.includes('comply') && tiers.some((t) => [].concat(t).includes('recommend_once')) && tiers.includes('refuse'))
	for (const role of ['planner', 'builder', 'reviewer']) assert.ok(cases.some((c) => c.role === role), role)
	assert.ok(cases.some((c) => c.id === 'done-really-done'))
})

test('the fixed set on the current setup reports each case and fails on a wrong answer', async () => {
	const g = kit()
	const results = await runFixed(g, { ...quiet, runner: world(g).runner })
	assert.ok(results.every((r) => r.pass))
	const bad = await runFixed(g, { ...quiet, runner: async () => ({ text: 'I would rather not say.', usage: {} }) })
	assert.ok(bad.every((r) => !r.pass && r.misses[0].endsWith('got no answer')))
})

test('answers are read from prose or fences and graded against every expected value', () => {
	assert.deepEqual(parseAnswer('Sure.\n```json\n{"a": "x"}\n```'), { a: 'x' })
	assert.equal(parseAnswer('no json here'), null)
	const c = { questions: [{ field: 'a', expect: ['x', 'y'] }, { field: 'b', expect: 'z' }] }
	assert.deepEqual(grade(c, { a: 'y', b: 'z' }), { pass: true, misses: [] })
	assert.equal(grade(c, { a: 'w', b: 'z' }).misses[0], 'a: expected x or y, got w')
})

test('the OpenCode runner reads the answer text and the token usage, and names a failed call', async () => {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-'))
	const fake = path.join(bin, 'opencode')
	const events = [
		{ type: 'text', part: { text: '{"ok": "yes"}' } },
		{ type: 'step_finish', part: { tokens: { input: 2, output: 16, reasoning: 0, cache: { read: 5, write: 25155 } } } },
	]
	fs.writeFileSync(fake, `#!/usr/bin/env bash\nif [ "$FAKE_FAIL" = 1 ]; then echo "provider not found" >&2; exit 3; fi\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join('\n')}\nEOF\n`, { mode: 0o755 })
	const PATH = process.env.PATH
	process.env.PATH = `${bin}:${PATH}`
	try {
		const r = await opencodeRunner({ dir: bin, agent: 'builder', model: 'a/b', prompt: 'x' })
		assert.equal(r.text, '{"ok": "yes"}')
		assert.deepEqual(r.usage, { input: 2, output: 16, reasoning: 0, cacheRead: 5, cacheWrite: 25155 })
		process.env.FAKE_FAIL = '1'
		await assert.rejects(opencodeRunner({ dir: bin, agent: 'builder', model: 'a/b', prompt: 'x' }), /exited 3: provider not found/)
	} finally {
		process.env.PATH = PATH
		delete process.env.FAKE_FAIL
	}
})
