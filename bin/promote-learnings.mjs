#!/usr/bin/env node
// promote-learnings: the gate between a candidate lesson and the system rules.
// A candidate is kept only if a replay of its triggering failure fails without it and passes
// with it, and the fixed test set then passes with it. Code decides; agents only answer probes.
// Every decision is appended to learning/decisions.jsonl; rules/system-rules.md is rendered from
// the kept ones (promoted, not since retired). A kept lesson is re-checked against the probe it
// was judged with and retired once it no longer prevents its failure. The gate refuses to run if
// its own files or the fixed set differ from what the installer recorded, so nothing an agent
// edits can make a candidate pass.
//   promote-learnings run [--id <candidate id>] [--trials <n>]   judge pending candidates
//   promote-learnings retire [--id <candidate id>] [--trials <n>] re-check kept lessons; drop the ones that no longer work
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

// The tier each role's agent runs on; the case writer needs judgment.
export const ROLE_TIER = { planner: 'strong', plan: 'strong', builder: 'strong', build: 'strong', reviewer: 'standard', 'usability-reviewer': 'standard', 'rules-keeper': 'standard', research: 'strong' }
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

// The lessons that reach agents: promoted and not since retired.
export function keptLessons(p) {
	const all = decisions(p)
	const retired = new Set(all.filter((d) => d.decision === 'retired').map((d) => d.candidate))
	return all.filter((d) => d.decision === 'promoted' && !retired.has(d.candidate))
}

function record(p, decision, { refresh }) {
	fs.mkdirSync(p.learning, { recursive: true })
	fs.appendFileSync(path.join(p.learning, 'decisions.jsonl'), `${JSON.stringify(decision)}\n`)
	if ((decision.decision === 'promoted' || decision.decision === 'retired') && decision.role !== 'any') refresh()
	const promoted = keptLessons(p).filter((d) => d.role === 'any')
	fs.mkdirSync(path.dirname(p.systemRules), { recursive: true })
	const tmp = `${p.systemRules}.${process.pid}.tmp`
	fs.writeFileSync(tmp, renderSystemRules(promoted))
	fs.renameSync(tmp, p.systemRules)
}

// One agent call through OpenCode, in its own directory so a project config there can add a rule.
// `env` adds to this process's environment (a re-check points the config at a copy).
export function opencodeRunner({ dir, agent, model, prompt, env = {}, timeoutMs = CALL_TIMEOUT_MS }) {
	return new Promise((resolve, reject) => {
		const child = spawn('opencode', ['run', '--standalone', '--archived', '--agent', agent, '-m', model, '--format', 'json', prompt], { cwd: dir, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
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

// A kept lesson is live, so "without it" needs a copy of the OpenCode config with it taken out:
// the system rules re-rendered without it, agent prompts without its lines, and the config's
// instructions pointing into the copy. Everything else links back to the live config.
function configWithout(p, root, kept) {
	const home = path.join(root, `${kept.candidate}-config`)
	const oc = path.join(home, 'opencode')
	fs.mkdirSync(oc, { recursive: true })
	const intoCopy = (f) => (f.startsWith(`${p.oc}${path.sep}`) ? path.join(oc, path.relative(p.oc, f)) : f)
	for (const name of fs.readdirSync(p.oc)) {
		const from = path.join(p.oc, name)
		const to = path.join(oc, name)
		if (name === 'opencode.json') {
			let cfg
			try {
				cfg = JSON.parse(fs.readFileSync(from, 'utf8'))
			} catch (err) {
				throw new GateError(`cannot copy ${from} for a re-check: ${err.message}`)
			}
			if (Array.isArray(cfg.instructions)) cfg.instructions = cfg.instructions.map(intoCopy)
			fs.writeFileSync(to, `${JSON.stringify(cfg, null, 2)}\n`)
		} else if ((name === 'rules' || name === 'agents') && fs.statSync(from).isDirectory()) {
			fs.mkdirSync(to)
			for (const f of fs.readdirSync(from)) {
				const src = path.join(from, f)
				if (src === p.systemRules) fs.writeFileSync(path.join(to, f), renderSystemRules(keptLessons(p).filter((d) => d.role === 'any' && d.candidate !== kept.candidate)))
				else if (name === 'agents' && f.endsWith('.md') && fs.statSync(src).isFile()) fs.writeFileSync(path.join(to, f), dropLines(fs.readFileSync(src, 'utf8'), kept.lesson))
				else fs.symlinkSync(src, path.join(to, f))
			}
		} else fs.symlinkSync(from, to)
	}
	return { XDG_CONFIG_HOME: home, ...(process.env.OPENCODE_CONFIG_DIR ? { OPENCODE_CONFIG_DIR: oc } : {}) }
}

const dropLines = (text, lesson) => text.split('\n').filter((l) => !l.includes(lesson)).join('\n')

// The recorded probe of a kept lesson, or why there is none to re-judge it with.
function recordedProbe(kept) {
	if (!kept.replay?.case) return { why: 'no recorded probe' }
	try {
		return { replay: validateCase(kept.replay.case) }
	} catch (err) {
		return { why: `its recorded probe is not usable: ${err.message}` }
	}
}

// Re-judges a kept lesson the way the gate judged it: the probe without the lesson must still
// fail, and with it must pass in every trial. Otherwise it no longer prevents its failure.
async function rejudge(p, kept, replay, { runner, trials, tier, root }) {
	const m = meter(runner)
	const out = (decision, reason, log) => ({ at: new Date().toISOString(), candidate: kept.candidate, lesson: kept.lesson, role: kept.role, decision, reason, replay: log, usd: m.usd(), calls: m.calls.length })
	const env = configWithout(p, root, kept)
	const call = (opts) => m.call({ ...opts, env })
	const base = makeArm(root, `${kept.candidate}-without`)
	const withLesson = makeArm(root, `${kept.candidate}-with`, renderSystemRules([kept], 'System rules on trial'))
	const without = []
	for (let i = 0; i < trials; i++) without.push(await probe(call, tier, replay, base))
	const log = { case: replay, without: without.map((r) => r.answer) }
	if (without.every((r) => r.pass)) return out('retired', 'no longer reproduces: without the lesson the setup already answers its replay correctly, so it prevents nothing', log)
	const withIt = []
	for (let i = 0; i < trials; i++) {
		const r = await probe(call, tier, replay, withLesson)
		withIt.push(r)
		if (!r.pass) return out('retired', `no longer prevents its failure: ${r.misses.join('; ')}`, { ...log, with: withIt.map((x) => x.answer) })
	}
	const failed = without.filter((r) => !r.pass).length
	return out('kept', `still prevents its failure: the replay failed without it in ${failed} of ${trials} runs and passed with it in ${trials} of ${trials}`, { ...log, with: withIt.map((x) => x.answer) })
}

export async function retire(p, { runner = opencodeRunner, trials = 2, id = null, log = console.log, refresh = () => refreshAgentPrompts(process.env, log) } = {}) {
	checkIntegrity(p)
	const tier = loadTiers(p)
	const kept = keptLessons(p)
	if (id && !kept.some((d) => d.candidate === id)) throw new GateError(`no kept lesson with id ${id}; see promote-learnings list`)
	const due = kept.filter((d) => !id || d.candidate === id)
	if (!due.length) {
		log('no kept lessons')
		return []
	}
	fs.mkdirSync(p.work, { recursive: true })
	const root = fs.mkdtempSync(path.join(p.work, 'retire-'))
	const made = []
	try {
		for (const k of due) {
			const { replay, why } = recordedProbe(k)
			if (!replay) {
				made.push({ candidate: k.candidate, lesson: k.lesson, role: k.role, decision: 'not re-judged', reason: `cannot be re-judged: ${why}; kept` })
				log(`not re-judged ${k.candidate} [${k.role}] ${k.lesson}\n          cannot be re-judged: ${why}; kept`)
				continue
			}
			const d = await rejudge(p, k, replay, { runner, trials, tier, root })
			checkIntegrity(p) // nothing may have touched the gate while its probes ran
			record(p, d, { refresh })
			made.push(d)
			log(`${d.decision.padEnd(9)} ${k.candidate} [${k.role}] ${k.lesson}\n          ${d.reason} ($${d.usd}, ${d.calls} calls)`)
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
       promote-learnings retire [--id <candidate id>] [--trials <n>] re-check kept lessons on their recorded probes; retire the ones that no longer prevent their failure
       promote-learnings fixed                                       run the fixed test set on the current setup
       promote-learnings list                                        candidates and their decisions`

async function main(argv) {
	const [cmd, ...rest] = argv
	const flag = (name) => {
		const i = rest.indexOf(`--${name}`)
		return i === -1 ? null : rest[i + 1]
	}
	const p = gatePaths()
	const trials = () => {
		const n = Number(flag('trials') ?? 2)
		if (!Number.isInteger(n) || n < 1 || n > 5) throw new GateError('--trials must be 1 to 5')
		return n
	}
	if (cmd === 'run') {
		await promote(p, { trials: trials(), id: flag('id') })
		return 0
	}
	if (cmd === 'retire') {
		await retire(p, { trials: trials(), id: flag('id') })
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
