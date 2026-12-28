#!/usr/bin/env node
// Owner rules store: the only writer of the live owner-rules file that OpenCode loads
// through its `instructions` list. The model judges (wording, duplicates, conflicts);
// this script does every write, so IDs, dates, sources, history and the size budget
// are exact and the same every time.
//
// Store:   $AGENT_KIT_RULES_DIR/owner-rules.json   (all entries, retired ones too)
// Live:    $AGENT_KIT_RULES_DIR/owner-rules.md     (active rules for every agent: role "all")
// Backups: $AGENT_KIT_RULES_DIR/backups/           (the store before each write, newest 30)
// Default dir: ~/.config/opencode/rules
//
// A rule for one role (planner, builder, ...) is not in the live file: the installer writes
// it into that role's agent prompt (roleBlock, checklist), so after such a change this tool
// runs the installer's refresh.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { execFileSync, spawnSync } from 'node:child_process'
import { learningDir, MAX_LESSON_CHARS } from './lessons.mjs'
import { decisions, renderSystemRules } from './promote-learnings.mjs'

export const SAME_RULE = 0.8 // word-Jaccard at or above this is a duplicate
export const SIMILAR_RULE = 0.4 // shown beside a new rule as related
export const MAX_SIMILAR = 5
export const MAX_RULE_CHARS = 400 // owner text may run past the 240 allowed for model-written lessons, but not without limit
export const DEFAULT_BUDGET = 4000 // characters of active role-"all" rule lines in the live file (~1,000 tokens)
export const ROLES = ['all', 'planner', 'builder', 'reviewer', 'usability-reviewer', 'research']
export const ROLE_BUDGET = 1500 // characters of active rule lines per role, in that role's agent prompts
export const MAX_BACKUPS = 30
const CHECKLIST_ROLES = ['reviewer', 'usability-reviewer']
const STATUSES = ['active', 'superseded', 'retired']
const LOCK_STALE_MS = 30_000
const REFRESH_TIMEOUT_MS = 120_000
const SOURCE_KINDS = ['learn', 'chat', 'owner-edit', 'migrated', 'import']
const DATE = /^\d{4}-\d\d-\d\d$/
const BACKUP_NAME = /^owner-rules-(\d{8}-\d{6})(?:-(\d+))?\.json$/

const HEADER = `# Owner rules

The owner's standing rules. They apply at once and win over the theory core where the two conflict. A rule marked with a project applies only in that repository (its origin remote). Change this list only through the owner rules tool (\`/learn\`); never edit this file by hand.
`

export function rulesDir(env = process.env) {
	return env.AGENT_KIT_RULES_DIR?.trim() || path.join(os.homedir(), '.config', 'opencode', 'rules')
}

export function manifestPath(env = process.env) {
	return env.AGENT_KIT_MANIFEST?.trim() || path.join(os.homedir(), '.config', 'opencode', 'agent-kit', 'manifest.json')
}

const files = (dir) => ({
	store: path.join(dir, 'owner-rules.json'),
	live: path.join(dir, 'owner-rules.md'),
	lock: path.join(dir, 'owner-rules.lock'),
	backups: path.join(dir, 'backups'),
	systemRules: path.join(dir, 'system-rules.md'),
})

export function emptyStore(budget = DEFAULT_BUDGET) {
	return { version: 1, budget, nextId: 1, entries: [] }
}

export function words(text) {
	return new Set(
		text
			.toLowerCase()
			.replace(/[^\p{L}\p{N}\s]/gu, ' ')
			.split(/\s+/)
			.filter(Boolean),
	)
}

export function similarity(a, b) {
	const x = words(a)
	const y = words(b)
	if (x.size === 0 && y.size === 0) return 1
	let shared = 0
	for (const w of x) if (y.has(w)) shared++
	return shared / (x.size + y.size - shared)
}

export function normalizeText(text) {
	const t = String(text ?? '').replace(/\s+/g, ' ').trim()
	if (t.length < 12) throw new UsageError('rule text must be at least 12 characters')
	if (!/\p{L}/u.test(t)) throw new UsageError('rule text must contain words')
	if (t.length > MAX_RULE_CHARS) throw new UsageError(`rule text is ${t.length} characters; the limit is ${MAX_RULE_CHARS}. Split it or shorten it, and show the owner the result.`)
	return t
}

export function normalizeScope(scope, cwd = process.cwd()) {
	const s = String(scope ?? '').trim()
	if (s === 'global') return 'global'
	if (s === 'project') return `project:${projectId(cwd)}`
	if (/^project:[\w.\-/]+$/.test(s)) return s
	throw new UsageError('scope must be "global", "project" (this repository) or "project:<owner/repo>"')
}

export function normalizeRole(role) {
	const r = String(role ?? '').trim() || 'all'
	if (!ROLES.includes(r)) throw new UsageError(`role must be one of ${ROLES.join(', ')}`)
	return r
}

// Rules saved before roles existed are for every agent.
export const roleOf = (e) => e.role ?? 'all'

// A worktree's directory name is random, so a project is named by its origin remote,
// falling back to the main checkout's directory name.
export function projectId(cwd) {
	const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
	try {
		const url = git('remote', 'get-url', 'origin')
		const m = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)
		if (m) return m[1]
	} catch {
		// No origin remote: fall through to the checkout's name.
	}
	try {
		const common = path.resolve(cwd, git('rev-parse', '--git-common-dir'))
		return path.basename(path.dirname(common))
	} catch {
		throw new UsageError('scope "project" needs a git repository; pass project:<owner/repo> or global')
	}
}

export function active(store) {
	return store.entries.filter((e) => e.status === 'active')
}

const byNumber = (a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))

export function similarTo(store, text, exceptIds = []) {
	return active(store)
		.filter((e) => !exceptIds.includes(e.id))
		.map((e) => ({ id: e.id, text: e.text, scope: e.scope, score: Number(similarity(text, e.text).toFixed(2)) }))
		.filter((s) => s.score >= SIMILAR_RULE)
		.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id, 'en', { numeric: true }))
		.slice(0, MAX_SIMILAR)
}

export function line(e) {
	const where = e.scope === 'global' ? 'global' : e.scope.replace(/^project:/, 'project ')
	const role = roleOf(e) === 'all' ? '' : `, ${roleOf(e)}`
	const src = e.sources.at(-1)
	return `- ${e.id} (${where}${role}; ${src.date}, ${src.kind}): ${e.text}`
}

// Stable order (by id) so the live file only grows at the end and the cached prefix
// before it stays the same. Only role "all" rules: the others live in their role's prompt.
export function render(store) {
	const lines = active(store)
		.filter((e) => roleOf(e) === 'all')
		.sort(byNumber)
		.map(line)
	return `${HEADER}\n${lines.length ? lines.join('\n') : '(none yet)'}\n`
}

export function usedChars(store) {
	return active(store)
		.filter((e) => roleOf(e) === 'all')
		.reduce((n, e) => n + line(e).length + 1, 0)
}

const roleLine = (e) => `- ${e.id}: ${e.text}`

// Counts every scope, like the global budget: the live file holds every project's rules too.
export function roleUsedChars(store, role) {
	return active(store)
		.filter((e) => roleOf(e) === role)
		.reduce((n, e) => n + roleLine(e).length + 1, 0)
}

// ---- role blocks, for the installer to put into agent prompts ----
//
// `rules` are store entries (only active ones are used). `project` is the repository the prompt
// is for, named as its origin remote "owner/repo" (as projectId gives it); a project rule is
// included only for its own project, so without `project` only global rules are included.

function rulesFor(rules, role, project) {
	return rules.filter((e) => e.status === 'active' && roleOf(e) === role && (e.scope === 'global' || (project && e.scope === `project:${project}`))).sort(byNumber)
}

export function roleBlock(activeRules, role, { project } = {}) {
	const list = rulesFor(activeRules, normalizeRole(role), project)
	return list.length ? `## The owner's rules for this role\n\n${list.map(roleLine).join('\n')}\n` : ''
}

// Only the reviewing roles answer a checklist; for any other role it is empty.
export function checklist(activeRules, role, { project } = {}) {
	const r = normalizeRole(role)
	if (!CHECKLIST_ROLES.includes(r)) return []
	return rulesFor(activeRules, r, project).map((e) => ({ id: e.id, text: e.text }))
}

export function checklistBlock(items) {
	if (!items.length) return ''
	return `## Checklist\n\nAnswer every line in \`checklist\`, by its id, with pass, fail or n/a and your evidence; a review that skips a line is rejected.\n\n${items.map(roleLine).join('\n')}\n`
}

function today(now) {
	return now.toISOString().slice(0, 10)
}

function source({ kind, ref, quote, now }) {
	if (!SOURCE_KINDS.includes(kind)) throw new UsageError(`source must be one of ${SOURCE_KINDS.join(', ')}`)
	const s = { kind, date: today(now) }
	if (ref) s.ref = String(ref)
	if (quote) s.quote = String(quote).slice(0, 2000)
	return s
}

function find(store, id) {
	const e = store.entries.find((x) => x.id === id)
	if (!e) throw new UsageError(`no rule ${id}`)
	return e
}

function findActive(store, id) {
	const e = find(store, id)
	if (e.status !== 'active') throw new UsageError(`${id} is ${e.status}, not active`)
	return e
}

// Pure operations: (store, input) -> { store, result }. All writes go through these.
export function add(store, { text, scope, role, kind = 'learn', ref, quote, supersedes = [], mergeInto, distinct = false, now = new Date(), cwd }) {
	const t = normalizeText(text)
	const sc = normalizeScope(scope, cwd)
	const r = normalizeRole(role)
	const src = source({ kind, ref, quote, now })
	const at = now.toISOString()
	const next = structuredClone(store)
	if (mergeInto) {
		const target = findActive(next, mergeInto)
		target.sources.push(src)
		target.updated = src.date
		target.updatedAt = at
		return { store: next, result: { action: 'merged', entry: target } }
	}
	const replaced = supersedes.map((id) => findActive(next, id))
	const dupes = similarTo(next, t, supersedes).filter((s) => s.score >= SAME_RULE)
	if (dupes.length && !distinct) {
		throw new DuplicateError(dupes)
	}
	const id = `O${next.nextId++}`
	const entry = { id, text: t, scope: sc, role: r, status: 'active', created: src.date, updated: src.date, updatedAt: at, sources: [src] }
	if (replaced.length) entry.supersedes = replaced.map((e) => e.id)
	for (const old of replaced) {
		old.status = 'superseded'
		old.supersededBy = id
		old.updated = src.date
		old.updatedAt = at
		// The words were learned from the same places.
		entry.sources.unshift(...old.sources.filter((s) => !entry.sources.includes(s)))
	}
	next.entries.push(entry)
	return { store: next, result: { action: replaced.length ? 'superseded' : 'added', entry, replaced: replaced.map((e) => e.id) } }
}

export function retire(store, { id, reason, kind = 'learn', ref, now = new Date() }) {
	if (!reason?.trim()) throw new UsageError('retire needs --reason')
	const next = structuredClone(store)
	const e = findActive(next, id)
	e.status = 'retired'
	e.retired = { ...source({ kind, ref, now }), reason: reason.trim() }
	e.updated = e.retired.date
	e.updatedAt = now.toISOString()
	return { store: next, result: { action: 'retired', entry: e } }
}

// When a rule last changed; rules from before updatedAt existed fall back to their date.
const changedAt = (e) => Date.parse(e.updatedAt ?? e.updated ?? e.created)

// Merge an exported store into this one. A rule is the same rule when id and text both match,
// or, failing that, when the text matches a rule here under another id (one an earlier import
// renumbered), so importing the same file twice changes nothing. For the same rule the later
// change wins (status included): an older import never overwrites a newer local change. Any
// other rule is added with its own dates and sources, under a new id if its id is taken here.
export function importRules(local, incoming, { now = new Date() } = {}) {
	const next = structuredClone(local)
	const num = (id) => Number(id.slice(1))
	const localById = new Map(next.entries.map((e) => [e.id, e]))
	const matchOf = new Map()
	const claimed = new Set()
	const claim = (inc, mine) => {
		matchOf.set(inc.id, mine)
		claimed.add(mine.id)
	}
	for (const inc of incoming.entries) {
		const mine = localById.get(inc.id)
		if (mine?.text === inc.text) claim(inc, mine)
	}
	for (const inc of incoming.entries.filter((x) => !matchOf.has(x.id))) {
		const mine = next.entries.find((e) => !claimed.has(e.id) && e.text === inc.text)
		if (mine) claim(inc, mine)
	}
	const idMap = new Map()
	const renumbered = []
	for (const inc of incoming.entries) {
		if (matchOf.has(inc.id)) idMap.set(inc.id, matchOf.get(inc.id).id)
		else if (!localById.has(inc.id)) idMap.set(inc.id, inc.id)
		else renumbered.push(inc)
	}
	let n = Math.max(next.nextId, ...[...next.entries.map((e) => e.id), ...idMap.values()].map((id) => num(id) + 1))
	for (const inc of renumbered) idMap.set(inc.id, `O${n++}`)
	next.nextId = n
	const remap = (inc) => {
		const e = structuredClone(inc)
		e.id = idMap.get(inc.id)
		if (e.supersedes) e.supersedes = e.supersedes.map((id) => idMap.get(id) ?? id)
		if (e.supersededBy) e.supersededBy = idMap.get(e.supersededBy) ?? e.supersededBy
		return e
	}
	const result = { added: [], updated: [], keptLocal: [], skipped: [], duplicates: [] }
	for (const inc of incoming.entries) {
		const e = remap(inc)
		const mine = matchOf.get(inc.id)
		if (!mine) {
			e.sources.push({ kind: 'import', date: today(now) })
			next.entries.push(e)
			result.added.push({ id: e.id, from: inc.id })
		} else if (changedAt(e) > changedAt(mine)) {
			for (const k of Object.keys(mine)) delete mine[k]
			Object.assign(mine, e)
			result.updated.push(mine.id)
		} else if (changedAt(e) < changedAt(mine)) result.keptLocal.push(mine.id)
		else result.skipped.push(mine.id)
	}
	for (const { id } of result.added) {
		const e = find(next, id)
		if (e.status !== 'active') continue
		const dupes = similarTo(next, e.text, [id]).filter((s) => s.score >= SAME_RULE)
		if (dupes.length) result.duplicates.push({ id, dupes })
	}
	return { store: next, result }
}

export class UsageError extends Error {}
export class DuplicateError extends Error {
	constructor(dupes) {
		super('near-duplicate of an active rule')
		this.dupes = dupes
	}
}

// ---- file I/O ----

function readStore(file) {
	const s = JSON.parse(fs.readFileSync(file, 'utf8'))
	if (s?.version !== 1 || !Array.isArray(s.entries)) throw new Error(`${file} is not an owner-rules store (version 1)`)
	return s
}

export function load(dir) {
	const f = files(dir)
	return fs.existsSync(f.store) ? readStore(f.store) : emptyStore()
}

function writeAtomic(file, content) {
	const tmp = `${file}.${process.pid}.tmp`
	fs.writeFileSync(tmp, content, { mode: 0o644 })
	fs.renameSync(tmp, file)
}

// Newest first. Two backups in the same second get -1, -2 ... after the time.
export function listBackups(dir) {
	const d = files(dir).backups
	if (!fs.existsSync(d)) return []
	const key = (name) => {
		const m = name.match(BACKUP_NAME)
		return [m[1], Number(m[2] ?? 0)]
	}
	return fs
		.readdirSync(d)
		.filter((n) => BACKUP_NAME.test(n))
		.sort((a, b) => {
			const [x, i] = key(a)
			const [y, j] = key(b)
			return y.localeCompare(x) || j - i
		})
}

function backup(dir, now) {
	const f = files(dir)
	if (!fs.existsSync(f.store)) return null
	fs.mkdirSync(f.backups, { recursive: true })
	const digits = now.toISOString().replace(/\D/g, '')
	const stamp = `${digits.slice(0, 8)}-${digits.slice(8, 14)}`
	let name = `owner-rules-${stamp}.json`
	for (let n = 1; fs.existsSync(path.join(f.backups, name)); n++) name = `owner-rules-${stamp}-${n}.json`
	fs.copyFileSync(f.store, path.join(f.backups, name))
	for (const old of listBackups(dir).slice(MAX_BACKUPS)) fs.rmSync(path.join(f.backups, old))
	return path.join(f.backups, name)
}

// Returns the backup of the store it replaced, or null when there was none.
export function save(dir, store, { now = new Date() } = {}) {
	const f = files(dir)
	fs.mkdirSync(dir, { recursive: true })
	const saved = backup(dir, now)
	writeAtomic(f.store, `${JSON.stringify(store, null, '\t')}\n`)
	writeAtomic(f.live, render(store))
	return saved
}

export function withLock(dir, fn) {
	const { lock } = files(dir)
	fs.mkdirSync(dir, { recursive: true })
	const deadline = Date.now() + 10_000
	for (;;) {
		try {
			fs.mkdirSync(lock)
			break
		} catch (err) {
			if (err.code !== 'EEXIST') throw err
			const age = Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs
			if (age > LOCK_STALE_MS) {
				fs.rmSync(lock, { recursive: true, force: true })
				continue
			}
			if (Date.now() > deadline) throw new Error(`owner rules are locked by another writer (${lock})`)
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
		}
	}
	try {
		return fn()
	} finally {
		fs.rmSync(lock, { recursive: true, force: true })
	}
}

const roleRulesKey = (store) =>
	JSON.stringify(
		active(store)
			.filter((e) => roleOf(e) !== 'all')
			.sort(byNumber)
			.map((e) => [e.id, e.text, e.scope, roleOf(e)]),
	)

// One locked read-change-write. Saves (and backs up) only when the store changed.
function commit(dir, change) {
	return withLock(dir, () => {
		const before = load(dir)
		const done = change(before)
		const backupFile = isDeepStrictEqual(before, done.store) ? null : save(dir, done.store)
		return { ...done, backup: backupFile, roleRulesChanged: roleRulesKey(before) !== roleRulesKey(done.store) }
	})
}

// ---- agent prompt refresh ----

function runInstallerScript(kitRepo, args) {
	execFileSync(process.execPath, [path.join(kitRepo, 'install.mjs'), ...args], { cwd: kitRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: REFRESH_TIMEOUT_MS })
}

// Role rules reach their agents only through the installer, which writes them into the prompts.
export function refreshAgentPrompts(env, out, runInstaller = runInstallerScript) {
	const notRefreshed = (why) => out(`NOT REFRESHED: the role rule is saved, but agent prompts were not refreshed: ${why}. To fix it, run install.sh apply from a kit checkout; it records the kit repository and rewrites the agent prompts.`)
	const file = manifestPath(env)
	if (!fs.existsSync(file)) return notRefreshed(`no installer manifest at ${file}`)
	let kitRepo
	try {
		kitRepo = JSON.parse(fs.readFileSync(file, 'utf8')).kitRepo
	} catch (err) {
		return notRefreshed(`${file} is not valid JSON (${err.message})`)
	}
	if (typeof kitRepo !== 'string' || !kitRepo) return notRefreshed(`${file} names no kitRepo`)
	const installer = path.join(kitRepo, 'install.mjs')
	if (!fs.existsSync(installer)) return notRefreshed(`the kit repository has no ${installer}`)
	try {
		runInstaller(kitRepo, ['refresh'])
	} catch (err) {
		const detail = String(err.stderr || err.stdout || err.message).trim().split('\n').slice(-3).join(' | ')
		return notRefreshed(`${installer} refresh failed: ${detail}`)
	}
	out(`agent prompts refreshed (${installer} refresh)`)
}

// ---- export / import ----

// The repository root `target` would be written into, or null when it is outside any.
export function gitWorkTreeOf(target) {
	let d = path.resolve(target)
	while (!fs.existsSync(d)) d = path.dirname(d)
	const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: d, encoding: 'utf8', timeout: 10_000 })
	if (r.error) throw new Error(`cannot check whether ${d} is inside a git repository (${r.error.message}); pass --force to write there anyway`)
	return r.status === 0 ? r.stdout.trim() : null
}

const promotedDecisions = (env) => decisions({ learning: learningDir(env) }).filter((d) => d.decision === 'promoted')

export function exportData(store, systemRules, now = new Date()) {
	return { kind: 'agent-kit-learnings', version: 1, exportedAt: now.toISOString(), ownerRules: store, systemRules }
}

function validateEntry(e, where) {
	const bad = (why) => {
		throw new UsageError(`${where}: rule ${e?.id ?? '?'} ${why}`)
	}
	if (!e || typeof e !== 'object') bad('is not an object')
	if (!/^O\d+$/.test(e.id ?? '')) bad('has no id like O7')
	try {
		normalizeText(e.text)
	} catch (err) {
		bad(err.message)
	}
	if (e.scope !== 'global' && !/^project:[\w.\-/]+$/.test(e.scope ?? '')) bad('has no valid scope')
	if (!STATUSES.includes(e.status)) bad(`status must be one of ${STATUSES.join(', ')}`)
	if (e.role !== undefined && !ROLES.includes(e.role)) bad(`role must be one of ${ROLES.join(', ')}`)
	if (!DATE.test(e.created ?? '')) bad('has no created date')
	if (e.updatedAt !== undefined && !Number.isFinite(Date.parse(e.updatedAt))) bad('has an unreadable updatedAt')
	if (!Array.isArray(e.sources) || !e.sources.length || !e.sources.every((s) => SOURCE_KINDS.includes(s?.kind) && DATE.test(s.date ?? ''))) bad('needs sources, each with a known kind and a date')
	if (e.supersedes !== undefined && !(Array.isArray(e.supersedes) && e.supersedes.every((id) => /^O\d+$/.test(id)))) bad('has unreadable supersedes')
	if (e.supersededBy !== undefined && !/^O\d+$/.test(e.supersededBy)) bad('has an unreadable supersededBy')
}

export function readExport(file) {
	if (!fs.existsSync(file)) throw new UsageError(`no file ${file}`)
	let data
	try {
		data = JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (err) {
		throw new UsageError(`${file} is not JSON: ${err.message}`)
	}
	if (data?.kind !== 'agent-kit-learnings' || data.version !== 1) throw new UsageError(`${file} is not an agent-kit learnings export (version 1); make one with "rules export"`)
	if (data.ownerRules?.version !== 1 || !Array.isArray(data.ownerRules.entries)) throw new UsageError(`${file}: ownerRules is not an owner-rules store (version 1)`)
	const ids = new Set()
	for (const e of data.ownerRules.entries) {
		validateEntry(e, file)
		if (ids.has(e.id)) throw new UsageError(`${file}: rule ${e.id} appears twice`)
		ids.add(e.id)
	}
	const systemRules = data.systemRules ?? []
	if (!Array.isArray(systemRules)) throw new UsageError(`${file}: systemRules must be a list`)
	for (const d of systemRules) {
		const ok = d?.decision === 'promoted' && typeof d.candidate === 'string' && d.candidate && typeof d.lesson === 'string' && d.lesson.trim().length >= 12 && d.lesson.length <= MAX_LESSON_CHARS
		if (!ok) throw new UsageError(`${file}: each system rule must be a promoted gate decision with a candidate id and a lesson of 12 to ${MAX_LESSON_CHARS} characters`)
	}
	return { ownerRules: data.ownerRules, systemRules }
}

// Appends promoted lessons the gate has not decided here, then re-renders system-rules.md the
// way the gate does, so they apply.
function importSystemRules(env, dir, list) {
	const p = { learning: learningDir(env) }
	const known = new Set(decisions(p).map((d) => d.candidate))
	const added = []
	for (const d of list) {
		if (known.has(d.candidate)) continue
		known.add(d.candidate)
		added.push(d)
	}
	if (added.length) {
		fs.mkdirSync(p.learning, { recursive: true })
		fs.appendFileSync(path.join(p.learning, 'decisions.jsonl'), added.map((d) => `${JSON.stringify(d)}\n`).join(''))
		writeAtomic(files(dir).systemRules, renderSystemRules(decisions(p).filter((d) => d.decision === 'promoted')))
	}
	return { added: added.length, skipped: list.length - added.length }
}

// ---- CLI ----

function parse(argv) {
	const [cmd, ...rest] = argv
	const opts = { _: [] }
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i]
		if (!a.startsWith('--')) {
			opts._.push(a)
			continue
		}
		const key = a.slice(2)
		if (['distinct', 'all', 'json', 'force'].includes(key)) opts[key] = true
		else {
			if (i + 1 >= rest.length) throw new UsageError(`--${key} needs a value`)
			opts[key] = rest[++i]
		}
	}
	return { cmd, opts }
}

const rolesInUse = (store) => ROLES.filter((r) => r !== 'all' && active(store).some((e) => roleOf(e) === r))

function budgetLines(store, roles = rolesInUse(store)) {
	const used = usedChars(store)
	const lines = [
		used > store.budget
			? `OVER BUDGET: ${used}/${store.budget} characters. The rule is saved and live. In the same reply, propose to the owner which rules to merge or retire to get back under budget, with one recommended option.`
			: `budget: ${used}/${store.budget} characters`,
	]
	for (const role of roles.filter((r) => r !== 'all')) {
		const n = roleUsedChars(store, role)
		lines.push(
			n > ROLE_BUDGET
				? `OVER BUDGET for the ${role}: ${n}/${ROLE_BUDGET} characters of ${role} rules. The rule is saved and live. In the same reply, propose to the owner which ${role} rules to merge or retire to get back under budget, with one recommended option.`
				: `${role} budget: ${n}/${ROLE_BUDGET} characters`,
		)
	}
	return lines
}

const overBudget = (store) => usedChars(store) > store.budget || rolesInUse(store).some((r) => roleUsedChars(store, r) > ROLE_BUDGET)

function similarBlock(list) {
	return list.length ? `related rules (check for conflicts):\n${list.map((s) => `  ${s.id} [${s.score}] ${s.text}`).join('\n')}` : 'related rules: none'
}

const HELP = `usage: rules <command> [options]
  add      --text "<one imperative rule>" --scope global|project|project:<owner/repo>
           [--role ${ROLES.join('|')}]   (default all)
           [--source learn|chat] [--quote "<owner's exact words>"]
           [--supersedes O3,O7 | --merge-into O3 | --distinct]
  retire   <id> --reason "<why>"
  similar  --text "<rule>"          related active rules, before adding
  list     [--all] [--json]
  check    live file matches the store and is within budget (exit 1 drift, 4 over budget)
  render   rewrite the live file from the store
  export   [--out <file>] [--force]  owner rules and promoted system rules in one JSON file
           (default ./agent-kit-learnings-<date>.json; refused inside a git repository without --force)
  import   <file>                   merge an export: the later change of each rule wins
  backups                           dated copies of the store, newest first
  restore  <file>                   put a backup back (the current store is backed up first)
Role "all" rules are in the live file for every agent; other roles' rules go into that role's
agent prompts (within ${ROLE_BUDGET} characters per role), refreshed by the kit installer.
Exit codes: 0 ok, 2 usage, 3 near-duplicate (re-run with --merge-into, --supersedes or --distinct), 1 error.`

// `runInstaller(kitRepo, args)` runs the kit's install.mjs; tests pass their own.
export function main(argv, env = process.env, out = console.log, { runInstaller = runInstallerScript } = {}) {
	const dir = rulesDir(env)
	const { cmd, opts } = parse(argv)
	const ref = opts.ref ?? env.OPENCODE_SESSION_ID
	const refreshIfRolesChanged = (r) => {
		if (r.roleRulesChanged) refreshAgentPrompts(env, out, runInstaller)
	}
	switch (cmd) {
		case 'add': {
			const r = commit(dir, (store) =>
				add(store, {
					text: opts.text,
					scope: opts.scope,
					role: opts.role,
					kind: opts.source ?? 'learn',
					ref,
					quote: opts.quote,
					supersedes: opts.supersedes ? opts.supersedes.split(',').map((s) => s.trim()) : [],
					mergeInto: opts['merge-into'],
					distinct: !!opts.distinct,
				}),
			)
			out(`${r.result.action}: ${line(r.result.entry)}`)
			if (r.result.replaced?.length) out(`replaces: ${r.result.replaced.join(', ')}`)
			out(similarBlock(similarTo(r.store, r.result.entry.text, [r.result.entry.id])))
			for (const l of budgetLines(r.store, [roleOf(r.result.entry)])) out(l)
			refreshIfRolesChanged(r)
			return 0
		}
		case 'retire': {
			const r = commit(dir, (store) => retire(store, { id: opts._[0], reason: opts.reason, ref }))
			out(`retired: ${r.result.entry.id}: ${r.result.entry.text}`)
			for (const l of budgetLines(r.store, [roleOf(r.result.entry)])) out(l)
			refreshIfRolesChanged(r)
			return 0
		}
		case 'similar': {
			out(similarBlock(similarTo(load(dir), normalizeText(opts.text))))
			return 0
		}
		case 'list': {
			const store = load(dir)
			const list = opts.all ? store.entries : active(store)
			if (opts.json) out(JSON.stringify(list, null, 2))
			else {
				for (const e of list) out(e.status === 'active' ? line(e) : `- ${e.id} [${e.status}${e.supersededBy ? ` by ${e.supersededBy}` : ''}]: ${e.text}`)
				for (const l of budgetLines(store)) out(l)
			}
			return 0
		}
		case 'check': {
			const store = load(dir)
			const live = fs.existsSync(files(dir).live) ? fs.readFileSync(files(dir).live, 'utf8') : null
			if (live !== render(store)) {
				out(`drift: ${files(dir).live} differs from the store; run "rules render" after saving any hand edit through the tool`)
				return 1
			}
			if (overBudget(store)) {
				for (const l of budgetLines(store)) out(l)
				return 4
			}
			out(`ok: ${active(store).length} active rules; ${budgetLines(store).join('; ')}`)
			return 0
		}
		case 'render':
			return withLock(dir, () => {
				save(dir, load(dir))
				out(`rendered ${files(dir).live}`)
				return 0
			})
		case 'export': {
			const now = new Date()
			const file = path.resolve(opts.out ?? `agent-kit-learnings-${today(now)}.json`)
			const repo = gitWorkTreeOf(path.dirname(file))
			if (repo && !opts.force) throw new UsageError(`refusing to write ${file}: it is inside the git repository ${repo}, and learnings never go into a repository. Pass --out with a path outside any repository (for example in the home directory), or --force to write there anyway.`)
			const store = load(dir)
			const systemRules = promotedDecisions(env)
			fs.mkdirSync(path.dirname(file), { recursive: true })
			writeAtomic(file, `${JSON.stringify(exportData(store, systemRules, now), null, '\t')}\n`)
			out(`exported ${file}: ${store.entries.length} owner rules (${active(store).length} active) and ${systemRules.length} system rules`)
			return 0
		}
		case 'import': {
			if (!opts._[0]) throw new UsageError('import needs a file written by "rules export"')
			const file = path.resolve(opts._[0])
			const data = readExport(file)
			const r = commit(dir, (store) => ({ ...importRules(store, data.ownerRules), system: importSystemRules(env, dir, data.systemRules) }))
			const { added, updated, keptLocal, skipped, duplicates } = r.result
			out(`imported ${file}: added ${added.length}, updated ${updated.length}, kept-local ${keptLocal.length}, skipped ${skipped.length}`)
			for (const a of added) out(`  added ${a.id}${a.id === a.from ? '' : ` (${a.from} in the export; that id is taken here)`}: ${find(r.store, a.id).text}`)
			for (const id of updated) out(`  updated ${id}: the export's change is newer`)
			for (const id of keptLocal) out(`  kept-local ${id}: the local change is newer`)
			if (duplicates.length) {
				out('likely duplicates (ask the owner whether to merge or retire one):')
				for (const d of duplicates) for (const x of d.dupes) out(`  ${d.id} ~ ${x.id} [${x.score}] ${x.text}`)
			}
			out(`system rules: added ${r.system.added}, skipped ${r.system.skipped}`)
			if (r.backup) out(`the store before the import is backed up as ${r.backup}`)
			for (const l of budgetLines(r.store)) out(l)
			refreshIfRolesChanged(r)
			return 0
		}
		case 'backups': {
			const list = listBackups(dir)
			if (!list.length) out('no backups yet')
			for (const name of list) out(path.join(files(dir).backups, name))
			return 0
		}
		case 'restore': {
			if (!opts._[0]) throw new UsageError('restore needs a backup file; see "rules backups"')
			const given = opts._[0]
			const file = fs.existsSync(given) ? path.resolve(given) : path.join(files(dir).backups, path.basename(given))
			if (!fs.existsSync(file)) throw new UsageError(`no backup ${given}; see "rules backups"`)
			const restored = readStore(file)
			const r = commit(dir, () => ({ store: restored }))
			out(`restored ${file}: ${active(r.store).length} active rules`)
			out(r.backup ? `the store before it is backed up as ${r.backup}` : 'the store was already the same; nothing changed')
			for (const l of budgetLines(r.store)) out(l)
			refreshIfRolesChanged(r)
			return 0
		}
		default:
			out(HELP)
			return cmd && cmd !== 'help' && cmd !== '--help' ? 2 : 0
	}
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)
if (isMain) {
	let code
	try {
		code = main(process.argv.slice(2))
	} catch (err) {
		if (err instanceof DuplicateError) {
			console.log('near-duplicate: an active rule already says this:')
			for (const d of err.dupes) console.log(`  ${d.id} [${d.score}] ${d.text}`)
			console.log('Re-run with --merge-into <id> (same rule: records this source), --supersedes <id> (the owner changed it), or --distinct (a different rule).')
			code = 3
		} else if (err instanceof UsageError) {
			console.log(`error: ${err.message}`)
			code = 2
		} else {
			console.log(`error: ${err.message}`)
			code = 1
		}
	}
	process.exitCode = code
}
