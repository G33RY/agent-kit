#!/usr/bin/env node
// project-checks: the app's own package.json scripts are its checks, run in a clean checkout.
//   project-checks analyse [--force]                         first-use analysis: which scripts cover lint,
//                                                            typecheck, build, test, start; missing ones,
//                                                            stubs, hard-coded ports. Cached per package.json
//                                                            + lockfile.
//   project-checks gate [--base <ref>]                       install + every found check at exactly HEAD,
//                                                            failures already on the base, protected checks
//   project-checks fails-before --test <path> --commit <sha> the test must fail on <sha>^ (test from <sha>)
//   project-checks start [--port <n>] | stop                 run the app for a reviewer, then end it
// Every subcommand takes --dir <repo> (default: cwd) and --json (exactly one JSON object on stdout).
// Exit 0 ok, 1 checks failed or refused, 2 usage or cannot run.
// Nothing is written into the app's repository: checkouts (git worktrees), caches and logs live in
// <state>/projects/<key>/, <state> = $AGENT_KIT_STATE_DIR or <kitHome>/state. A check that is
// missing or did not run is never reported as passed.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

export const NO_SCRIPTS = 'no project scripts found; nothing can be checked'
// Run order: build before test, because test suites often use the built output.
export const CHECK_NAMES = ['lint', 'typecheck', 'build', 'test']
export const CHECK_SCRIPTS = {
	lint: ['lint'],
	typecheck: ['typecheck', 'type-check', 'check-types', 'check:types', 'types', 'tsc'],
	build: ['build'],
	test: ['test', 'test:unit', 'unit'],
}
export const START_SCRIPTS = ['start', 'preview', 'serve', 'dev']
const LOCKFILES = [
	{ file: 'package-lock.json', pm: 'npm' },
	{ file: 'npm-shrinkwrap.json', pm: 'npm' },
	{ file: 'pnpm-lock.yaml', pm: 'pnpm' },
	{ file: 'yarn.lock', pm: 'yarn' },
	{ file: 'bun.lock', pm: 'bun' },
	{ file: 'bun.lockb', pm: 'bun' },
]
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun']
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies']

export const GIT_TIMEOUT_MS = 120_000
export const INSTALL_TIMEOUT_MS = 15 * 60_000
export const CHECK_TIMEOUT_MS = 15 * 60_000
export const START_WAIT_MS = 120_000
const PROBE_TIMEOUT_MS = 3_000
const PROBE_INTERVAL_MS = 300
const STOP_GRACE_MS = 5_000
const EXIT_DRAIN_MS = 2_000
const MAX_OUTPUT_CHARS = 256 * 1024
const MAX_CAUSE_LINES = 12
const MAX_CAUSE_LINE_CHARS = 300
const MAX_TREE_FILES = 50_000
const MAX_SCANNED_FILES = 2_000
const MAX_SCANNED_BYTES = 1024 * 1024
const MAX_HAZARDS = 50

export class CannotRun extends Error {
	constructor(reason, message) {
		super(message)
		this.reason = reason
	}
}

// ---- state outside the repository ----

export function stateDir(env = process.env) {
	if (env.AGENT_KIT_STATE_DIR?.trim()) return path.resolve(env.AGENT_KIT_STATE_DIR.trim())
	const oc = env.OPENCODE_CONFIG_DIR?.trim() || path.join(env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'opencode')
	return path.join(oc, 'agent-kit', 'state')
}

export function projectStateDir(top, env = process.env) {
	const key = crypto.createHash('sha256').update(fs.realpathSync(top)).digest('hex').slice(0, 16)
	return path.join(stateDir(env), 'projects', key)
}

function readJson(file) {
	if (!fs.existsSync(file)) return null
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (err) {
		process.stderr.write(`project-checks: ignoring unreadable ${file}: ${err.message}\n`)
		return null
	}
}

function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const tmp = `${file}.${process.pid}.tmp`
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
	fs.renameSync(tmp, file)
}

// ---- git ----

function git(cwd, args, { buffer = false, allowFail = false } = {}) {
	// Hooks off: a checkout made for checking must not run the project's post-checkout hooks.
	const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
		cwd,
		encoding: buffer ? 'buffer' : 'utf8',
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 256 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
	})
	if (r.error) throw new Error(`git ${args[0]} could not run: ${r.error.message}`)
	if (r.status !== 0) {
		if (allowFail) return null
		throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr).trim().split('\n')[0]}`)
	}
	return buffer ? r.stdout : r.stdout.trim()
}

function repoTop(dir) {
	if (!fs.existsSync(dir)) throw new CannotRun('not-a-git-repo', `${dir} does not exist`)
	const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true })
	if (!top) throw new CannotRun('not-a-git-repo', `${dir} is not inside a git repository`)
	return fs.realpathSync(top)
}

function commitSha(top, ref) {
	return git(top, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true }) || null
}

function headSha(top) {
	const sha = commitSha(top, 'HEAD')
	if (!sha) throw new CannotRun('no-commits', 'the repository has no commits yet; nothing can be checked')
	return sha
}

function treeNames(top, sha, recursive) {
	const out = git(top, ['ls-tree', ...(recursive ? ['-r'] : []), '--name-only', '-z', sha])
	return out.split('\0').filter(Boolean).slice(0, MAX_TREE_FILES)
}

function addCheckout(top, sha, pstate) {
	const root = path.join(pstate, 'checkouts')
	fs.mkdirSync(root, { recursive: true })
	const dir = path.join(root, `${sha.slice(0, 12)}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`)
	git(top, ['worktree', 'add', '--detach', '--quiet', dir, sha])
	return dir
}

function removeCheckout(top, dir) {
	if (git(top, ['worktree', 'remove', '--force', dir], { allowFail: true }) !== null) return
	fs.rmSync(dir, { recursive: true, force: true })
	git(top, ['worktree', 'prune'])
}

// ---- reading the project ----

export function isStub(script) {
	if (/no test specified/i.test(script)) return true
	const parts = script.split(/&&|\|\||;/).map((p) => p.trim()).filter(Boolean)
	return parts.length > 0 && parts.every((p) => /^(echo(\s.*)?|exit(\s+\d+)?|true|false|:)$/.test(p))
}

function runArgv(pm, script, extra = []) {
	if (pm === 'npm') return ['npm', 'run', script, ...(extra.length ? ['--', ...extra] : [])]
	return [pm, 'run', script, ...extra]
}

function installArgv(pm, lockfile, lockBuf, names) {
	if (pm === 'npm') return ['npm', 'ci']
	if (pm === 'pnpm') return ['pnpm', 'install', '--frozen-lockfile']
	if (pm === 'bun') return ['bun', 'install', '--frozen-lockfile']
	const berry = names.has('.yarnrc.yml') || lockBuf.includes('__metadata')
	return ['yarn', 'install', berry ? '--immutable' : '--frozen-lockfile']
}

// What package.json and the lockfile at one commit say: package manager, install, scripts.
export function detectProject({ pkgText, lockfile = null, lockBuf = null, names = new Set() }) {
	let pkg
	try {
		pkg = JSON.parse(pkgText)
	} catch (err) {
		throw new CannotRun('bad-package-json', `package.json is not valid JSON: ${err.message}`)
	}
	const scripts = Object.fromEntries(Object.entries(pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}).filter(([, v]) => typeof v === 'string'))
	const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : null
	const pm = lockfile ? LOCKFILES.find((l) => l.file === lockfile).pm : PACKAGE_MANAGERS.includes(declared) ? declared : 'npm'
	const pick = (candidates) => {
		const found = candidates.filter((c) => c in scripts)
		const name = found.find((c) => !isStub(scripts[c])) ?? found[0]
		return name ? { script: name, text: scripts[name], argv: runArgv(pm, name), stub: isStub(scripts[name]) } : null
	}
	const fingerprint = crypto.createHash('sha256').update(`package.json\0${pkgText}\0${lockfile ?? ''}\0`).update(lockBuf ?? Buffer.alloc(0)).digest('hex')
	return {
		pm,
		lockfile,
		install: lockfile ? installArgv(pm, lockfile, lockBuf, names) : null,
		hasDeps: DEPENDENCY_KEYS.some((k) => pkg?.[k] && Object.keys(pkg[k]).length > 0),
		workspaces: Boolean(pkg?.workspaces) || names.has('pnpm-workspace.yaml'),
		scripts,
		checks: Object.fromEntries(CHECK_NAMES.map((n) => [n, pick(CHECK_SCRIPTS[n])])),
		start: pick(START_SCRIPTS),
		fingerprint,
	}
}

function projectAt(top, sha) {
	const names = new Set(treeNames(top, sha, false))
	if (!names.has('package.json')) return null
	const pkgText = git(top, ['show', `${sha}:package.json`], { buffer: true }).toString('utf8')
	const lockfile = LOCKFILES.find((l) => names.has(l.file))?.file ?? null
	const lockBuf = lockfile ? git(top, ['show', `${sha}:${lockfile}`], { buffer: true }) : null
	return detectProject({ pkgText, lockfile, lockBuf, names })
}

const PORT_URL = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b/
const PORT_ENV = /\bPORT=(\d{2,5})\b/
const PORT_FLAG = /--port[= ](\d{2,5})\b/
const TEST_LIKE = [/(^|\/)(test|tests|__tests__|e2e|spec|cypress)\//i, /\.(test|spec|e2e)\.[cm]?[jt]sx?$/, /(^|\/)(playwright|cypress|vitest|jest|wdio)\.config\.[cm]?[jt]s$/]

function portIn(text) {
	for (const re of [PORT_URL, PORT_ENV, PORT_FLAG]) {
		const m = text.match(re)
		if (m) return { port: Number(m[1]), match: m[0] }
	}
	return null
}

// A second copy of the app or its tests (another agent's worktree) clashes on a fixed port.
function findHazards(project, checkout, files) {
	const hazards = []
	for (const [name, text] of Object.entries(project.scripts)) {
		const hit = portIn(text)
		if (hit) hazards.push({ file: 'package.json', line: null, script: name, what: `script "${name}" uses the fixed port ${hit.port} (${hit.match}): a second copy would clash`, text })
	}
	const scanned = files.filter((f) => !f.includes('node_modules/') && TEST_LIKE.some((re) => re.test(f))).slice(0, MAX_SCANNED_FILES)
	for (const file of scanned) {
		const full = path.join(checkout, file)
		const st = fs.lstatSync(full, { throwIfNoEntry: false })
		if (!st?.isFile() || st.size > MAX_SCANNED_BYTES) continue
		const lines = fs.readFileSync(full, 'utf8').split('\n')
		for (let i = 0; i < lines.length && hazards.length < MAX_HAZARDS; i++) {
			const hit = portIn(lines[i])
			if (hit) hazards.push({ file, line: i + 1, what: `hard-coded port ${hit.port} (${hit.match}): a second copy would clash`, text: lines[i].trim().slice(0, MAX_CAUSE_LINE_CHARS) })
		}
		if (hazards.length >= MAX_HAZARDS) break
	}
	return hazards
}

// ---- running commands ----

const checkEnv = (env) => ({ ...env, CI: env.CI ?? 'true' })

function killGroup(pgid, signal) {
	try {
		process.kill(-pgid, signal)
		return true
	} catch (err) {
		if (err.code === 'ESRCH') return false
		throw err
	}
}

// Runs argv in its own process group, so a timeout or the end of the run ends every process it started.
export function runCommand(argv, { cwd, env, timeoutMs }) {
	return new Promise((resolve) => {
		let output = ''
		let timedOut = false
		let done = false
		const finish = (result) => {
			if (done) return
			done = true
			clearTimeout(timer)
			clearTimeout(drain)
			resolve({ ...result, timedOut, output: output.slice(-MAX_OUTPUT_CHARS) })
		}
		let drain = null
		const child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
		const add = (chunk) => {
			output += chunk
			if (output.length > 2 * MAX_OUTPUT_CHARS) output = output.slice(-MAX_OUTPUT_CHARS)
		}
		child.stdout.on('data', add)
		child.stderr.on('data', add)
		const timer = setTimeout(() => {
			timedOut = true
			if (child.pid) killGroup(child.pid, 'SIGKILL')
		}, timeoutMs)
		child.on('error', (err) => finish({ exit: null, signal: null, spawnError: err.message }))
		child.on('exit', (code, signal) => {
			// Background processes the command left behind (a test server) would hold ports and pipes.
			if (child.pid) killGroup(child.pid, 'SIGKILL')
			drain = setTimeout(() => finish({ exit: code, signal }), EXIT_DRAIN_MS)
		})
		child.on('close', (code, signal) => finish({ exit: code, signal }))
	})
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
const CAUSE = /\b(errors?|fail(s|ed|ure|ures|ing)?|not ok|assert(ion)?|exception|cannot|missing|expected|timed out)\b|✖|×|ERR!/i
// The package manager's own lines: its echo of the script ("> test") and its exit trailer.
const PM_TRAILER = /^(> |npm (ERR!|error)|error Command failed|ELIFECYCLE)/

export function causeLines(output) {
	const lines = stripAnsi(output).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim())
	const own = lines.filter((l) => !PM_TRAILER.test(l.trim()))
	const hits = own.filter((l) => CAUSE.test(l))
	const picked = hits.length ? hits.slice(0, MAX_CAUSE_LINES) : (own.length ? own : lines).slice(-MAX_CAUSE_LINES)
	return picked.map((l) => l.slice(0, MAX_CAUSE_LINE_CHARS)).join('\n') || null
}

function outcome(r, timeoutMs) {
	if (r.spawnError) return { status: 'not-run', exit: null, cause: `could not start: ${r.spawnError}` }
	if (r.timedOut) return { status: 'failed', exit: r.exit, cause: [`timed out after ${Math.round(timeoutMs / 1000)} s`, causeLines(r.output)].filter(Boolean).join('\n') }
	if (r.exit === 0) return { status: 'passed', exit: 0, cause: null }
	return { status: 'failed', exit: r.exit, cause: causeLines(r.output) ?? (r.signal ? `ended by ${r.signal}` : `exit ${r.exit}`) }
}

function sameFile(a, b) {
	if (!fs.existsSync(a) || !fs.existsSync(b)) return false
	return fs.readFileSync(a).equals(fs.readFileSync(b))
}

// Dependencies for a checkout: the main checkout's node_modules when it was installed from the
// same lockfile, else an install from the lockfile.
async function provideDependencies(top, checkout, project, env) {
	const command = project.install?.join(' ') ?? null
	if (!project.hasDeps) return { command, action: 'none', failed: false, exit: null, cause: 'no dependencies to install' }
	const depsFile = project.lockfile ?? 'package.json'
	const mainModules = path.join(top, 'node_modules')
	if (!project.workspaces && fs.existsSync(mainModules) && sameFile(path.join(top, depsFile), path.join(checkout, depsFile))) {
		fs.symlinkSync(mainModules, path.join(checkout, 'node_modules'), 'dir')
		return { command, action: 'reused', failed: false, exit: null, cause: `reused the main checkout's node_modules (same ${depsFile})` }
	}
	if (!project.install) return { command, action: 'missing', failed: false, exit: null, cause: 'no lockfile: dependencies cannot be installed exactly; commit the lockfile' }
	const r = await runCommand(project.install, { cwd: checkout, env: checkEnv(env), timeoutMs: INSTALL_TIMEOUT_MS })
	const o = outcome(r, INSTALL_TIMEOUT_MS)
	return { command, action: 'ran', failed: o.status !== 'passed', exit: o.exit, cause: o.cause }
}

// Install, then each check in order. Stubs run only when asked (the analysis shows what they do).
async function runChecks(top, checkout, project, env, { runStubs }) {
	const install = await provideDependencies(top, checkout, project, env)
	const checks = []
	for (const name of CHECK_NAMES) {
		const found = project.checks[name]
		const base = { name, script: found?.script ?? null, command: found ? found.argv.join(' ') : null, found: Boolean(found), stub: Boolean(found?.stub) }
		if (!found) checks.push({ ...base, status: 'missing', exit: null, cause: `no ${name} script in package.json` })
		else if (found.stub && !runStubs) checks.push({ ...base, status: 'missing', exit: null, cause: stubCause(found) })
		else if (install.failed) checks.push({ ...base, status: 'not-run', exit: null, cause: 'install failed, so this check did not run' })
		else {
			const r = await runCommand(found.argv, { cwd: checkout, env: checkEnv(env), timeoutMs: CHECK_TIMEOUT_MS })
			checks.push({ ...base, ...outcome(r, CHECK_TIMEOUT_MS) })
		}
	}
	return { install, checks }
}

const stubCause = (found) => `stub script "${found.text}" only echoes or exits; it checks nothing`
const failingNames = (run) => [...(run.install.failed ? ['install'] : []), ...run.checks.filter((c) => c.status === 'failed').map((c) => c.name)]

function noScripts(project) {
	return !project || !CHECK_NAMES.some((n) => project.checks[n])
}

// ---- analyse ----

function suggestionsFor(project, run, hazards) {
	const out = []
	if (run.install.action === 'missing') out.push('commit the lockfile, so the dependencies install exactly the same everywhere')
	if (run.install.failed) out.push(`the install (${run.install.command}) fails on a clean checkout of HEAD; fix it first`)
	for (const c of run.checks) {
		if (!c.found) out.push(`no ${c.name} script: add "${c.name}" to package.json scripts, so it can be checked`)
		else if (c.stub) out.push(`the ${c.name} script "${project.checks[c.name].text}" only echoes or exits: replace it with the real ${c.name} command`)
		else if (c.status === 'failed') out.push(`${c.name} fails on an untouched checkout of HEAD; see its cause lines`)
	}
	if (!project.start) out.push(`no start script (looked for ${START_SCRIPTS.join(', ')}): the app cannot be started for a reviewer`)
	for (const h of hazards) out.push(`${h.file}${h.line ? `:${h.line}` : ''}: take the port from the environment (PORT) instead, so two copies can run at once`)
	return out
}

function analysisSummary(a) {
	const found = a.checks.filter((c) => c.found && !c.stub)
	const parts = [`${found.length} of ${a.checks.length} checks found (${found.map((c) => `${c.name}: ${c.status}`).join(', ') || 'none'})`]
	const missing = a.checks.filter((c) => !c.found).map((c) => c.name)
	if (missing.length) parts.push(`missing, not checked: ${missing.join(', ')}`)
	if (a.stubs.length) parts.push(`stubs, not real checks: ${a.stubs.map((s) => s.name).join(', ')}`)
	if (a.hazards.length) parts.push(`${a.hazards.length} hard-coded port hazard(s)`)
	if (a.install.failed) parts.push('install failed')
	return parts.join('; ')
}

export async function analyse({ dir = process.cwd(), force = false, env = process.env } = {}) {
	const top = repoTop(dir)
	const head = headSha(top)
	const project = projectAt(top, head)
	if (noScripts(project)) throw new CannotRun('no-scripts', NO_SCRIPTS)
	const pstate = projectStateDir(top, env)
	const file = path.join(pstate, 'analysis.json')
	if (!force) {
		const cached = readJson(file)
		if (cached?.fingerprint === project.fingerprint) return { ...cached, dir: top, cached: true }
	}
	const checkout = addCheckout(top, head, pstate)
	let run
	let hazards
	try {
		run = await runChecks(top, checkout, project, env, { runStubs: true })
		hazards = findHazards(project, checkout, treeNames(top, head, true))
	} finally {
		removeCheckout(top, checkout)
	}
	const stubs = CHECK_NAMES.filter((n) => project.checks[n]?.stub).map((n) => ({ name: n, script: project.checks[n].script, text: project.checks[n].text }))
	const result = {
		ok: !run.install.failed && !run.checks.some((c) => c.status === 'failed' || c.status === 'not-run') && stubs.length === 0,
		dir: top,
		head,
		fingerprint: project.fingerprint,
		package_manager: project.pm,
		lockfile: project.lockfile,
		install: run.install,
		checks: run.checks,
		start: project.start ? { script: project.start.script, command: project.start.argv.join(' ') } : null,
		stubs,
		hazards,
		suggestions: suggestionsFor(project, run, hazards),
	}
	result.summary = analysisSummary(result)
	writeJson(file, result)
	return { ...result, cached: false }
}

// ---- gate ----

function resolveBase(top, head, ref) {
	const upstream = ref ? null : git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFail: true })
	const candidates = ref ? [ref] : [upstream, 'origin/HEAD', 'main', 'master'].filter(Boolean)
	for (const c of candidates) {
		const sha = commitSha(top, c)
		const mergeBase = sha && git(top, ['merge-base', head, sha], { allowFail: true })
		if (mergeBase) return mergeBase
	}
	if (ref) throw new CannotRun('usage', `base ${ref} is not a commit with history shared with HEAD`)
	return null
}

// Which checks already fail on the base commit; the base's own scripts, cached per base sha.
async function baseFailures(top, baseSha, pstate, env) {
	const file = path.join(pstate, 'base', `${baseSha}.json`)
	const cached = readJson(file)
	if (cached?.sha === baseSha) return cached.failing
	const project = projectAt(top, baseSha)
	let failing = []
	let checks = []
	if (!noScripts(project)) {
		const checkout = addCheckout(top, baseSha, pstate)
		try {
			const run = await runChecks(top, checkout, project, env, { runStubs: false })
			failing = failingNames(run)
			checks = run.checks
		} finally {
			removeCheckout(top, checkout)
		}
	}
	writeJson(file, { sha: baseSha, failing, checks })
	return failing
}

async function loadGuard() {
	const mod = await import('./check-guard.mjs')
	if (typeof mod.inspectChange !== 'function') throw new Error('check-guard.mjs exports no inspectChange')
	return mod.inspectChange
}

async function runGuard(top, baseSha, load) {
	const notRun = (error) => ({ ran: false, error, refused: [], ask_owner: [], notes: [] })
	if (!baseSha) return notRun('no base commit found to compare the change against')
	let inspect
	try {
		inspect = await load()
	} catch (err) {
		return notRun(`the protected-checks guard could not load: ${err.message}`)
	}
	try {
		const r = await inspect(top, baseSha)
		if (!['refused', 'ask_owner', 'notes'].every((k) => Array.isArray(r?.[k]))) return notRun('the protected-checks guard returned no refused/ask_owner/notes lists')
		return { ran: true, refused: r.refused, ask_owner: r.ask_owner, notes: r.notes }
	} catch (err) {
		return notRun(`the protected-checks guard failed: ${err.message}`)
	}
}

function gateSummary(g, baseSha) {
	const passed = g.checks.filter((c) => c.status === 'passed').map((c) => c.name)
	const parts = [passed.length ? `passed: ${passed.join(', ')}` : 'nothing passed']
	if (g.new_failures.length) parts.push(`new failures: ${g.new_failures.join(', ')}`)
	if (g.already_failing_on_base.length) parts.push(`already failing on the base commit (outside this task, not passed): ${g.already_failing_on_base.join(', ')}`)
	if (g.not_checked.length) parts.push(`not checked (never counted as passed): ${g.not_checked.join(', ')}`)
	if (!baseSha && g.new_failures.length) parts.push('no base commit before HEAD found, so every failure counts as new')
	if (g.guard.refused.length) parts.push(`protected checks refused: ${g.guard.refused.length}`)
	if (g.guard.ask_owner.length) parts.push(`ask the owner: ${g.guard.ask_owner.length}`)
	if (!g.guard.ran) parts.push(`protected-checks guard not run: ${g.guard.error}`)
	return `${g.ok ? 'ok' : 'NOT ok'}: ${parts.join('; ')}`
}

export async function gate({ dir = process.cwd(), base = null, env = process.env, deps = {} } = {}) {
	const analysis = await analyse({ dir, env })
	const top = repoTop(dir)
	const head = headSha(top)
	const pstate = projectStateDir(top, env)
	let run
	if (analysis.head === head) {
		run = { install: analysis.install, checks: analysis.checks.map((c) => (c.stub ? { ...c, status: 'missing', exit: null, cause: `stub script "${analysis.stubs.find((s) => s.name === c.name).text}" only echoes or exits; it checks nothing` } : c)) }
	} else {
		const project = projectAt(top, head)
		const checkout = addCheckout(top, head, pstate)
		try {
			run = await runChecks(top, checkout, project, env, { runStubs: false })
		} finally {
			removeCheckout(top, checkout)
		}
	}
	const failing = failingNames(run)
	// A base that is HEAD itself (on the default branch with no upstream) has nothing before the
	// change to compare with: then no base is known, and every failure counts as new.
	const resolved = resolveBase(top, head, base)
	const baseSha = resolved === head ? null : resolved
	const onBase = !failing.length || !baseSha ? [] : await baseFailures(top, baseSha, pstate, env)
	const guard = await runGuard(top, baseSha, deps.loadGuard ?? loadGuard)
	const checks = run.checks.map(({ name, command, status, exit, cause }) => ({ name, command, status, exit, cause }))
	const result = {
		dir: top,
		head,
		base: baseSha,
		install: run.install,
		checks,
		already_failing_on_base: failing.filter((n) => onBase.includes(n)),
		new_failures: failing.filter((n) => !onBase.includes(n)),
		not_checked: [...checks.filter((c) => c.status === 'missing' || c.status === 'not-run').map((c) => c.name), ...(guard.ran ? [] : ['guard'])],
		guard,
	}
	result.ok = result.new_failures.length === 0 && guard.refused.length === 0
	result.summary = gateSummary(result, baseSha)
	return { ok: result.ok, ...result }
}

// ---- fails-before ----

export async function failsBefore({ dir = process.cwd(), test, commit, env = process.env } = {}) {
	if (!test || !commit) throw new CannotRun('usage', 'fails-before needs --test <path> and --commit <sha>')
	const top = repoTop(dir)
	const sha = commitSha(top, commit)
	if (!sha) throw new CannotRun('usage', `${commit} is not a commit in this repository`)
	const parent = commitSha(top, `${sha}^`)
	if (!parent) throw new CannotRun('no-parent', `${commit} has no parent commit to run the test on`)
	const rel = path.relative(top, path.resolve(top, test)).split(path.sep).join('/')
	if (rel.startsWith('..') || path.isAbsolute(rel)) throw new CannotRun('usage', `${test} is outside the repository`)
	const content = git(top, ['show', `${sha}:${rel}`], { buffer: true, allowFail: true })
	if (content === null) throw new CannotRun('usage', `${rel} is not a file in ${commit}`)
	const project = projectAt(top, parent)
	const testScript = project?.checks.test
	if (!testScript) throw new CannotRun('no-scripts', `no test script at ${parent.slice(0, 12)}: the test cannot be run before the fix`)
	if (testScript.stub) throw new CannotRun('stub', `${stubCause(testScript)}, so its failure proves nothing`)
	const argv = runArgv(project.pm, testScript.script, [rel])
	const pstate = projectStateDir(top, env)
	const checkout = addCheckout(top, parent, pstate)
	try {
		fs.mkdirSync(path.dirname(path.join(checkout, rel)), { recursive: true })
		fs.writeFileSync(path.join(checkout, rel), content)
		const base = { test: rel, commit: sha, parent, command: argv.join(' ') }
		const install = await provideDependencies(top, checkout, project, env)
		if (install.failed) return { ok: false, ...base, exit: null, cause: `install failed before the test could run: ${install.cause}` }
		const r = await runCommand(argv, { cwd: checkout, env: checkEnv(env), timeoutMs: CHECK_TIMEOUT_MS })
		if (r.spawnError) return { ok: false, ...base, exit: null, cause: `could not start: ${r.spawnError}` }
		if (r.timedOut) return { ok: false, ...base, exit: r.exit, cause: `timed out after ${Math.round(CHECK_TIMEOUT_MS / 1000)} s; a hang proves nothing` }
		if (r.exit === 0) return { ok: false, ...base, exit: 0, cause: 'the test passed before the fix, so it does not prove the fix' }
		return { ok: true, ...base, exit: r.exit, cause: causeLines(r.output) ?? (r.signal ? `ended by ${r.signal}` : `exit ${r.exit}`) }
	} finally {
		removeCheckout(top, checkout)
	}
}

// ---- start / stop ----

function procInfo(pid) {
	let stat
	try {
		stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
	} catch (err) {
		if (err.code === 'ENOENT' || err.code === 'ESRCH') return null
		throw err
	}
	const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
	return { state: fields[0], pgrp: Number(fields[2]), startTicks: fields[19] }
}

const hasProc = () => fs.existsSync('/proc/self/stat')

// The recorded group is still ours unless its leader's pid now belongs to a different process.
function groupIsOurs(record) {
	if (!hasProc() || record.startTicks === null) return true
	const leader = procInfo(record.pgid)
	return !leader || leader.startTicks === record.startTicks
}

function groupAlive(pgid) {
	try {
		process.kill(-pgid, 0)
	} catch (err) {
		if (err.code === 'ESRCH') return false
		if (err.code === 'EPERM') return true
		throw err
	}
	if (!hasProc()) return true
	// Members that are only zombies (ended, not yet reaped) count as ended.
	for (const entry of fs.readdirSync('/proc')) {
		if (!/^\d+$/.test(entry)) continue
		const info = procInfo(entry)
		if (info && info.pgrp === pgid && info.state !== 'Z') return true
	}
	return false
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitGroupGone(pgid, ms) {
	const deadline = Date.now() + ms
	while (Date.now() < deadline) {
		if (!groupAlive(pgid)) return true
		await pause(100)
	}
	return !groupAlive(pgid)
}

async function endGroup(record) {
	if (!groupIsOurs(record) || !groupAlive(record.pgid)) return { stopped: false, ok: true }
	killGroup(record.pgid, 'SIGTERM')
	if (await waitGroupGone(record.pgid, STOP_GRACE_MS)) return { stopped: true, ok: true }
	killGroup(record.pgid, 'SIGKILL')
	return { stopped: true, ok: await waitGroupGone(record.pgid, STOP_GRACE_MS) }
}

function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer()
		srv.on('error', reject)
		srv.listen(0, '127.0.0.1', () => {
			const { port } = srv.address()
			srv.close(() => resolve(port))
		})
	})
}

function probe(host, port) {
	return new Promise((resolve) => {
		const req = http.get({ host, port, path: '/', timeout: PROBE_TIMEOUT_MS }, (res) => {
			res.resume()
			resolve(res.statusCode)
		})
		req.on('timeout', () => req.destroy(new Error('timeout')))
		req.on('error', () => resolve(null)) // not answering yet is the normal state while waiting
	})
}

const logTail = (log) => (fs.existsSync(log) ? causeLines(fs.readFileSync(log, 'utf8').slice(-MAX_OUTPUT_CHARS)) : null)

async function waitForAnswer(port, child, waitMs, log) {
	let exited = null
	child.once('exit', (code, signal) => (exited = { code, signal }))
	const deadline = Date.now() + waitMs
	let last = null
	while (Date.now() < deadline) {
		if (exited) return { ok: false, cause: [`the start script ended (${exited.signal ?? `exit ${exited.code}`}) before / answered`, logTail(log)].filter(Boolean).join('\n') }
		for (const host of ['127.0.0.1', 'localhost']) {
			const status = await probe(host, port)
			if (status === null) continue
			last = status
			if (status < 500) return { ok: true, url: `http://${host}:${port}/` }
		}
		await pause(PROBE_INTERVAL_MS)
	}
	const secs = Math.round(waitMs / 1000)
	const why = last !== null ? `/ answered ${last} (a server error) for ${secs} s` : `nothing answered on PORT=${port} within ${secs} s: the start script may ignore PORT (hazard: a fixed port clashes with a second copy)`
	return { ok: false, cause: [why, logTail(log)].filter(Boolean).join('\n') }
}

export async function startApp({ dir = process.cwd(), port = null, env = process.env, waitMs = START_WAIT_MS } = {}) {
	const top = repoTop(dir)
	const head = headSha(top)
	const pstate = projectStateDir(top, env)
	const appFile = path.join(pstate, 'app.json')
	const running = readJson(appFile)
	if (running && groupIsOurs(running) && groupAlive(running.pgid)) throw new CannotRun('already-running', `the app is already running at ${running.url} (pid ${running.pid}); stop it first`)
	if (running) {
		if (fs.existsSync(running.checkout)) removeCheckout(top, running.checkout)
		fs.rmSync(appFile, { force: true })
	}
	const project = projectAt(top, head)
	if (!project) throw new CannotRun('no-scripts', NO_SCRIPTS)
	if (!project.start) throw new CannotRun('no-start-script', `no start script found (looked for ${START_SCRIPTS.join(', ')}); the app cannot be started`)
	const command = project.start.argv.join(' ')
	const checkout = addCheckout(top, head, pstate)
	let keep = false
	try {
		const install = await provideDependencies(top, checkout, project, env)
		if (install.failed) return { ok: false, url: null, pid: null, command, cause: `install failed: ${install.cause}` }
		const build = project.checks.build
		if (build && !build.stub) {
			const o = outcome(await runCommand(build.argv, { cwd: checkout, env: checkEnv(env), timeoutMs: CHECK_TIMEOUT_MS }), CHECK_TIMEOUT_MS)
			if (o.status !== 'passed') return { ok: false, url: null, pid: null, command, cause: `build failed before start: ${o.cause}` }
		}
		const appPort = port ?? (await freePort())
		const log = path.join(pstate, 'app.log')
		const fd = fs.openSync(log, 'w')
		const child = spawn(project.start.argv[0], project.start.argv.slice(1), { cwd: checkout, env: { ...env, PORT: String(appPort) }, detached: true, stdio: ['ignore', fd, fd] })
		fs.closeSync(fd)
		const spawnFailed = new Promise((resolve) => child.once('error', resolve))
		if (!child.pid) return { ok: false, url: null, pid: null, command, cause: `could not start: ${(await spawnFailed).message}` }
		child.unref()
		const record = { pid: child.pid, pgid: child.pid, startTicks: hasProc() ? procInfo(child.pid)?.startTicks ?? null : null, port: appPort, url: null, checkout, log, head, command, startedAt: new Date().toISOString() }
		writeJson(appFile, record)
		const answer = await waitForAnswer(appPort, child, waitMs, log)
		if (!answer.ok) {
			await endGroup(record)
			fs.rmSync(appFile, { force: true })
			return { ok: false, url: null, pid: child.pid, port: appPort, command, log, cause: answer.cause }
		}
		writeJson(appFile, { ...record, url: answer.url })
		keep = true
		return { ok: true, url: answer.url, pid: child.pid, port: appPort, command, log, cause: null }
	} finally {
		if (!keep) removeCheckout(top, checkout)
	}
}

export async function stopApp({ dir = process.cwd(), env = process.env } = {}) {
	const top = repoTop(dir)
	const appFile = path.join(projectStateDir(top, env), 'app.json')
	const record = readJson(appFile)
	if (!record) return { ok: true, stopped: false, pid: null, summary: 'no app started by project-checks is running for this repository' }
	const ended = await endGroup(record)
	if (!ended.ok) return { ok: false, stopped: true, pid: record.pid, summary: `process group ${record.pgid} did not end after SIGTERM and SIGKILL` }
	if (fs.existsSync(record.checkout)) removeCheckout(top, record.checkout)
	fs.rmSync(appFile, { force: true })
	return { ok: true, stopped: ended.stopped, pid: record.pid, summary: ended.stopped ? `stopped the app (process group ${record.pgid})` : 'the app had already ended' }
}

// ---- command line ----

const USAGE = `usage: project-checks <command> [--dir <repo>] [--json]
  analyse [--force]                          which scripts check what; cached until package.json or the lockfile change
  gate [--base <ref>]                        install + checks in a clean checkout of HEAD, base failures, protected checks
  fails-before --test <path> --commit <sha>  the test must fail on <sha>^ with the test file from <sha>
  start [--port <n>]                         start the app from a clean checkout of HEAD; prints its url and pid
  stop                                       end the app started by start`

const VALUE_FLAGS = ['--dir', '--base', '--test', '--commit', '--port']

export function parseArgs(argv) {
	const [command, ...rest] = argv
	const opts = { command, json: false, force: false }
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]
		if (arg === '--json') opts.json = true
		else if (arg === '--force') opts.force = true
		else if (VALUE_FLAGS.includes(arg)) {
			const value = rest[++i]
			if (value === undefined || value.startsWith('-')) throw new CannotRun('usage', `${arg} needs a value\n${USAGE}`)
			opts[arg.slice(2)] = value
		} else throw new CannotRun('usage', `unknown argument ${arg}\n${USAGE}`)
	}
	if (opts.port !== undefined) {
		const n = Number(opts.port)
		if (!Number.isInteger(n) || n < 1 || n > 65535) throw new CannotRun('usage', `--port must be a port number, not ${opts.port}`)
		opts.port = n
	}
	return opts
}

const COMMANDS = {
	analyse: (o) => analyse({ dir: o.dir, force: o.force }),
	gate: (o) => gate({ dir: o.dir, base: o.base }),
	'fails-before': (o) => failsBefore({ dir: o.dir, test: o.test, commit: o.commit }),
	start: (o) => startApp({ dir: o.dir, port: o.port }),
	stop: (o) => stopApp({ dir: o.dir }),
}

function text(command, r) {
	const lines = []
	if (r.summary) lines.push(r.summary)
	if (command === 'fails-before') lines.push(`${r.ok ? 'ok: the test fails before the fix' : 'NOT ok'} (${r.test} at ${r.parent?.slice(0, 12)}, exit ${r.exit})`)
	if (command === 'start') lines.push(r.ok ? `app running at ${r.url} (pid ${r.pid})` : 'NOT ok: the app did not start')
	for (const c of r.checks ?? []) lines.push(`  ${c.name}: ${c.status}${c.command ? ` (${c.command})` : ''}${c.cause && c.status !== 'passed' ? `\n    ${c.cause.split('\n').join('\n    ')}` : ''}`)
	for (const h of r.hazards ?? []) lines.push(`  hazard ${h.file}${h.line ? `:${h.line}` : ''}: ${h.what}`)
	for (const g of r.guard?.refused ?? []) lines.push(`  refused ${g.file}:${g.line}: ${g.what}`)
	for (const s of r.suggestions ?? []) lines.push(`  suggestion: ${s}`)
	if (r.cause && !r.checks) lines.push(r.cause)
	return lines.join('\n')
}

async function main(argv) {
	let opts = { json: argv.includes('--json') }
	try {
		opts = parseArgs(argv)
		const run = COMMANDS[opts.command]
		if (!run) throw new CannotRun('usage', opts.command ? `unknown command ${opts.command}\n${USAGE}` : USAGE)
		const result = await run(opts)
		console.log(opts.json ? JSON.stringify(result) : text(opts.command, result))
		return result.ok ? 0 : 1
	} catch (err) {
		const reason = err instanceof CannotRun ? err.reason : 'error'
		console.log(opts.json ? JSON.stringify({ ok: false, error: err.message, reason }) : `project-checks: ${err.message}`)
		return 2
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	process.exitCode = await main(process.argv.slice(2))
}
