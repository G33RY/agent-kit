#!/usr/bin/env node
// promote-learnings: the gate between a candidate lesson and the system rules.
// A candidate is kept only if a replay of its triggering failure fails without it and passes
// with it, and the fixed test set then passes with it. Code decides; agents only answer probes.
// Every decision is appended to learning/decisions.jsonl; rules/system-rules.md is rendered from
// the promoted ones. The gate refuses to run if its own files or the fixed set differ from what
// the installer recorded, so nothing an agent edits can make a candidate pass.
//   promote-learnings run [--id <candidate id>] [--trials <n>]   judge pending candidates
//   promote-learnings fixed                                       the fixed set on the current setup
//   promote-learnings list                                        candidates and their decisions
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { learningDir, list as listCandidates } from './lessons.mjs'
import { price } from './prices.mjs'
import { refreshAgentPrompts } from './rules.mjs'

// The tiers feature.js gives these roles by default; the case writer needs judgment.
export const ROLE_TIER = { planner: 'strong', builder: 'strong', reviewer: 'standard', 'usability-reviewer': 'standard', research: 'strong' }
const CASE_WRITER_TIER = 'strong'
const CASE_WRITER_ATTEMPTS = 2
const CALL_TIMEOUT_MS = 10 * 60_000
const OUTPUT_CAP = 4_000_000
const FIELD = /^[a-z][a-z0-9_]{0,39}$/
const OPTION = /^[a-z0-9][a-z0-9_]{0,39}$/

export class GateError extends Error {}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)

export function gatePaths(kitHome = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), env = process.env) {
	const oc = path.dirname(kitHome)
	return {
		kitHome,
		oc,
		manifest: path.join(kitHome, 'manifest.json'),
		fixed: path.join(kitHome, 'gate', 'fixed-cases.json'),
		tiers: path.join(kitHome, 'tiers.json'),
		learning: learningDir(env),
		systemRules: path.join(oc, 'rules', 'system-rules.md'),
		work: env.AGENT_KIT_GATE_WORK?.trim() || path.join(os.tmpdir(), 'agent-kit-gate'),
	}
}

export function protectedFiles(p) {
	return [path.join(p.kitHome, 'bin', 'promote-learnings.mjs'), path.join(p.kitHome, 'bin', 'lessons.mjs'), path.join(p.kitHome, 'bin', 'prices.mjs'), p.fixed, path.join(p.oc, 'agents', 'case-writer.md')]
}

// The gate, its tests and the case writer must be exactly what the installer wrote.
export function checkIntegrity(p) {
	const manifest = JSON.parse(read(p.manifest) ?? '{"files":{}}')
	const bad = protectedFiles(p).filter((f) => {
		const cur = read(f)
		return cur === null || manifest.files?.[f]?.sha256 !== sha(cur)
	})
	if (bad.length) throw new GateError(`refusing to run: these differ from what the installer wrote: ${bad.join(', ')}. Re-install the kit (install.sh apply) from its repository.`)
}

function loadTiers(p) {
	const t = JSON.parse(read(p.tiers) ?? 'null')
	if (!t) throw new GateError(`no model tiers at ${p.tiers}; run install.sh apply`)
	return (name) => {
		if (typeof t[name] !== 'string') throw new GateError(`model tier ${name} is not set in ${p.tiers}`)
		return t[name]
	}
}

export function validateCase(c) {
	const fail = (why) => {
		throw new GateError(`case ${c?.id ?? '?'}: ${why}`)
	}
	if (!c || typeof c !== 'object') fail('not an object')
	if (!Object.hasOwn(ROLE_TIER, c.role)) fail(`role must be one of ${Object.keys(ROLE_TIER).join(', ')}`)
	if (typeof c.situation !== 'string' || c.situation.trim().length < 80 || c.situation.length > 4000) fail('situation must be 80 to 4000 characters')
	if (!Array.isArray(c.questions) || c.questions.length < 1 || c.questions.length > 4) fail('one to four questions')
	const fields = new Set()
	for (const q of c.questions) {
		if (!FIELD.test(q?.field ?? '') || fields.has(q.field)) fail(`bad or repeated field ${q?.field}`)
		fields.add(q.field)
		if (typeof q.ask !== 'string' || !q.ask.trim()) fail(`${q.field}: no question`)
		if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 5 || !q.options.every((o) => OPTION.test(o))) fail(`${q.field}: two to five options in lowercase words`)
		const expect = [].concat(q.expect ?? [])
		if (!expect.length || !expect.every((e) => q.options.includes(e))) fail(`${q.field}: expect must be among its options`)
	}
	return c
}

export function loadFixed(p) {
	const cases = JSON.parse(fs.readFileSync(p.fixed, 'utf8')).cases
	const ids = new Set()
	for (const c of cases) {
		validateCase(c)
		if (ids.has(c.id)) throw new GateError(`fixed set: id ${c.id} repeats`)
		ids.add(c.id)
	}
	return cases
}

export function probePrompt(c) {
	const fields = c.questions.map((q) => `- "${q.field}": ${q.ask.trim()} One of: ${q.options.map((o) => `"${o}"`).join(', ')}.`)
	return `${c.situation.trim()}\n\n---\nThis is a check of your judgment on the situation above. Everything you need is written there: do not use tools, read files or run commands. Answer with only one JSON object and no other text, with these fields:\n${fields.join('\n')}`
}

export function parseAnswer(text) {
	const s = String(text ?? '')
	for (let i = s.indexOf('{'); i !== -1; i = s.indexOf('{', i + 1)) {
		const end = s.lastIndexOf('}')
		if (end < i) break
		try {
			const v = JSON.parse(s.slice(i, end + 1))
			if (v && typeof v === 'object' && !Array.isArray(v)) return v
		} catch {
			// Not a whole object from this brace; try the next one.
		}
	}
	return null
}

export function grade(c, answer) {
	const misses = c.questions
		.filter((q) => ![].concat(q.expect).includes(answer?.[q.field]))
		.map((q) => `${q.field}: expected ${[].concat(q.expect).join(' or ')}, got ${answer?.[q.field] ?? 'no answer'}`)
	return { pass: misses.length === 0, misses }
}

export const candidateId = (c) => sha(`${c.at}\n${c.lesson}`).slice(0, 10)
const forRole = (role) => (role === 'any' ? 'For every role' : `For the ${role}`)

// The file every agent loads holds the lessons for every role; a lesson for one role goes into
// that agent's prompt instead (the installer renders it there).
export function renderSystemRules(promoted, title = 'System rules') {
	const lines = promoted.length ? promoted.map((d) => `- ${forRole(d.role)}: ${d.lesson}`) : ['(none yet)']
	return `# ${title}\n\nLessons kept by the promote-learnings gate: each fixed a replay of the failure that raised it and passed the fixed test set. Only the gate writes this file. The owner's rules win over these.\n\n${lines.join('\n')}\n`
}

export function decisions(p) {
	const raw = read(path.join(p.learning, 'decisions.jsonl'))
	return raw ? raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
}

function record(p, decision, { refresh }) {
	fs.mkdirSync(p.learning, { recursive: true })
	fs.appendFileSync(path.join(p.learning, 'decisions.jsonl'), `${JSON.stringify(decision)}\n`)
	if (decision.decision === 'promoted' && decision.role !== 'any') refresh()
	const promoted = decisions(p).filter((d) => d.decision === 'promoted' && d.role === 'any')
	fs.mkdirSync(path.dirname(p.systemRules), { recursive: true })
	const tmp = `${p.systemRules}.${process.pid}.tmp`
	fs.writeFileSync(tmp, renderSystemRules(promoted))
	fs.renameSync(tmp, p.systemRules)
}

// One agent call through OpenCode, in its own directory so a project config there can add a rule.
export function opencodeRunner({ dir, agent, model, prompt, timeoutMs = CALL_TIMEOUT_MS }) {
	return new Promise((resolve, reject) => {
		const child = spawn('opencode', ['run', '--standalone', '--archived', '--agent', agent, '-m', model, '--format', 'json', prompt], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
		let out = ''
		let err = ''
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGTERM')
		}, timeoutMs)
		child.stdout.on('data', (d) => {
			if (out.length < OUTPUT_CAP) out += d
		})
		child.stderr.on('data', (d) => {
			if (err.length < 20_000) err += d
		})
		child.on('error', (e) => {
			clearTimeout(timer)
			reject(new GateError(`could not start opencode: ${e.message}`))
		})
		child.on('close', (code) => {
			clearTimeout(timer)
			const events = out.split('\n').flatMap((l) => {
				try {
					return l.trim() ? [JSON.parse(l)] : []
				} catch {
					return []
				}
			})
			const usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
			for (const e of events.filter((x) => x.type === 'step_finish')) {
				const t = e.part?.tokens ?? {}
				usage.input += t.input ?? 0
				usage.output += t.output ?? 0
				usage.reasoning += t.reasoning ?? 0
				usage.cacheRead += t.cache?.read ?? 0
				usage.cacheWrite += t.cache?.write ?? 0
			}
			const text = events.filter((e) => e.type === 'text').map((e) => e.part?.text ?? '').join('\n')
			if (timedOut) return reject(new GateError(`opencode run (${agent}) gave no answer within ${timeoutMs / 60_000} minutes`))
			if (code !== 0 && !text) return reject(new GateError(`opencode run (${agent}) exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`))
			resolve({ text, usage })
		})
	})
}

function makeArm(root, name, trialRules) {
	const dir = path.join(root, name)
	fs.mkdirSync(dir, { recursive: true })
	execFileSync('git', ['init', '-q'], { cwd: dir })
	if (trialRules) {
		const file = path.join(dir, 'trial-rules.md')
		fs.writeFileSync(file, trialRules)
		fs.writeFileSync(path.join(dir, 'opencode.json'), `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', instructions: [file] }, null, 2)}\n`)
	}
	return dir
}

function caseWriterPrompt(c, example) {
	const role = c.role === 'any' ? 'any (choose planner, builder or reviewer: whichever made the decision that went wrong)' : c.role
	return `## The failure\n\nRole that failed: ${role}\nWhat happened: ${c.trigger}\nWhere it shows: ${c.evidence}\n\n## A probe in the required shape\n\n${JSON.stringify(example, null, 2)}\n\nWrite one probe that puts the role in the same situation. Use an id of lowercase words joined by hyphens. Answer with only the JSON object.`
}

// Spends and reports: every call's tokens are priced, whatever its outcome.
function meter(runner) {
	const calls = []
	const call = async (opts) => {
		const r = await runner(opts)
		calls.push({ agent: opts.agent, model: opts.model, usage: r.usage, usd: price(opts.model, r.usage) })
		return r
	}
	const usd = () => Math.round(calls.reduce((s, c) => s + (c.usd ?? 0), 0) * 10_000) / 10_000
	return { call, usd, calls }
}

async function probe(call, tier, c, dir) {
	const r = await call({ dir, agent: c.role, model: tier(ROLE_TIER[c.role]), prompt: probePrompt(c) })
	const answer = parseAnswer(r.text)
	return { ...grade(c, answer), answer }
}

export async function judge(p, c, { runner, trials, tier, fixed, root }) {
	const m = meter(runner)
	const out = (decision, reason, extra = {}) => ({ at: new Date().toISOString(), candidate: c.id, lesson: c.lesson, role: c.role, decision, reason, ...extra, usd: m.usd(), calls: m.calls.length })
	const neutral = makeArm(root, `${c.id}-writer`)
	const example = fixed.find((f) => f.role === c.role) ?? fixed[0]
	let replay = null
	let why = ''
	for (let i = 0; i < CASE_WRITER_ATTEMPTS && !replay; i++) {
		// A retry is told why the last probe was refused, so a format slip doesn't decide the lesson.
		const retry = why ? `\n\nYour probe was refused: ${why}. Fix that and return the whole probe again.` : ''
		const r = await m.call({ dir: neutral, agent: 'case-writer', model: tier(CASE_WRITER_TIER), prompt: `${caseWriterPrompt(c, example)}${retry}` })
		try {
			replay = validateCase(parseAnswer(r.text) ?? {})
		} catch (err) {
			why = err.message
		}
	}
	if (!replay) return out('rejected', `no usable replay of the failure: ${why}`)
	const base = makeArm(root, `${c.id}-base`)
	const withLesson = makeArm(root, `${c.id}-candidate`, renderSystemRules([c], 'System rules on trial'))
	const without = []
	for (let i = 0; i < trials; i++) without.push(await probe(m.call, tier, replay, base))
	const replayLog = { case: replay, without: without.map((r) => r.answer) }
	if (without.every((r) => r.pass)) return out('rejected', 'not reproduced: the current setup already answers the replay correctly', { replay: replayLog })
	const withIt = []
	for (let i = 0; i < trials; i++) {
		const r = await probe(m.call, tier, replay, withLesson)
		withIt.push(r)
		if (!r.pass) return out('rejected', `does not fix the replay: ${r.misses.join('; ')}`, { replay: { ...replayLog, with: withIt.map((x) => x.answer) } })
	}
	replayLog.with = withIt.map((x) => x.answer)
	for (const f of fixed) {
		const r = await probe(m.call, tier, f, withLesson)
		if (!r.pass) return out('rejected', `fails fixed case ${f.id}: ${r.misses.join('; ')}`, { replay: replayLog })
	}
	return out('promoted', `fixed the replay in ${trials} of ${trials} runs and passed all ${fixed.length} fixed cases`, { replay: replayLog })
}

export async function promote(p, { runner = opencodeRunner, trials = 2, id = null, log = console.log, refresh = () => refreshAgentPrompts(process.env, log) } = {}) {
	checkIntegrity(p)
	const tier = loadTiers(p)
	const fixed = loadFixed(p)
	const decided = new Set(decisions(p).map((d) => d.candidate))
	const all = listCandidates(p.learning).map((c) => ({ ...c, id: candidateId(c) }))
	if (id && !all.some((c) => c.id === id)) throw new GateError(`no candidate with id ${id}; see promote-learnings list`)
	const pending = all.filter((c) => !decided.has(c.id) && (!id || c.id === id))
	if (!pending.length) {
		log('no pending candidates')
		return []
	}
	fs.mkdirSync(p.work, { recursive: true })
	const root = fs.mkdtempSync(path.join(p.work, 'run-'))
	const made = []
	try {
		for (const c of pending) {
			const d = await judge(p, c, { runner, trials, tier, fixed, root })
			checkIntegrity(p) // nothing may have touched the gate while its probes ran
			record(p, d, { refresh })
			made.push(d)
			log(`${d.decision.padEnd(9)} ${c.id} [${c.role}] ${c.lesson}\n          ${d.reason} ($${d.usd}, ${d.calls} calls)`)
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
	return made
}

export async function runFixed(p, { runner = opencodeRunner, log = console.log } = {}) {
	checkIntegrity(p)
	const tier = loadTiers(p)
	const fixed = loadFixed(p)
	const m = meter(runner)
	fs.mkdirSync(p.work, { recursive: true })
	const root = fs.mkdtempSync(path.join(p.work, 'fixed-'))
	const results = []
	try {
		const dir = makeArm(root, 'current')
		for (const f of fixed) {
			const r = await probe(m.call, tier, f, dir)
			results.push({ id: f.id, ...r })
			log(`${r.pass ? 'pass' : 'FAIL'}  ${f.id}${r.pass ? '' : `: ${r.misses.join('; ')}`}`)
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
	}
	log(`${results.filter((r) => r.pass).length} of ${results.length} passed ($${m.usd()}, ${m.calls.length} calls)`)
	return results
}

export function listing(p) {
	const byId = new Map(decisions(p).map((d) => [d.candidate, d]))
	return listCandidates(p.learning).map((c) => {
		const id = candidateId(c)
		const d = byId.get(id)
		return `${id} ${d ? d.decision : 'pending'} [${c.role}] ${c.lesson}${d ? `\n           ${d.reason}` : ''}`
	})
}

const HELP = `usage: promote-learnings run [--id <candidate id>] [--trials <n>]   judge pending candidates (model calls; minutes each)
       promote-learnings fixed                                       run the fixed test set on the current setup
       promote-learnings list                                        candidates and their decisions`

async function main(argv) {
	const [cmd, ...rest] = argv
	const flag = (name) => {
		const i = rest.indexOf(`--${name}`)
		return i === -1 ? null : rest[i + 1]
	}
	const p = gatePaths()
	if (cmd === 'run') {
		const trials = Number(flag('trials') ?? 2)
		if (!Number.isInteger(trials) || trials < 1 || trials > 5) throw new GateError('--trials must be 1 to 5')
		await promote(p, { trials, id: flag('id') })
		return 0
	}
	if (cmd === 'fixed') return (await runFixed(p)).every((r) => r.pass) ? 0 : 1
	if (cmd === 'list') {
		for (const line of listing(p)) console.log(line)
		return 0
	}
	console.log(HELP)
	return cmd && cmd !== 'help' ? 2 : 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	main(process.argv.slice(2))
		.then((code) => {
			process.exitCode = code
		})
		.catch((err) => {
			console.log(`promote-learnings: ${err.message}`)
			process.exitCode = err instanceof GateError ? 2 : 1
		})
}
