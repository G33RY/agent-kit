#!/usr/bin/env node
// dev-env engine: one per-project contract for installing, configuring, starting,
// probing, checking and gating a web app checkout. Dependency-free; run it through
// the `./dev-env` shim. Each subcommand prints a short result, shows only failures
// in detail, exits non-zero on failure and runs every external step under a timeout.
//
// Copied into projects by agent-kit `bin/dev-env-add`; refresh it with `--update`.
// Configuration: dev-env.json next to this file. State: .dev-env/ (gitignored).
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const VERSION = '1.0.2'

export const PORT_BASE = 26000 // below Linux's ephemeral ports, which start at 32768
export const PORTS_PER_SLOT = 10
export const MAX_SLOT = Math.floor((32768 - PORT_BASE) / PORTS_PER_SLOT) - 1
export const BLOCK_BEGIN = '# >>> dev-env managed block: edit dev-env.json, not these lines >>>'
export const BLOCK_END = '# <<< dev-env managed block <<<'
export const DEFAULT_ERROR_PATTERNS = [
	'EADDRINUSE',
	'Cannot find module',
	'Cannot find package',
	'Server-only module referenced by client',
	'^[^\\w]*(?:Uncaught\\s+)?(?:[A-Z]\\w*)?Error: ',
	'UnhandledPromiseRejection',
	'[Pp]ort \\d+ is (?:not available|in use|already in use)',
]

const DEFAULTS = {
	installTimeoutSec: 900,
	stepTimeoutSec: 600,
	buildTimeoutSec: 900,
	checkTimeoutSec: 900,
	readyTimeoutSec: 120,
	requestTimeoutSec: 15,
	stopTimeoutSec: 15,
	lockWaitSec: 1800,
}
const TOP_KEYS = ['packageManager', 'install', 'env', 'database', 'dev', 'build', 'prod', 'ready', 'checks', 'stop']
const LOCKFILES = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml' }
const OTHER_LOCKFILES = ['yarn.lock', 'bun.lockb', 'bun.lock']
const MAX_CAUSE_LINES = 8
const MAX_LINE_CHARS = 300
const MAX_HASHED_FILES = 20000

export class DevEnvError extends Error {
	constructor(message, detail = []) {
		super(message)
		this.detail = detail
	}
}
export class ConfigError extends DevEnvError {}

// ---------- configuration ----------

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function expectType(value, type, where) {
	const ok = type === 'array' ? Array.isArray(value) : type === 'object' ? isObject(value) : typeof value === type
	if (!ok) throw new ConfigError(`dev-env.json: ${where} must be ${type === 'array' || type === 'object' ? 'an' : 'a'} ${type}`)
	return value
}

function optionalKeys(obj, allowed, where) {
	for (const key of Object.keys(obj)) {
		if (key.startsWith('$') || key.startsWith('//')) continue
		if (!allowed.includes(key)) throw new ConfigError(`dev-env.json: unknown key "${where ? `${where}.` : ''}${key}" (allowed: ${allowed.join(', ')})`)
	}
}

function steps(list, where, defaultTimeout) {
	if (list === undefined) return []
	expectType(list, 'array', where)
	return list.map((item, i) => {
		if (typeof item === 'string') return { name: item, run: item, timeoutSec: defaultTimeout }
		expectType(item, 'object', `${where}[${i}]`)
		optionalKeys(item, ['name', 'run', 'timeoutSec'], `${where}[${i}]`)
		expectType(item.run, 'string', `${where}[${i}].run`)
		return { name: item.name ?? item.run, run: item.run, timeoutSec: seconds(item.timeoutSec, defaultTimeout, `${where}[${i}].timeoutSec`) }
	})
}

function seconds(value, fallback, where) {
	if (value === undefined) return fallback
	if (typeof value !== 'number' || !(value > 0)) throw new ConfigError(`dev-env.json: ${where} must be a positive number of seconds`)
	return value
}

function stringMap(value, where) {
	if (value === undefined) return {}
	expectType(value, 'object', where)
	for (const [k, v] of Object.entries(value)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new ConfigError(`dev-env.json: ${where}.${k} is not a valid variable name`)
		expectType(v, 'string', `${where}.${k}`)
	}
	return value
}

function server(value, where, defaults) {
	if (value === undefined) return null
	expectType(value, 'object', where)
	optionalKeys(value, ['run', 'url', 'env'], where)
	expectType(value.run, 'string', `${where}.run`)
	return { run: value.run, url: value.url ?? defaults.url, env: stringMap(value.env, `${where}.env`) }
}

export function parseConfig(raw) {
	let c
	try {
		c = JSON.parse(raw)
	} catch (error) {
		throw new ConfigError(`dev-env.json is not valid JSON: ${error.message}`)
	}
	expectType(c, 'object', 'the top level')
	optionalKeys(c, TOP_KEYS, '')
	if (c.packageManager !== undefined && !Object.hasOwn(LOCKFILES, c.packageManager)) throw new ConfigError('dev-env.json: packageManager must be "npm" or "pnpm"')

	const install = c.install === undefined ? {} : expectType(c.install, 'object', 'install')
	optionalKeys(install, ['timeoutSec', 'generate', 'generateInputs'], 'install')
	const env = c.env === undefined ? {} : expectType(c.env, 'object', 'env')
	optionalKeys(env, ['file', 'seedFrom', 'vars'], 'env')
	const database = c.database === undefined ? null : expectType(c.database, 'object', 'database')
	if (database) {
		optionalKeys(database, ['kind', 'file', 'inputs', 'create', 'migrate', 'seed', 'timeoutSec'], 'database')
		if (!['sqlite', 'postgres'].includes(database.kind)) throw new ConfigError('dev-env.json: database.kind must be "sqlite" or "postgres"')
		if (database.kind === 'sqlite') expectType(database.file, 'string', 'database.file')
	}
	const build = c.build === undefined ? null : expectType(c.build, 'object', 'build')
	if (build) {
		optionalKeys(build, ['run', 'timeoutSec'], 'build')
		expectType(build.run, 'string', 'build.run')
	}
	const ready = c.ready === undefined ? {} : expectType(c.ready, 'object', 'ready')
	optionalKeys(ready, ['routes', 'timeoutSec', 'requestTimeoutSec', 'errorPatterns', 'useDefaultErrorPatterns'], 'ready')
	const routes = (ready.routes ?? ['/']).map((r, i) => {
		if (typeof r === 'string') r = { path: r }
		expectType(r, 'object', `ready.routes[${i}]`)
		optionalKeys(r, ['path', 'expect'], `ready.routes[${i}]`)
		expectType(r.path, 'string', `ready.routes[${i}].path`)
		if (!r.path.startsWith('/')) throw new ConfigError(`dev-env.json: ready.routes[${i}].path must start with "/"`)
		if (r.expect !== undefined) expectType(r.expect, 'string', `ready.routes[${i}].expect`)
		return { path: r.path, expect: r.expect }
	})
	if (routes.length === 0) throw new ConfigError('dev-env.json: ready.routes must list at least one route')
	const patterns = [...(ready.useDefaultErrorPatterns === false ? [] : DEFAULT_ERROR_PATTERNS), ...(ready.errorPatterns ?? [])]
	const errorPatterns = patterns.map((p) => {
		try {
			return new RegExp(expectType(p, 'string', 'ready.errorPatterns[]'))
		} catch (error) {
			if (error instanceof ConfigError) throw error
			throw new ConfigError(`dev-env.json: bad error pattern ${JSON.stringify(p)}: ${error.message}`)
		}
	})

	return {
		packageManager: c.packageManager ?? null,
		install: {
			timeoutSec: seconds(install.timeoutSec, DEFAULTS.installTimeoutSec, 'install.timeoutSec'),
			generate: steps(install.generate, 'install.generate', DEFAULTS.stepTimeoutSec),
			generateInputs: install.generateInputs === undefined ? [] : expectType(install.generateInputs, 'array', 'install.generateInputs'),
		},
		env: {
			file: env.file === undefined ? '.env' : expectType(env.file, 'string', 'env.file'),
			seedFrom: env.seedFrom === undefined ? null : expectType(env.seedFrom, 'string', 'env.seedFrom'),
			vars: stringMap(env.vars, 'env.vars'),
		},
		database: database && {
			kind: database.kind,
			file: database.file ?? null,
			inputs: database.inputs === undefined ? [] : expectType(database.inputs, 'array', 'database.inputs'),
			timeoutSec: seconds(database.timeoutSec, DEFAULTS.stepTimeoutSec, 'database.timeoutSec'),
			create: steps(database.create, 'database.create', seconds(database.timeoutSec, DEFAULTS.stepTimeoutSec, 'database.timeoutSec')),
			migrate: steps(database.migrate, 'database.migrate', seconds(database.timeoutSec, DEFAULTS.stepTimeoutSec, 'database.timeoutSec')),
			seed: steps(database.seed, 'database.seed', seconds(database.timeoutSec, DEFAULTS.stepTimeoutSec, 'database.timeoutSec')),
		},
		dev: server(c.dev, 'dev', { url: 'http://localhost:{{PORT}}' }),
		build: build && { name: 'build', run: build.run, timeoutSec: seconds(build.timeoutSec, DEFAULTS.buildTimeoutSec, 'build.timeoutSec') },
		prod: server(c.prod, 'prod', { url: 'http://localhost:{{PORT_1}}' }),
		ready: {
			routes,
			timeoutSec: seconds(ready.timeoutSec, DEFAULTS.readyTimeoutSec, 'ready.timeoutSec'),
			requestTimeoutSec: seconds(ready.requestTimeoutSec, DEFAULTS.requestTimeoutSec, 'ready.requestTimeoutSec'),
			errorPatterns,
		},
		checks: steps(c.checks, 'checks', DEFAULTS.checkTimeoutSec),
		stop: { timeoutSec: seconds(c.stop?.timeoutSec, DEFAULTS.stopTimeoutSec, 'stop.timeoutSec') },
	}
}

// ---------- placeholders, env files ----------

export function placeholders(dir, slot) {
	const base = PORT_BASE + PORTS_PER_SLOT * slot
	const values = { DIR: dir, SLOT: String(slot), PORT: String(base) }
	for (let i = 0; i < PORTS_PER_SLOT; i++) values[`PORT_${i}`] = String(base + i)
	return values
}

export function fill(template, values, where = 'a template') {
	return template.replace(/\{\{\s*([A-Z0-9_]+)\s*\}\}/g, (match, name) => {
		if (!Object.hasOwn(values, name)) throw new ConfigError(`dev-env.json: unknown placeholder ${match} in ${where} (known: {{PORT}}, {{PORT_1}}..{{PORT_9}}, {{DIR}}, {{SLOT}})`)
		return values[name]
	})
}

export function fillMap(map, values, where) {
	return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, fill(v, values, `${where}.${k}`)]))
}

export function quoteValue(name, value) {
	if (/['\n\r]/.test(value)) throw new ConfigError(`dev-env.json: the value of ${name} contains a quote or newline; dev-env writes values in single quotes`)
	return `'${value}'`
}

export function renderVars(vars) {
	return Object.entries(vars).map(([k, v]) => `${k}=${quoteValue(k, v)}\n`).join('')
}

// Replaces the managed block in an env file's text (or appends one), leaving every
// line outside it as it was. Most dotenv readers take the last definition of a key,
// so the block goes at the end when it is first added.
export function withManagedBlock(text, vars) {
	const block = `${BLOCK_BEGIN}\n${renderVars(vars)}${BLOCK_END}\n`
	const begin = text.indexOf(BLOCK_BEGIN)
	if (begin !== -1) {
		const endAt = text.indexOf(BLOCK_END, begin)
		if (endAt === -1) throw new DevEnvError(`the env file has "${BLOCK_BEGIN}" without its end marker; fix the file by hand`)
		let after = endAt + BLOCK_END.length
		if (text[after] === '\n') after++
		return text.slice(0, begin) + block + text.slice(after)
	}
	if (text.length === 0) return block
	return `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}`
}

export function parseEnvFile(text) {
	const vars = {}
	for (const line of text.split('\n')) {
		const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)='([^']*)'$/)
		if (m) vars[m[1]] = m[2]
	}
	return vars
}

// ---------- small helpers ----------

const now = () => Date.now()
const secs = (ms) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // eslint-disable-line no-control-regex
const clip = (s) => (s.length > MAX_LINE_CHARS ? `${s.slice(0, MAX_LINE_CHARS)}…` : s)
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')

function writeAtomic(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const tmp = `${file}.${process.pid}.tmp`
	fs.writeFileSync(tmp, text)
	fs.renameSync(tmp, file)
}

function writeIfChanged(file, text) {
	if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return false
	writeAtomic(file, text)
	return true
}

function readJson(file) {
	if (!fs.existsSync(file)) return null
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (error) {
		throw new DevEnvError(`${file} is not valid JSON (${error.message}); delete it to start over`)
	}
}

// Hash of files and directories (sorted, relative paths and contents), for sentinels.
export function hashInputs(root, inputs) {
	const h = crypto.createHash('sha256')
	let count = 0
	const visit = (rel) => {
		const abs = path.join(root, rel)
		let st
		try {
			st = fs.statSync(abs)
		} catch {
			h.update(`missing:${rel}\n`)
			return
		}
		if (st.isDirectory()) {
			for (const name of fs.readdirSync(abs).sort()) {
				if (name === 'node_modules' || name === '.git') continue
				visit(path.join(rel, name))
			}
		} else if (st.isFile()) {
			if (++count > MAX_HASHED_FILES) throw new DevEnvError(`more than ${MAX_HASHED_FILES} files under the sentinel inputs ${inputs.join(', ')}; narrow them in dev-env.json`)
			h.update(`file:${rel}\n`)
			h.update(fs.readFileSync(abs))
		}
	}
	for (const input of inputs) visit(input)
	return h.digest('hex')
}

// The log lines that match an error pattern, each followed by its first stack frame
// in the project's own code (so the cause names a file, without the whole stack).
export function causeLines(text, patterns) {
	const lines = stripAnsi(text).split('\n')
	const hits = []
	for (let i = 0; i < lines.length && hits.length < MAX_CAUSE_LINES; i++) {
		if (!patterns.some((p) => p.test(lines[i]))) continue
		const l = clip(lines[i].trim())
		if (hits.includes(l)) continue
		hits.push(l)
		for (let j = i + 1; j < lines.length && /^\s+at /.test(lines[j]); j++) {
			if (/node_modules|node:|\(native\)/.test(lines[j])) continue
			hits.push(`  ${clip(lines[j].trim())}`)
			break
		}
	}
	return hits
}

const FAILURE_LINE = [/\berror\b/i, /ERR!/, /\bfailed\b/i, /\bFAIL\b/, /Error:/, /✗|×|✘/]

const CONTEXT_LINES = 2

// The lines that most likely state why a command failed: lines matching the project's
// error patterns (with the message lines after each), then other error-looking lines;
// else the last lines of the output. Stack frames are left out.
export function failureLines(text, patterns = []) {
	const lines = stripAnsi(text).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() && !/^\s+at /.test(l))
	const picked = []
	const pick = (l) => {
		const c = clip(l)
		if (!picked.includes(c)) picked.push(c)
	}
	for (let i = 0; i < lines.length; i++) {
		if (patterns.some((p) => p.test(lines[i]))) {
			pick(lines[i])
			for (const next of lines.slice(i + 1, i + 1 + CONTEXT_LINES)) pick(next)
		} else if (FAILURE_LINE.some((p) => p.test(lines[i]))) pick(lines[i])
	}
	if (picked.length === 0) return lines.slice(-15).map(clip)
	return picked.slice(0, 15)
}

function tailFile(file, maxBytes = 2 * 1024 * 1024) {
	try {
		const fd = fs.openSync(file, 'r')
		try {
			const size = fs.fstatSync(fd).size
			const start = Math.max(0, size - maxBytes)
			const buf = Buffer.alloc(size - start)
			fs.readSync(fd, buf, 0, buf.length, start)
			return buf.toString('utf8')
		} finally {
			fs.closeSync(fd)
		}
	} catch {
		return ''
	}
}

// ---------- processes ----------

const running = new Set() // process groups this run started and must not leave behind

function killGroup(pgid, signal) {
	try {
		process.kill(-pgid, signal)
		return true
	} catch {
		return false
	}
}

function groupAlive(pgid) {
	try {
		process.kill(-pgid, 0)
		return true
	} catch {
		return false
	}
}

// Linux start time of a process (field 22 of /proc/<pid>/stat), to tell our recorded
// process from a later one that reused its PID. null where /proc is unavailable.
export function processStartTime(pid) {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
		const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
		if (fields[0] === 'Z') return null
		return fields[19]
	} catch {
		return null
	}
}

function pidAlive(pid) {
	try {
		process.kill(pid, 0)
	} catch {
		return false
	}
	if (process.platform !== 'linux') return true
	return processStartTime(pid) !== null
}

// Runs a shell command in its own process group with output to a log file. On
// timeout the whole group is killed. Resolves { code, signal, timedOut, ms, log }.
export function runStep(step, { cwd, env, logFile }) {
	fs.mkdirSync(path.dirname(logFile), { recursive: true })
	const out = fs.openSync(logFile, 'w')
	const started = now()
	return new Promise((resolve) => {
		const child = spawn('/bin/sh', ['-c', step.run], { cwd, env, stdio: ['ignore', out, out], detached: true })
		fs.closeSync(out)
		let timedOut = false
		let killTimer
		const timer = setTimeout(() => {
			timedOut = true
			killGroup(child.pid, 'SIGTERM')
			killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000)
		}, step.timeoutSec * 1000)
		running.add(child.pid)
		child.on('error', (error) => {
			clearTimeout(timer)
			running.delete(child.pid)
			resolve({ code: 127, signal: null, timedOut: false, ms: now() - started, log: logFile, spawnError: error.message })
		})
		child.on('exit', (code, signal) => {
			clearTimeout(timer)
			clearTimeout(killTimer)
			// The shell is gone; anything it left in its group goes with it.
			killGroup(child.pid, timedOut ? 'SIGKILL' : 'SIGTERM')
			running.delete(child.pid)
			resolve({ code, signal, timedOut, ms: now() - started, log: logFile })
		})
	})
}

function stepFailure(label, step, r, patterns) {
	const why = r.spawnError ? `could not start: ${r.spawnError}` : r.timedOut ? `timed out after ${step.timeoutSec}s` : r.signal ? `killed by ${r.signal}` : `exit ${r.code}`
	return new DevEnvError(`${label} "${step.name}" failed (${why})`, [...failureLines(tailFile(r.log, 256 * 1024), patterns).map((l) => `  ${l}`), `  full output: ${path.relative(process.cwd(), r.log) || r.log}`])
}

function onSignalCleanUp() {
	for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(sig, () => {
			for (const pgid of running) killGroup(pgid, 'SIGTERM')
			process.exit(128 + (os.constants.signals[sig] ?? 1))
		})
	}
}

// ---------- locks (flock(1), released by the kernel if we die) ----------

export async function holdLock(file, waitSec, what) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const child = spawn('flock', ['-w', String(waitSec), file, 'sh', '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'pipe'] })
	const waitingNote = setTimeout(() => console.log(`dev-env: waiting for ${what} (held by another dev-env command)`), 2000)
	try {
		await new Promise((resolve, reject) => {
			let out = ''
			child.stdout.on('data', (d) => {
				out += d
				if (out.includes('locked')) resolve()
			})
			child.on('error', (error) => reject(new DevEnvError(error.code === 'ENOENT' ? 'flock(1) is not installed; dev-env needs it (util-linux)' : `flock failed: ${error.message}`)))
			child.on('exit', (code) => reject(new DevEnvError(`could not get ${what} within ${waitSec}s (flock exit ${code})`)))
		})
	} finally {
		clearTimeout(waitingNote)
	}
	child.removeAllListeners('exit')
	child.stdout.removeAllListeners('data')
	return () => {
		child.stdin.end()
		child.stdout.destroy()
		child.stderr.destroy()
		child.unref()
	}
}

// ---------- port registry ----------

export function stateDir(env = process.env) {
	return env.DEV_ENV_STATE_DIR?.trim() || path.join(env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), '.local', 'state'), 'dev-env')
}

function canBind(port, host) {
	return new Promise((resolve) => {
		const s = net.createServer()
		s.unref()
		s.once('error', (error) => resolve(error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL' ? true : false))
		s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)))
	})
}

export async function portFree(port) {
	for (const host of ['0.0.0.0', '127.0.0.1', '::']) if (!(await canBind(port, host))) return false
	return true
}

export async function blockFree(slot) {
	const base = PORT_BASE + PORTS_PER_SLOT * slot
	for (let p = base; p < base + PORTS_PER_SLOT; p++) if (!(await portFree(p))) return false
	return true
}

// Gives `dir` a slot: keeps its current one unless a foreign process holds one of
// its ports, reclaims slots of directories that no longer exist, and probes every
// port of a new slot. `ownServersAlive` says the held ports may be our own servers.
export async function allocateSlot(dir, { env = process.env, ownServersAlive = false } = {}) {
	const sdir = stateDir(env)
	const release = await holdLock(path.join(sdir, 'ports.lock'), 60, 'the port registry lock')
	try {
		const file = path.join(sdir, 'ports.json')
		const registry = readJson(file) ?? { version: 1, slots: {} }
		if (registry.version !== 1 || !isObject(registry.slots)) throw new DevEnvError(`${file} has an unknown shape; move it aside to start over`)
		const notes = []
		for (const [d, entry] of Object.entries(registry.slots)) {
			if (d !== dir && !fs.existsSync(d)) {
				delete registry.slots[d]
				notes.push(`reclaimed slot ${entry.slot} of removed ${d}`)
			}
		}
		const current = registry.slots[dir]
		let slot = null
		if (current) {
			if (ownServersAlive || (await blockFree(current.slot))) slot = current.slot
			else notes.push(`ports of slot ${current.slot} are held by another process; moving`)
		}
		if (slot === null) {
			const taken = new Set(Object.entries(registry.slots).filter(([d]) => d !== dir).map(([, e]) => e.slot))
			for (let s = 0; s <= MAX_SLOT; s++) {
				if (taken.has(s) || s === current?.slot) continue
				if (await blockFree(s)) {
					slot = s
					break
				}
			}
			if (slot === null) throw new DevEnvError(`no free port block between ${PORT_BASE} and 32767; see ${file}`)
			registry.slots[dir] = { slot, assignedAt: new Date().toISOString() }
			writeAtomic(file, `${JSON.stringify(registry, null, '\t')}\n`)
		} else if (notes.length > 0) {
			writeAtomic(file, `${JSON.stringify(registry, null, '\t')}\n`)
		}
		return { slot, notes }
	} finally {
		release()
	}
}

// ---------- the project ----------

export function loadProject(root) {
	const configFile = path.join(root, 'dev-env.json')
	if (!fs.existsSync(configFile)) throw new ConfigError(`no dev-env.json in ${root}`)
	const raw = fs.readFileSync(configFile, 'utf8')
	const config = parseConfig(raw)
	const state = path.join(root, '.dev-env')
	return {
		root,
		config,
		configHash: sha(raw),
		state,
		files: {
			install: path.join(state, 'install.json'),
			db: path.join(state, 'db.json'),
			env: path.join(state, 'env'),
			envState: path.join(state, 'state.json'),
			lock: path.join(state, 'lock'),
			logs: path.join(state, 'logs'),
			dev: { pid: path.join(state, 'server.pid'), log: path.join(state, 'server.log') },
			prod: { pid: path.join(state, 'prod.pid'), log: path.join(state, 'prod.log') },
		},
	}
}

function packageManager(p) {
	const present = Object.entries(LOCKFILES).filter(([, f]) => fs.existsSync(path.join(p.root, f))).map(([pm]) => pm)
	if (p.config.packageManager) {
		const pm = p.config.packageManager
		if (!fs.existsSync(path.join(p.root, LOCKFILES[pm]))) throw new DevEnvError(`packageManager is ${pm} but ${LOCKFILES[pm]} is missing; install needs the lockfile`)
		return pm
	}
	if (present.length === 1) return present[0]
	if (present.length > 1) throw new DevEnvError(`both ${present.map((pm) => LOCKFILES[pm]).join(' and ')} exist; set "packageManager" in dev-env.json`)
	const other = OTHER_LOCKFILES.find((f) => fs.existsSync(path.join(p.root, f)))
	if (other) throw new DevEnvError(`${other} found; dev-env installs only npm (package-lock.json) and pnpm (pnpm-lock.yaml) projects`)
	throw new DevEnvError('no lockfile (package-lock.json or pnpm-lock.yaml); install only installs from a lockfile')
}

export function installCommand(pm) {
	if (pm === 'npm') return 'npm ci --prefer-offline --no-audit --no-fund'
	return 'pnpm install --frozen-lockfile --prefer-offline --config.enable-global-virtual-store=true'
}

const nodeMajor = () => process.versions.node.split('.')[0]

function baseEnv(vars = {}) {
	return { ...process.env, ...vars }
}

function step(label, s, values) {
	return { ...s, run: values ? fill(s.run, values, `${label} "${s.name}"`) : s.run }
}

async function runOrThrow(p, label, s, env) {
	const logName = `${label}-${s.name}`.replace(/[^\w.-]+/g, '_').slice(0, 80)
	const r = await runStep(s, { cwd: p.root, env, logFile: path.join(p.files.logs, `${logName}.log`) })
	if (r.code !== 0 || r.timedOut) throw stepFailure(label, s, r, p.config.ready.errorPatterns)
	return r
}

// install: dependencies from the lockfile, then the project's generate steps.
export async function install(p, out) {
	const pm = packageManager(p)
	const lockfile = path.join(p.root, LOCKFILES[pm])
	const lockBefore = sha(fs.readFileSync(lockfile))
	const depsKey = sha(JSON.stringify({ pm, node: nodeMajor(), lock: lockBefore, pkg: hashInputs(p.root, ['package.json']), cmd: installCommand(pm) }))
	const generateKey = sha(JSON.stringify({ deps: depsKey, steps: p.config.install.generate.map((s) => s.run), inputs: hashInputs(p.root, p.config.install.generateInputs) }))
	const sentinel = readJson(p.files.install)
	const modulesGone = sentinel?.hadNodeModules && !fs.existsSync(path.join(p.root, 'node_modules'))
	const env = baseEnv(readEnvState(p)?.vars)
	const started = now()
	const did = []
	if (sentinel?.depsKey !== depsKey || modulesGone) {
		const s = { name: installCommand(pm), run: installCommand(pm), timeoutSec: p.config.install.timeoutSec }
		fs.rmSync(p.files.install, { force: true })
		await runOrThrow(p, 'install', s, env)
		if (sha(fs.readFileSync(lockfile)) !== lockBefore) throw new DevEnvError(`${LOCKFILES[pm]} changed during install; dev-env never changes the lockfile. Restore it with git and fix the dependency mismatch.`)
		did.push(`${pm} install`)
	}
	if (sentinel?.generateKey !== generateKey || did.length > 0) {
		for (const s of p.config.install.generate) {
			await runOrThrow(p, 'generate', s, env)
			did.push(s.name)
		}
	}
	writeAtomic(p.files.install, `${JSON.stringify({ version: VERSION, depsKey, generateKey, hadNodeModules: fs.existsSync(path.join(p.root, 'node_modules')), at: new Date().toISOString() }, null, '\t')}\n`)
	const lockShort = lockBefore.slice(0, 12)
	if (did.length === 0) out(`install: current (${LOCKFILES[pm]} ${lockShort}); nothing to do`)
	else out(`install: ok in ${secs(now() - started)} (${did.join(', ')}; ${LOCKFILES[pm]} ${lockShort})`)
	return { did }
}

function readEnvState(p) {
	return readJson(p.files.envState)
}

function requireEnvState(p) {
	const s = readEnvState(p)
	if (!s) throw new DevEnvError('this worktree has no environment yet; run ./dev-env install && ./dev-env env first')
	if (s.configHash !== p.configHash) throw new DevEnvError('dev-env.json changed since ./dev-env env ran; run ./dev-env env again')
	return s
}

function ownServersAlive(p) {
	return ['dev', 'prod'].some((k) => {
		const rec = readJson(p.files[k].pid)
		return rec && recordedAlive(rec)
	})
}

// env: port block, env files, database.
export async function setupEnv(p, out) {
	const { slot, notes } = await allocateSlot(p.root, { ownServersAlive: ownServersAlive(p) })
	for (const n of notes) out(`env: ${n}`)
	const values = placeholders(p.root, slot)
	const vars = fillMap(p.config.env.vars, values, 'env.vars')
	const changed = []
	if (writeIfChanged(p.files.env, renderVars(vars))) changed.push('.dev-env/env')
	const envFile = path.join(p.root, p.config.env.file)
	let text = ''
	if (fs.existsSync(envFile)) text = fs.readFileSync(envFile, 'utf8')
	else if (p.config.env.seedFrom) {
		const seed = path.join(p.root, p.config.env.seedFrom)
		if (!fs.existsSync(seed)) throw new DevEnvError(`env.seedFrom ${p.config.env.seedFrom} does not exist`)
		text = fs.readFileSync(seed, 'utf8')
		changed.push(`${p.config.env.file} (from ${p.config.env.seedFrom})`)
	}
	if (writeIfChanged(envFile, withManagedBlock(text, vars)) && !changed.some((c) => c.startsWith(p.config.env.file))) changed.push(p.config.env.file)
	const state = { version: VERSION, slot, ports: [values.PORT_0, values.PORT_9].map(Number), vars, configHash: p.configHash }
	const old = readEnvState(p)
	if (!old || JSON.stringify({ ...old, at: undefined }) !== JSON.stringify(state)) writeAtomic(p.files.envState, `${JSON.stringify({ ...state, at: new Date().toISOString() }, null, '\t')}\n`)
	const db = await setupDatabase(p, values, vars)
	out(`env: ${changed.length ? 'wrote' : 'current'} slot ${slot}, ports ${state.ports[0]}-${state.ports[1]}, PORT=${values.PORT}${changed.length ? ` (${changed.join(', ')})` : ''}; database ${db}`)
	return { slot, values, vars }
}

async function setupDatabase(p, values, vars) {
	const db = p.config.database
	if (!db) return 'not configured'
	const install = readJson(p.files.install)
	if (!install) throw new DevEnvError('dependencies are not installed; run ./dev-env install first')
	const create = db.create.map((s) => step('database.create', s, values))
	const identity = sha(JSON.stringify({ kind: db.kind, file: db.file && fill(db.file, values, 'database.file'), create: create.map((s) => s.run) }))
	const inputs = hashInputs(p.root, db.inputs)
	const sentinel = readJson(p.files.db)
	const dbFile = db.kind === 'sqlite' ? path.resolve(p.root, fill(db.file, values, 'database.file')) : null
	const fresh = !sentinel || sentinel.identity !== identity || (dbFile && !fs.existsSync(dbFile))
	const env = baseEnv(vars)
	if (!fresh && sentinel.inputs === inputs && sentinel.depsKey === install.depsKey) return 'current'
	fs.rmSync(p.files.db, { force: true })
	const started = now()
	const did = []
	if (fresh) {
		// A database without a sentinel never finished its setup. Start it over, but only
		// delete files dev-env owns (under .dev-env/).
		if (dbFile && dbFile.startsWith(p.state + path.sep)) for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(dbFile + suffix, { force: true })
		if (dbFile) fs.mkdirSync(path.dirname(dbFile), { recursive: true })
		for (const s of create) await runOrThrow(p, 'database.create', s, env)
		if (create.length) did.push('created')
	}
	for (const s of db.migrate.map((x) => step('database.migrate', x, values))) await runOrThrow(p, 'database.migrate', s, env)
	if (db.migrate.length) did.push('migrated')
	if (fresh) {
		for (const s of db.seed.map((x) => step('database.seed', x, values))) await runOrThrow(p, 'database.seed', s, env)
		if (db.seed.length) did.push('seeded')
	}
	writeAtomic(p.files.db, `${JSON.stringify({ version: VERSION, identity, inputs, depsKey: install.depsKey, at: new Date().toISOString() }, null, '\t')}\n`)
	return `${did.join(' + ') || 'set up'} in ${secs(now() - started)}`
}

// ---------- servers ----------

function recordedAlive(rec) {
	if (!pidAlive(rec.pid)) return false
	return rec.startTime == null || processStartTime(rec.pid) === rec.startTime
}

function startServer(p, kind, envState) {
	const def = p.config[kind]
	if (!def) throw new ConfigError(`dev-env.json has no "${kind}" server (run, url)`)
	const files = p.files[kind]
	const rec = readJson(files.pid)
	if (rec && recordedAlive(rec)) throw new DevEnvError(`the ${kind} server is already running (pid ${rec.pid}, ${rec.url}); run ./dev-env stop first`)
	const values = placeholders(p.root, envState.slot)
	const env = { ...baseEnv(envState.vars), ...fillMap(def.env, values, `${kind}.env`) }
	const url = fill(def.url, values, `${kind}.url`)
	fs.mkdirSync(p.state, { recursive: true })
	const log = fs.openSync(files.log, 'w')
	const child = spawn('/bin/sh', ['-c', def.run], { cwd: p.root, env, stdio: ['ignore', log, log], detached: true })
	fs.closeSync(log)
	if (!child.pid) throw new DevEnvError(`could not start the ${kind} server: ${def.run}`)
	child.unref()
	const record = { pid: child.pid, pgid: child.pid, startTime: processStartTime(child.pid), url, run: def.run, startedAt: new Date().toISOString() }
	writeAtomic(files.pid, `${JSON.stringify(record, null, '\t')}\n`)
	return { child, record }
}

export async function stopServer(p, kind, timeoutSec) {
	const files = p.files[kind]
	const rec = readJson(files.pid)
	if (!rec) return 'none recorded'
	if (!recordedAlive(rec) && !groupAlive(rec.pgid)) {
		fs.rmSync(files.pid, { force: true })
		return `was not running (pid ${rec.pid})`
	}
	if (rec.startTime != null && pidAlive(rec.pid) && processStartTime(rec.pid) !== rec.startTime) {
		fs.rmSync(files.pid, { force: true })
		return `pid ${rec.pid} now belongs to another process; left it alone`
	}
	killGroup(rec.pgid, 'SIGTERM')
	const deadline = now() + timeoutSec * 1000
	while (now() < deadline && groupAlive(rec.pgid)) await delay(100)
	let how = 'stopped'
	if (groupAlive(rec.pgid)) {
		killGroup(rec.pgid, 'SIGKILL')
		await delay(300)
		how = 'killed after SIGTERM timeout'
	}
	if (groupAlive(rec.pgid)) throw new DevEnvError(`process group ${rec.pgid} survived SIGKILL`)
	fs.rmSync(files.pid, { force: true })
	return `${how} (pid ${rec.pid})`
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

function htmlText(body) {
	return clip(
		body
			.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<[^>]+>/g, ' ')
			.replace(/\s+/g, ' ')
			.trim(),
	)
}

// Polls the routes until each answers 2xx/3xx (with its expected text), failing at
// once on a 5xx, on the server process exiting, or on an error line in its log.
export async function waitReady(p, kind, { timeoutSec = p.config.ready.timeoutSec } = {}) {
	const files = p.files[kind]
	const rec = readJson(files.pid)
	if (!rec) throw new DevEnvError(`no ${kind} server recorded; run ./dev-env start first`)
	const { routes, requestTimeoutSec, errorPatterns } = p.config.ready
	const started = now()
	const deadline = started + timeoutSec * 1000
	const logRel = path.relative(p.root, files.log)
	const logCause = () => causeLines(tailFile(files.log), errorPatterns)
	const fail = (message, lines) => new DevEnvError(message, [...lines.map((l) => `  ${l}`), `  log: ${logRel}`])
	const pending = new Set(routes.map((r) => r.path))
	const last = new Map()
	while (true) {
		const cause = logCause()
		if (cause.length) throw fail(`error in the ${kind} server log`, cause)
		if (!recordedAlive(rec)) {
			await delay(200)
			const lines = logCause()
			throw fail(`the ${kind} server exited (pid ${rec.pid})`, lines.length ? lines : failureLines(tailFile(files.log, 64 * 1024)).slice(-10))
		}
		for (const route of routes) {
			if (!pending.has(route.path)) continue
			const url = new URL(route.path, rec.url).href
			let res
			try {
				res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutSec * 1000), headers: { 'user-agent': `dev-env/${VERSION}` } })
			} catch (error) {
				last.set(route.path, error.cause?.code ?? error.name)
				continue
			}
			const body = await res.text().catch(() => '')
			last.set(route.path, String(res.status))
			if (res.status >= 500) {
				await delay(300) // the server often logs the error just after it answers
				const lines = logCause()
				throw fail(`GET ${route.path} answered ${res.status}`, lines.length ? lines : [`body: ${htmlText(body)}`])
			}
			if (res.status >= 200 && res.status < 400) {
				if (route.expect !== undefined && !body.includes(route.expect)) {
					const where = res.status >= 300 ? `redirected to ${res.headers.get('location')}` : `answered ${res.status} without it`
					throw fail(`GET ${route.path} should contain ${JSON.stringify(route.expect)} but ${where}`, [`body: ${htmlText(body)}`])
				}
				pending.delete(route.path)
			}
		}
		if (pending.size === 0) {
			// A last look: the requests themselves may have logged an error.
			await delay(200)
			const after = logCause()
			if (after.length) throw fail(`error in the ${kind} server log`, after)
			return { ms: now() - started, url: rec.url }
		}
		if (now() >= deadline) {
			throw fail(`not ready after ${timeoutSec}s at ${rec.url}`, [...pending].map((r) => `GET ${r}: last result ${last.get(r) ?? 'no answer'}`))
		}
		await delay(500)
	}
}

export async function runChecks(p, envState, out) {
	const checks = p.config.checks
	if (checks.length === 0) throw new DevEnvError('check: no checks configured in dev-env.json ("checks"); a check that did not run is not a pass')
	const env = baseEnv(envState.vars)
	const results = []
	for (const c of checks) {
		const logFile = path.join(p.files.logs, `check-${c.name}`.replace(/[^\w.-]+/g, '_').slice(0, 80) + '.log')
		const r = await runStep(c, { cwd: p.root, env, logFile })
		results.push({ c, r, ok: r.code === 0 && !r.timedOut })
	}
	const failed = results.filter((x) => !x.ok)
	for (const { c, r } of failed) {
		const e = stepFailure('check', c, r, p.config.ready.errorPatterns)
		out(e.message)
		for (const l of e.detail) out(l)
	}
	const summary = results.map(({ c, r }) => `${c.name} ${r.timedOut ? 'timeout' : r.spawnError ? 'not run' : (r.code ?? r.signal)} (${secs(r.ms)})`).join(', ')
	if (failed.length) throw new DevEnvError(`check: FAIL (${failed.length} of ${results.length}): ${summary}`)
	out(`check: ok: ${summary}`)
}

// ---------- commands ----------

const USAGE = `usage: ./dev-env <command>   (engine ${VERSION})
  install  install dependencies from the lockfile, then the generate steps
  env      give this worktree its port block, env file and database
  start    start the dev server in the background (log: .dev-env/server.log)
  ready    wait until the dev server's routes answer, failing at once on errors
  check    run the project's checks (lint, typecheck, tests)
  stop     stop the dev server this worktree started
  build    the gate: install, env, production build, production server ready, checks`

async function withWorktreeLock(p, fn) {
	const release = await holdLock(p.files.lock, DEFAULTS.lockWaitSec, 'this worktree\'s dev-env lock')
	try {
		return await fn()
	} finally {
		release()
	}
}

export async function main(argv, { root, out = console.log } = {}) {
	const [cmd, ...rest] = argv
	if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
		out(USAGE)
		return cmd ? 0 : 2
	}
	if (cmd === '--version' || cmd === 'version') {
		out(VERSION)
		return 0
	}
	if (rest.length) {
		out(`dev-env: ${cmd} takes no arguments\n${USAGE}`)
		return 2
	}
	try {
		const p = loadProject(root)
		switch (cmd) {
			case 'install':
				await withWorktreeLock(p, () => install(p, out))
				return 0
			case 'env':
				await withWorktreeLock(p, () => setupEnv(p, out))
				return 0
			case 'start': {
				const envState = requireEnvState(p)
				const { record } = await withWorktreeLock(p, () => startServer(p, 'dev', envState))
				out(`start: dev server pid ${record.pid} on ${record.url} (log .dev-env/server.log); run ./dev-env ready`)
				return 0
			}
			case 'ready': {
				requireEnvState(p)
				const { ms, url } = await waitReady(p, 'dev')
				out(`ready: ok, ${p.config.ready.routes.map((r) => r.path).join(' ')} on ${url} in ${secs(ms)}`)
				return 0
			}
			case 'check':
				await runChecks(p, requireEnvState(p), out)
				return 0
			case 'stop': {
				const how = await withWorktreeLock(p, () => stopServer(p, 'dev', p.config.stop.timeoutSec))
				out(`stop: ${how}`)
				return 0
			}
			case 'build':
				await withWorktreeLock(p, () => gate(p, out))
				return 0
			default:
				out(`dev-env: unknown command "${cmd}"\n${USAGE}`)
				return 2
		}
	} catch (error) {
		if (!(error instanceof DevEnvError)) throw error
		out(error.message.startsWith(`${cmd}:`) ? error.message : `${cmd}: FAIL, ${error.message}`)
		for (const l of error.detail) out(l)
		return error instanceof ConfigError ? 2 : 1
	}
}

async function gate(p, out) {
	if (!p.config.build) throw new ConfigError('dev-env.json has no "build" (run)')
	if (!p.config.prod) throw new ConfigError('dev-env.json has no "prod" server (run, url)')
	const started = now()
	await install(p, out)
	await setupEnv(p, out)
	const envState = requireEnvState(p)
	const env = baseEnv(envState.vars)
	const b = await runOrThrow(p, 'build', p.config.build, env)
	out(`build: production build ok in ${secs(b.ms)}`)
	const leftover = await stopServer(p, 'prod', p.config.stop.timeoutSec)
	if (leftover !== 'none recorded') out(`build: earlier production server ${leftover}`)
	const { record } = startServer(p, 'prod', envState)
	try {
		const { ms } = await waitReady(p, 'prod').catch((error) => {
			if (error instanceof DevEnvError) error.message = `production server: ${error.message}`
			throw error
		})
		out(`build: production server ready on ${record.url} in ${secs(ms)}`)
		await runChecks(p, envState, out)
	} finally {
		const how = await stopServer(p, 'prod', p.config.stop.timeoutSec)
		if (!how.startsWith('stopped')) out(`build: production server ${how}`)
	}
	out(`build: PASS in ${secs(now() - started)}`)
}

const invokedDirectly = (() => {
	try {
		return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
	} catch {
		return false
	}
})()

if (invokedDirectly) {
	onSignalCleanUp()
	const root = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)))
	main(process.argv.slice(2), { root }).then(
		(code) => process.exit(code),
		(error) => {
			console.error(`dev-env: internal error: ${error.stack ?? error}`)
			process.exit(70)
		},
	)
}
