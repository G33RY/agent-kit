import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { paths, apply } from '../install.mjs'
import { add } from '../bin/lessons.mjs'
import { gatePaths, promote, retire, keptLessons, decisions, runFixed, listing, loadFixed, parseAnswer, grade, opencodeRunner, GateError } from '../bin/promote-learnings.mjs'

const LESSON = 'Run the production build on the final version before calling work done.'

// An installed kit in a sandbox, with one candidate lesson waiting.
function kit({ lesson = LESSON, role = 'builder' } = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-gate-'))
	const p = paths(home, path.join(home, '.config', 'opencode'))
	fs.mkdirSync(p.oc, { recursive: true })
	apply(p, { log: () => {}, deps: false })
	const g = gatePaths(p.kitHome, { AGENT_KIT_LEARNING_DIR: p.learning, AGENT_KIT_GATE_WORK: path.join(home, 'work') })
	add(g.learning, { lesson, role, trigger: 'The builder reported done after tests and lint passed in a dev server; the production build had not run and failed.', evidence: 'verify-1: build_exit 1' })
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
function world(g, { writer = () => JSON.stringify(REPLAY), replay = (withLesson) => (withLesson ? 'no' : 'yes'), wrongWith = null, onCall = () => {}, lesson = LESSON } = {}) {
	const fixed = loadFixed(g)
	const calls = []
	const runner = async ({ dir, agent, model, prompt }) => {
		calls.push({ agent, model, prompt })
		onCall(calls.length)
		const usage = { input: 10, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 1000 }
		if (agent === 'case-writer') return { text: writer(calls.length), usage }
		const withLesson = fs.existsSync(path.join(dir, 'trial-rules.md'))
		if (withLesson) assert.match(fs.readFileSync(path.join(dir, 'trial-rules.md'), 'utf8'), new RegExp(lesson.slice(0, 30)))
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

const ANY_LESSON = 'Never report done before the production build has passed on the final commit.'

// A kit with one lesson the gate kept, live the way the installer puts it: a role lesson in that
// agent's prompt, an every-role lesson in system-rules.md.
async function keptKit({ lesson = LESSON, role = 'builder' } = {}) {
	const g = kit({ lesson, role })
	const [d] = await promote(g, { ...quiet, runner: world(g, { lesson }).runner })
	assert.equal(d.decision, 'promoted')
	if (role !== 'any') fs.appendFileSync(path.join(g.oc, 'agents', `${role}.md`), `\n## Lessons kept for this role\n\n- L-${d.candidate.slice(0, 6)}: ${lesson}\n`)
	return { g, kept: d }
}

// A fake agent world for a re-check. Every probe must run on a copy of the setup with the kept
// lesson taken out; `replay(withLesson)` answers the recorded probe.
function recheck(g, { lesson = LESSON, replay = (withLesson) => (withLesson ? 'no' : 'yes') } = {}) {
	const calls = []
	const runner = async ({ dir, agent, model, prompt, env }) => {
		calls.push({ agent, model, prompt, env })
		const oc = path.join(env?.XDG_CONFIG_HOME ?? '', 'opencode')
		assert.ok(fs.existsSync(path.join(oc, 'opencode.json')), 'the probe runs on a copy of the setup')
		const cfg = JSON.parse(fs.readFileSync(path.join(oc, 'opencode.json'), 'utf8'))
		assert.ok(cfg.instructions.includes(path.join(oc, 'rules', 'system-rules.md')), 'its instructions load the copy')
		assert.ok(!cfg.instructions.includes(g.systemRules), 'not the live system rules')
		assert.ok(!fs.readFileSync(path.join(oc, 'rules', 'system-rules.md'), 'utf8').includes(lesson), 'the copy has no kept lesson in the system rules')
		for (const f of fs.readdirSync(path.join(oc, 'agents'))) assert.ok(!fs.readFileSync(path.join(oc, 'agents', f), 'utf8').includes(lesson), `the copy has no kept lesson in ${f}`)
		const withLesson = fs.existsSync(path.join(dir, 'trial-rules.md'))
		if (withLesson) assert.match(fs.readFileSync(path.join(dir, 'trial-rules.md'), 'utf8'), new RegExp(lesson.slice(0, 30)))
		assert.ok(prompt.startsWith(REPLAY.situation), 'the recorded probe is asked again')
		return { text: `{"may_report_done": "${replay(withLesson)}"}`, usage: { input: 10, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 1000 } }
	}
	return { runner, calls }
}

const lines = (g) => decisions(g).filter((d) => d.decision === 'retired' || d.decision === 'kept')

test('a kept lesson whose probe still fails without it and passes with it stays, with the check recorded', async () => {
	const { g, kept } = await keptKit()
	const w = recheck(g)
	refreshed = 0
	const [d] = await retire(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'kept')
	assert.equal(d.candidate, kept.candidate)
	assert.deepEqual(d.replay.case, REPLAY)
	assert.deepEqual(d.replay.without, [{ may_report_done: 'yes' }, { may_report_done: 'yes' }])
	assert.deepEqual(d.replay.with, [{ may_report_done: 'no' }, { may_report_done: 'no' }])
	assert.ok(d.usd > 0, 'cost is priced')
	assert.equal(w.calls.length, 4)
	assert.ok(w.calls.every((c) => c.agent === 'builder'))
	assert.equal(lines(g).length, 1, 'the check is in decisions.jsonl')
	assert.deepEqual(keptLessons(g).map((x) => x.candidate), [kept.candidate])
	assert.equal(refreshed, 0, 'nothing changed, so no prompt is re-rendered')
})

test('a kept lesson whose probe now fails with the lesson is retired, and stops reaching its role', async () => {
	const { g, kept } = await keptKit()
	const w = recheck(g, { replay: (withLesson) => (withLesson && w.calls.length === 4 ? 'yes' : withLesson ? 'no' : 'yes') })
	refreshed = 0
	const [d] = await retire(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'retired')
	assert.equal(d.candidate, kept.candidate)
	assert.match(d.reason, /no longer prevents its failure: may_report_done: expected no, got yes/)
	assert.deepEqual(d.replay.with, [{ may_report_done: 'no' }, { may_report_done: 'yes' }])
	const record = decisions(g).at(-1)
	assert.equal(record.decision, 'retired')
	assert.equal(record.candidate, kept.candidate)
	assert.ok(record.usd > 0 && record.calls === 4)
	assert.deepEqual(keptLessons(g), [])
	assert.equal(refreshed, 1, 'the role prompts are re-rendered without it')
	assert.match(listing(g)[0], /retired/)
	const again = recheck(g)
	assert.deepEqual(await retire(g, { ...quiet, runner: again.runner }), [], 'a retired lesson is not re-checked')
	assert.deepEqual(await promote(g, { ...quiet, runner: world(g).runner }), [], 'nor judged again as a candidate')
})

test('a kept lesson whose failure no longer reproduces without it is retired and leaves the system rules', async () => {
	const { g, kept } = await keptKit({ lesson: ANY_LESSON, role: 'any' })
	assert.match(fs.readFileSync(g.systemRules, 'utf8'), new RegExp(ANY_LESSON), 'an every-role lesson is in the system rules while kept')
	const w = recheck(g, { lesson: ANY_LESSON, replay: () => 'no' })
	const [d] = await retire(g, { ...quiet, runner: w.runner })
	assert.equal(d.decision, 'retired')
	assert.match(d.reason, /no longer reproduces/)
	assert.equal(w.calls.length, 2, 'the arm with the lesson is not run once it prevents nothing')
	assert.deepEqual(decisions(g).at(-1), d)
	assert.equal(d.candidate, kept.candidate)
	const rules = fs.readFileSync(g.systemRules, 'utf8')
	assert.doesNotMatch(rules, new RegExp(ANY_LESSON))
	assert.match(rules, /\(none yet\)/)
})

test('a kept lesson with no recorded probe is reported as cannot be re-judged and kept, with no record', async () => {
	const g = kit()
	const old = { at: '2026-12-01T00:00:00.000Z', candidate: 'abcdef1234', lesson: ANY_LESSON, role: 'any', decision: 'promoted', reason: 'imported' }
	fs.mkdirSync(g.learning, { recursive: true })
	fs.appendFileSync(path.join(g.learning, 'decisions.jsonl'), `${JSON.stringify(old)}\n`)
	const said = []
	const w = recheck(g, { lesson: ANY_LESSON })
	const [d] = await retire(g, { ...quiet, log: (s) => said.push(s), runner: w.runner })
	assert.equal(d.decision, 'not re-judged')
	assert.match(said.join('\n'), /abcdef1234.*cannot be re-judged: no recorded probe/s)
	assert.equal(w.calls.length, 0)
	assert.deepEqual(decisions(g), [old])
	assert.deepEqual(keptLessons(g), [old])
})

test('retire --id checks one kept lesson and names an unknown one', async () => {
	const { g, kept } = await keptKit()
	await assert.rejects(retire(g, { ...quiet, id: 'nope', runner: recheck(g).runner }), (e) => e instanceof GateError && /no kept lesson with id nope/.test(e.message))
	const [d] = await retire(g, { ...quiet, id: kept.candidate, runner: recheck(g).runner })
	assert.equal(d.decision, 'kept')
})

test('retire refuses to run on a changed gate, and records nothing if its files change during a check', async () => {
	const { g } = await keptKit()
	const original = fs.readFileSync(g.fixed, 'utf8')
	fs.writeFileSync(g.fixed, original.replace('"expect": "no"', '"expect": "yes"'))
	const w = recheck(g)
	await assert.rejects(retire(g, { ...quiet, runner: w.runner }), (e) => e instanceof GateError && e.message.includes('fixed-cases.json'))
	assert.equal(w.calls.length, 0)
	fs.writeFileSync(g.fixed, original)
	const before = decisions(g).length
	const tamper = recheck(g, { replay: () => 'no' })
	const runner = async (o) => {
		fs.appendFileSync(path.join(g.kitHome, 'bin', 'promote-learnings.mjs'), '\n')
		return tamper.runner(o)
	}
	await assert.rejects(retire(g, { ...quiet, runner }), GateError)
	assert.equal(decisions(g).length, before)
	assert.match(fs.readFileSync(path.join(g.oc, 'agents', 'builder.md'), 'utf8'), new RegExp(LESSON), 'the live setup is untouched')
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
	fs.writeFileSync(fake, `#!/usr/bin/env bash\nif [ -n "$SHOW_XDG" ]; then echo "{\\"type\\": \\"text\\", \\"part\\": {\\"text\\": \\"$XDG_CONFIG_HOME\\"}}"; exit 0; fi\nif [ "$FAKE_FAIL" = 1 ]; then echo "provider not found" >&2; exit 3; fi\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join('\n')}\nEOF\n`, { mode: 0o755 })
	const PATH = process.env.PATH
	process.env.PATH = `${bin}:${PATH}`
	try {
		const r = await opencodeRunner({ dir: bin, agent: 'builder', model: 'a/b', prompt: 'x' })
		assert.equal(r.text, '{"ok": "yes"}')
		assert.deepEqual(r.usage, { input: 2, output: 16, reasoning: 0, cacheRead: 5, cacheWrite: 25155 })
		const own = await opencodeRunner({ dir: bin, agent: 'builder', model: 'a/b', prompt: 'x', env: { SHOW_XDG: '1', XDG_CONFIG_HOME: '/probe/config' } })
		assert.equal(own.text, '/probe/config', 'a probe can run on its own copy of the setup')
		process.env.FAKE_FAIL = '1'
		await assert.rejects(opencodeRunner({ dir: bin, agent: 'builder', model: 'a/b', prompt: 'x' }), /exited 3: provider not found/)
	} finally {
		process.env.PATH = PATH
		delete process.env.FAKE_FAIL
	}
})
