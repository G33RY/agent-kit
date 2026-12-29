#!/usr/bin/env node
// Candidate lessons: the only thing the system may write about its own learning.
// A candidate never reaches an agent. Step 5's promote-learnings gate replays its
// triggering failure and the fixed test set, and only then may it become a rule.
//
// Store: $AGENT_KIT_LEARNING_DIR/candidates.jsonl (default <OpenCode's config dir>/learning), append-only.
import fs from 'node:fs'
import path from 'node:path'
import { opencodeConfigDir } from './opencode-config.mjs'

export const MAX_LESSON_CHARS = 240 // one imperative sentence, at most 240 characters
const ROLES = ['planner', 'builder', 'reviewer', 'usability-reviewer', 'research', 'any']
const KINDS = ['rule', 'check']

export function learningDir(env = process.env) {
	return env.AGENT_KIT_LEARNING_DIR?.trim() || path.join(opencodeConfigDir(env), 'learning')
}

export class UsageError extends Error {}

export function candidate({ lesson, role = 'any', kind = 'rule', trigger, evidence, run, now = new Date() }) {
	const text = String(lesson ?? '').replace(/\s+/g, ' ').trim()
	if (text.length < 12 || !/\p{L}/u.test(text)) throw new UsageError('lesson must be one imperative sentence of words')
	if (text.length > MAX_LESSON_CHARS) throw new UsageError(`lesson is ${text.length} characters; the limit is ${MAX_LESSON_CHARS}`)
	if (!ROLES.includes(role)) throw new UsageError(`role must be one of ${ROLES.join(', ')}`)
	if (!KINDS.includes(kind)) throw new UsageError(`kind must be one of ${KINDS.join(', ')}`)
	if (!trigger?.trim()) throw new UsageError('--trigger is required: the failure this lesson would have prevented')
	if (!evidence?.trim()) throw new UsageError('--evidence is required: where the failure shows (check output, review finding, file:line)')
	return { at: now.toISOString(), status: 'candidate', lesson: text, role, kind, trigger: trigger.trim().slice(0, 1000), evidence: evidence.trim().slice(0, 2000), run: run ?? null }
}

export function add(dir, input) {
	const c = candidate(input)
	fs.mkdirSync(dir, { recursive: true })
	// One write with O_APPEND: concurrent writers never interleave a line.
	fs.appendFileSync(path.join(dir, 'candidates.jsonl'), `${JSON.stringify(c)}\n`)
	return c
}

export function list(dir) {
	const f = path.join(dir, 'candidates.jsonl')
	if (!fs.existsSync(f)) return []
	return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

const HELP = `usage: lessons add --lesson "<one imperative sentence>" --trigger "<the failure>" --evidence "<where it shows>" [--role planner|builder|reviewer|usability-reviewer|research|any] [--kind rule|check] [--run <id>]
       lessons list
A candidate is never applied; it is kept only if it passes the promote-learnings gate. "No lesson" is a fine answer.`

function parse(argv) {
	const [cmd, ...rest] = argv
	const o = {}
	for (let i = 0; i < rest.length; i++) {
		if (!rest[i].startsWith('--') || i + 1 >= rest.length) throw new UsageError(`bad argument ${rest[i]}`)
		o[rest[i].slice(2)] = rest[++i]
	}
	return { cmd, o }
}

export function main(argv, env = process.env, out = console.log) {
	const { cmd, o } = parse(argv)
	const dir = learningDir(env)
	if (cmd === 'add') {
		const c = add(dir, { ...o, run: o.run ?? env.OPENCODE_SESSION_ID })
		out(`candidate saved (not applied): [${c.role}/${c.kind}] ${c.lesson}`)
		return 0
	}
	if (cmd === 'list') {
		for (const c of list(dir)) out(`${c.at.slice(0, 10)} ${c.status} [${c.role}/${c.kind}] ${c.lesson}`)
		return 0
	}
	out(HELP)
	return cmd && cmd !== 'help' ? 2 : 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	try {
		process.exitCode = main(process.argv.slice(2))
	} catch (err) {
		console.log(`error: ${err.message}`)
		process.exitCode = err instanceof UsageError ? 2 : 1
	}
}
