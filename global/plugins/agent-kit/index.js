// agent-kit plugin for OpenCode: what must always happen, done by code instead of left to a model.
//   - package check: an install of a package that doesn't exist, is deprecated or has known
//     vulnerabilities is blocked with the reason
//   - web guard: shell commands that reach an outside web address are refused (the web helper reads the web)
//   - explore nudge: a long run of searches is stopped once and pointed at the explore helper
//   - build trigger: "build" or /build in a Plan chat starts the feature workflow from the approved plan
//   - push gate: git push / gh pr create run only after ./dev-env check and build pass and a
//     cheaper-tier reviewer finds nothing blocking
//   - done gate: a Build chat that changed files is checked before it goes idle (one continuation per turn)
//   - escalation gate: a "small fix" that grows past a threshold stops once for the owner's choice
// Dependency-free: node built-ins only. A hook's own failure never stops a prompt.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULTS = {
	featureWorkflow: 'feature',
	exploreThreshold: 12,
	escalationFiles: 12,
	reviewerAgent: 'reviewer',
	reviewerModel: null,
	checkTimeoutMs: 900_000,
	lookupTimeoutMs: 15_000,
	logFile: null,
}
const LOG_CAP = 2 * 1024 * 1024
const OUTPUT_CAP = 400_000
const QUOTE_LINES = 40
const DONE_GATE = 'The done gate ran ./dev-env check and ./dev-env build'

// ---------------------------------------------------------------- configuration and log

export function configPath(env = process.env) {
	return env.AGENT_KIT_PLUGIN_CONFIG?.trim() || path.join(env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'opencode', 'agent-kit', 'plugin.json')
}

export function loadConfig(env = process.env) {
	let own = {}
	try {
		own = JSON.parse(fs.readFileSync(configPath(env), 'utf8'))
	} catch {
		// No settings file: the defaults below apply (the push reviewer is then off, and logged).
	}
	return { ...DEFAULTS, ...own }
}

// OpenChamber starts its OpenCode with the address of its agent tool; its origin is the server.
export function openchamberUrl(config, env = process.env) {
	if (config.openchamberUrl) return String(config.openchamberUrl).replace(/\/+$/, '')
	try {
		return env.OPENCHAMBER_AGENT_TOOL_URL ? new URL(env.OPENCHAMBER_AGENT_TOOL_URL).origin : null
	} catch {
		return null
	}
}

function logger(config) {
	return (event, detail = {}) => {
		if (!config.logFile) return
		try {
			const size = fs.existsSync(config.logFile) ? fs.statSync(config.logFile).size : 0
			if (size > LOG_CAP) fs.renameSync(config.logFile, `${config.logFile}.1`)
			fs.mkdirSync(path.dirname(config.logFile), { recursive: true })
			fs.appendFileSync(config.logFile, `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`)
		} catch {
			// The log is best effort; it must never break a hook.
		}
	}
}

// ---------------------------------------------------------------- shell command parsing

// The command's simple parts, split on ; & | and newlines outside quotes (quotes kept as written).
export function commandParts(command) {
	const parts = []
	let current = ''
	let quote = null
	for (const ch of String(command ?? '')) {
		if (quote) {
			if (ch === quote) quote = null
		} else if (ch === '"' || ch === "'") quote = ch
		else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|') {
			parts.push(current)
			current = ''
			continue
		}
		current += ch
	}
	parts.push(current)
	return parts.map((p) => p.trim()).filter(Boolean)
}

const tokens = (part) => part.match(/"[^"]*"|'[^']*'|\S+/g)?.map((t) => t.replace(/^(['"])(.*)\1$/, '$2')) ?? []

// Package installs with explicit packages: [{ ecosystem: 'npm'|'PyPI', name, version }].
export function parseInstalls(command) {
	const found = []
	for (const part of commandParts(command)) {
		let t = tokens(part)
		while (t.length && /^\w+=/.test(t[0])) t = t.slice(1) // leading VAR=value assignments
		if (t[0] === 'sudo') t = t.slice(1)
		let ecosystem = null
		let args = []
		const [a, b, c] = t
		if (['npm', 'pnpm', 'yarn', 'bun'].includes(a) && ['install', 'i', 'add'].includes(b)) {
			if (a === 'yarn' && b !== 'add') continue
			ecosystem = 'npm'
			args = t.slice(2)
		} else if (['pip', 'pip3'].includes(a) && b === 'install') {
			ecosystem = 'PyPI'
			args = t.slice(2)
		} else if (/^python3?$/.test(a ?? '') && b === '-m' && c === 'pip' && t[3] === 'install') {
			ecosystem = 'PyPI'
			args = t.slice(4)
		} else if (a === 'uv' && (b === 'add' || (b === 'pip' && c === 'install'))) {
			ecosystem = 'PyPI'
			args = t.slice(b === 'add' ? 2 : 3)
		}
		if (!ecosystem) continue
		for (let i = 0; i < args.length; i++) {
			const x = args[i]
			if (x.startsWith('-')) {
				// Options that take a value: skip it too.
				if (/^(-r|--requirement|-c|--constraint|-e|--editable|--prefix|--registry|--index-url|-i|--extra-index-url|--target|-t|--filter|-w|--workspace|--cwd)$/.test(x)) i++
				continue
			}
			const spec = parseSpec(ecosystem, x)
			if (spec) found.push(spec)
		}
	}
	return found
}

function parseSpec(ecosystem, raw) {
	if (/^(\.|\/|~|file:|link:|workspace:|git\+|git:|github:|https?:|npm:)/.test(raw) || raw.includes('://') || /\.(tgz|tar\.gz|whl|zip)$/.test(raw)) return null
	if (ecosystem === 'npm') {
		const m = raw.match(/^(@[^/@\s]+\/[^@\s]+|[^@\s]+)(?:@(.+))?$/)
		if (!m || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(m[1])) return null
		return { ecosystem, name: m[1], version: m[2] ?? null }
	}
	const m = raw.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:(==|>=|<=|~=|!=|>|<)\s*([^,;\s]+))?/)
	if (!m) return null
	return { ecosystem, name: m[1], version: m[2] === '==' ? m[3] : null }
}

const LOCAL_HOST = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i

// Programs that can fetch a URL given on their command line, directly or as an interpreter.
const NETWORK_PROGRAM = /^(curl|wget|https?|xh|aria2c|lynx|w3m|e?links|nc|ncat|netcat|telnet|s?ftp|lftp|python[\d.]*|node|deno|bun|bunx|npx|pnpx|ruby|perl|php)$/

// Outside web hosts a shell command reaches: URLs in a part that runs a network program (also
// behind a wrapper such as timeout or xargs). A URL only mentioned (echo, grep, a commit message,
// a heredoc) reaches nothing. git and gh talk to code hosting, not the web.
export function externalHosts(command) {
	const hosts = []
	for (const part of commandParts(command)) {
		if (!tokens(part).some((t) => NETWORK_PROGRAM.test(path.basename(t)))) continue
		for (const m of part.matchAll(/\bhttps?:\/\/(\[[^\]]+\]|[^\s/:'"`)?#]+)/gi)) {
			const host = m[1].toLowerCase()
			if (!LOCAL_HOST.test(host)) hosts.push(host)
		}
	}
	return [...new Set(hosts)]
}

const READ_ONLY_SHELL = /^(cd\s+\S+\s*(&&|;)\s*)?(rg|grep|find|ls|cat|head|tail|wc)\b|^(cd\s+\S+\s*(&&|;)\s*)?sed\s+-n\b/

export function isSearch(tool, input) {
	if (tool === 'grep' || tool === 'glob' || tool === 'read') return true
	return tool === 'shell' && READ_ONLY_SHELL.test(String(input?.command ?? '').trim())
}

export function pushIntent(command) {
	const parts = commandParts(command)
	const push = parts.find((p) => /^git(\s+-C\s+\S+)?\s+push\b/.test(p))
	const pr = parts.some((p) => /^gh\s+pr\s+create\b/.test(p))
	if (!push && !pr) return null
	const skipsHooks = !!push && tokens(push).some((t) => t === '--no-verify' || t === '-n')
	return { push: !!push, pr, skipsHooks }
}

export const isBuildWord = (text) => String(text ?? '').trim() === 'build'

// ---------------------------------------------------------------- plans in a Plan chat

const messageText = (m) => (typeof m?.text === 'string' ? m.text : Array.isArray(m?.content) ? m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('\n') : '')

function section(text, heading) {
	const m = text.match(new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'))
	return m ? m[1].trim() : null
}

// The latest plan and the owner's request, or the reason building can't start.
export function findPlan(messages) {
	const list = Array.isArray(messages) ? messages : []
	const goal = messageText(list.find((m) => m?.type === 'user')).trim()
	const plan = [...list].reverse().find((m) => m?.type === 'assistant' && /^## Need\b/m.test(messageText(m)) && /^## Acceptance checks\b/m.test(messageText(m)) && /^## Steps\b/m.test(messageText(m)))
	if (!plan) return { error: 'there is no plan yet: the latest plan needs the headings "## Need", "## Acceptance checks" and "## Steps"' }
	const text = messageText(plan).slice(messageText(plan).search(/^## Need\b/m)).trim()
	const open = section(text, 'Open questions')
	if (open && !/^(none|-?\s*none\.?|n\/a)$/i.test(open)) return { error: 'the plan still has open questions; answer them first' }
	if (!goal) return { error: "the owner's request could not be found in this chat" }
	return { goal, plan: text, hash: crypto.createHash('sha256').update(text).digest('hex') }
}

// ---------------------------------------------------------------- the escalation gate's signals

const MANIFESTS = /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|Gemfile|go\.mod|Cargo\.toml)$/
const MIGRATION = /(^|\/)migrations?\/|(^|\/)schema\.prisma$|\.sql$/
const ROUTE = /\/(routes|pages)\/|(^|\/)app\/(.+\/)?(page|route)\.[jt]sx?$/

export function editedPaths(tool, input) {
	if (tool === 'edit' || tool === 'write') return [input?.path ?? input?.filePath].filter(Boolean)
	if (tool === 'patch' || tool === 'apply_patch') {
		const text = String(input?.patch ?? input?.patchText ?? input?.input ?? '')
		return [...text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim())
	}
	return []
}

export function growthSignal(file, isNew) {
	if (MANIFESTS.test(file)) return `a dependency change (${path.basename(file)})`
	if (isNew && MIGRATION.test(file)) return `a new migration or schema file (${file})`
	if (isNew && ROUTE.test(file)) return `a new route (${file})`
	return null
}

// ---------------------------------------------------------------- running commands

export function runCommand(command, { cwd, timeoutMs }) {
	return new Promise((resolve) => {
		const child = spawn('bash', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
		let output = ''
		const add = (d) => {
			output += d
			if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP)
		}
		child.stdout.on('data', add)
		child.stderr.on('data', add)
		let timedOut = false
		const timer = setTimeout(() => {
			timedOut = true
			try {
				process.kill(-child.pid, 'SIGKILL')
			} catch {
				// Already gone.
			}
		}, timeoutMs)
		child.on('error', (e) => {
			clearTimeout(timer)
			resolve({ code: 127, output: e.message, timedOut })
		})
		child.on('close', (code) => {
			clearTimeout(timer)
			resolve({ code: timedOut ? 124 : code, output, timedOut })
		})
	})
}

const lastLines = (text, n = QUOTE_LINES) => String(text).trimEnd().split('\n').slice(-n).join('\n')

// ---------------------------------------------------------------- the plugin

export function createAgentKit({ ctx, env = process.env, fetchImpl = globalThis.fetch, run = runCommand, config: fixedConfig = null }) {
	const config = () => fixedConfig ?? loadConfig(env)
	const log = (event, detail) => logger(config())(event, detail)
	const searches = new Map() // sessionID -> consecutive search calls
	const growth = new Map() // sessionID -> { files:Set, fired, lifted, reason }
	const turns = new Map() // sessionID -> { continued }
	const green = new Set() // `${dir}\n${head}\n${clean}` known to pass the checks (and the review)
	const builds = new Map() // `${sessionID}\n${planHash}` -> runId

	const unwrap = (r) => r?.data ?? r
	async function sessionInfo(sessionID) {
		return unwrap(await ctx.session.get({ sessionID }))
	}
	async function messages(sessionID) {
		const r = unwrap(await ctx.session.context({ sessionID }))
		return Array.isArray(r) ? r : (r?.messages ?? [])
	}

	// ---- package check
	async function lookup(url, init = {}) {
		const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(config().lookupTimeoutMs) })
		return { status: res.status, body: res.status === 200 ? await res.json() : null }
	}
	async function checkPackage({ ecosystem, name, version }) {
		const label = `${name}${version ? `@${version}` : ''}`
		try {
			let resolved = version
			if (ecosystem === 'npm') {
				const r = await lookup(`https://registry.npmjs.org/${name.replace('/', '%2F')}`)
				if (r.status === 404) return `${name} does not exist on npm: possibly a made-up name. Check the spelling, or ask the owner.`
				if (r.status !== 200) return `could not check ${label} on npm (HTTP ${r.status}). Retry, or ask the owner.`
				resolved = version && r.body.versions?.[version] ? version : (r.body['dist-tags']?.[version ?? 'latest'] ?? r.body['dist-tags']?.latest)
				const dep = r.body.versions?.[resolved]?.deprecated
				if (dep) return `${name}@${resolved} is deprecated: ${String(dep).slice(0, 300)}`
			} else {
				const r = await lookup(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`)
				if (r.status === 404) return `${name} does not exist on PyPI: possibly a made-up name. Check the spelling, or ask the owner.`
				if (r.status !== 200) return `could not check ${label} on PyPI (HTTP ${r.status}). Retry, or ask the owner.`
				resolved = version ?? r.body.info?.version
				if ((r.body.releases?.[resolved] ?? []).some((f) => f.yanked)) return `${name} ${resolved} was yanked from PyPI: ${r.body.releases[resolved].find((f) => f.yanked)?.yanked_reason ?? 'no reason given'}`
			}
			const osv = await lookup('https://api.osv.dev/v1/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ package: { name, ecosystem }, ...(resolved ? { version: resolved } : {}) }) })
			if (osv.status !== 200) return `could not check ${label} for known vulnerabilities (OSV HTTP ${osv.status}). Retry, or ask the owner.`
			const vulns = osv.body?.vulns ?? []
			if (vulns.length) return `${name}${resolved ? `@${resolved}` : ''} has known vulnerabilities: ${vulns.slice(0, 5).map((v) => `${v.id}${v.summary ? ` (${v.summary})` : ''}`).join('; ')}${vulns.length > 5 ? ` and ${vulns.length - 5} more` : ''}. Pick a fixed version, or ask the owner.`
			return null
		} catch (err) {
			return `agent-kit could not check ${label}: ${err.message}. Retry, or ask the owner.`
		}
	}

	// ---- checks and the push reviewer
	async function treeKey(dir) {
		const head = await run('git rev-parse HEAD', { cwd: dir, timeoutMs: 15_000 })
		const status = await run('git status --porcelain', { cwd: dir, timeoutMs: 15_000 })
		if (head.code !== 0) return null
		return `${dir}\n${head.output.trim()}\n${status.output.trim() === '' ? 'clean' : crypto.createHash('sha256').update(status.output).digest('hex')}`
	}
	async function runChecks(dir) {
		const r = await run('./dev-env check && ./dev-env build', { cwd: dir, timeoutMs: config().checkTimeoutMs })
		if (r.code === 0) return null
		return r.timedOut ? `./dev-env check and build did not finish within ${config().checkTimeoutMs / 60_000} minutes` : `./dev-env check and build failed (exit ${r.code}):\n${lastLines(r.output)}`
	}
	const modelRef = (ref) => {
		const m = String(ref).match(/^([^/]+)\/([^#]+)(?:#(.+))?$/)
		return m ? { providerID: m[1], id: m[2], ...(m[3] ? { variant: m[3] } : {}) } : null
	}
	async function reviewBeforePush(dir) {
		const cfg = config()
		const model = cfg.reviewerModel && modelRef(cfg.reviewerModel)
		if (!model) {
			log('push-review-skipped', { dir, reason: 'no reviewerModel in plugin.json' })
			return null
		}
		const created = unwrap(await ctx.session.create({ title: 'agent-kit review before push', agent: cfg.reviewerAgent, model, location: { directory: dir } }))
		const sessionID = created?.id
		if (!sessionID) return 'the review before the push could not start a session'
		await ctx.session.prompt({
			sessionID,
			text: 'Review the change about to be pushed: `git diff $(git merge-base HEAD @{upstream} 2>/dev/null || git merge-base HEAD origin/HEAD)...HEAD` in your working directory, against what the commit messages and any plan in the repository say it is for. Blocking means a real defect: wrong behaviour, a security or privacy hole, a test that does not test the change. Answer with ONLY one JSON object: {"blocking":[{"file":"","issue":"","evidence":""}],"notes":[]}',
		})
		let timer
		try {
			await Promise.race([ctx.session.wait({ sessionID }), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${cfg.checkTimeoutMs / 60_000} minutes`)), cfg.checkTimeoutMs)))])
		} finally {
			clearTimeout(timer)
		}
		const reply = [...(await messages(sessionID))].reverse().find((m) => m?.type === 'assistant')
		const text = messageText(reply)
		let verdict = null
		try {
			verdict = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
		} catch {
			return `the review before the push gave no usable answer (session ${sessionID})`
		}
		const blocking = Array.isArray(verdict?.blocking) ? verdict.blocking : null
		if (!blocking) return `the review before the push gave no usable answer (session ${sessionID})`
		if (!blocking.length) return null
		return `the review before the push found blocking problems (session ${sessionID}):\n${blocking.map((b) => `- ${b.file ?? '-'}: ${b.issue ?? ''} (${b.evidence ?? 'no evidence'})`).join('\n')}`
	}

	// ---- the build trigger
	async function startBuild(sessionID) {
		const info = await sessionInfo(sessionID)
		if (info?.agent !== 'plan') return { error: 'building starts from a Plan chat (this chat uses another agent)' }
		const base = openchamberUrl(config(), env)
		if (!base) return { error: 'this chat is not running under OpenChamber, so the feature workflow cannot start here' }
		const found = findPlan(await messages(sessionID))
		if (found.error) return found
		const key = `build/${sessionID}/${found.hash}`
		const stored = builds.get(key) ?? (await Promise.resolve(ctx.storage?.get?.(key)).catch(() => null))
		if (typeof stored === 'string' && stored) return { runId: stored, again: true }
		const res = await fetchImpl(`${base}/api/openchamber/workflows/start`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ directory: info.location?.directory, name: config().featureWorkflow, sessionId: sessionID, args: { goal: found.goal, plan: found.plan } }),
			signal: AbortSignal.timeout(20_000),
		})
		const body = await res.text()
		if (!res.ok) return { error: `OpenChamber refused to start the workflow (HTTP ${res.status}: ${body.slice(0, 300)})` }
		const runId = JSON.parse(body).runId
		builds.set(key, runId)
		await Promise.resolve(ctx.storage?.set?.(key, runId)).catch((err) => log('build-storage-error', { error: err.message }))
		log('build-started', { sessionID, runId })
		return { runId }
	}
	const buildReply = (r) =>
		r.error ? `Building could not start: ${r.error}. Tell the owner this in one line, and do nothing else.` : r.again ? `The owner said build. The feature workflow for this plan is already running as ${r.runId}; tell the owner that in one line, and do nothing else.` : `The owner said build. The feature workflow started as ${r.runId}. Reply with one short line confirming that building has started, and do nothing else.`

	// ---- hooks
	async function onPrompt(event) {
		try {
			const { sessionID } = event
			const text = event.prompt?.text ?? ''
			// The done gate's own continuation must not reset its one-extra-turn limit.
			if (!text.startsWith(DONE_GATE)) turns.set(sessionID, { continued: false })
			if (/\bkeep going\b/i.test(text) && growth.get(sessionID)?.fired) growth.get(sessionID).lifted = true
			if (isBuildWord(text)) {
				const info = await sessionInfo(sessionID)
				if (info?.agent === 'plan') event.prompt.text = buildReply(await startBuild(sessionID))
			}
		} catch (err) {
			log('prompt-hook-error', { error: err.message })
		}
	}

	async function onBuildCommand({ sessionID }) {
		let reply
		try {
			reply = buildReply(await startBuild(sessionID))
		} catch (err) {
			reply = buildReply({ error: `agent-kit failed: ${err.message}` })
		}
		await ctx.session.prompt({ sessionID, text: reply })
	}

	async function beforeTool(event) {
		const { tool, input, sessionID, agent } = event
		const command = tool === 'shell' ? String(input?.command ?? '') : ''

		// Explore nudge
		if (!['explore', 'web', 'general'].includes(agent)) {
			if (isSearch(tool, input)) {
				const n = (searches.get(sessionID) ?? 0) + 1
				if (n >= config().exploreThreshold) {
					searches.set(sessionID, 0)
					log('explore-nudge', { sessionID, n })
					throw new Error(`This hunt has run ${n} searches in a row. Hand the rest to the \`explore\` subagent with one complete question (it answers with file:line), or finish if one more lookup settles it.`)
				}
				searches.set(sessionID, n)
			} else searches.set(sessionID, 0)
		}

		if (command) {
			const hosts = externalHosts(command)
			if (hosts.length) throw new Error(`Outside web addresses go through the \`web\` helper: ask the web subagent for what you need from ${hosts.join(', ')}. Local addresses are fine.`)
			const installs = parseInstalls(command)
			if (installs.length) {
				const problems = (await Promise.all(installs.map(checkPackage))).filter(Boolean)
				if (problems.length) {
					log('package-blocked', { sessionID, problems })
					throw new Error(`Install blocked by agent-kit's package check:\n${problems.map((p) => `- ${p}`).join('\n')}`)
				}
			}
			const push = pushIntent(command)
			if (push) await pushGate(event, push)
		}

		if (agent === 'build') await escalationGate(event, command)
	}

	// The directory a tool call works in: its workdir, else the session's, else the plugin's.
	async function sessionDir(event) {
		if (event.input?.workdir) return event.input.workdir
		const info = await sessionInfo(event.sessionID).catch((err) => log('session-lookup-error', { error: err.message }))
		return info?.location?.directory || ctx.location?.directory
	}

	async function pushGate(event, push) {
		if (push.skipsHooks) throw new Error('Pushing with --no-verify is blocked: the checks must run. Push without it.')
		const dir = await sessionDir(event)
		if (!dir || !fs.existsSync(path.join(dir, 'dev-env'))) return
		const key = await treeKey(dir)
		if (key && green.has(key)) return
		const failed = await runChecks(dir)
		if (failed) {
			log('push-blocked', { dir, reason: 'checks' })
			throw new Error(`Push blocked: ${failed}\nFix the cause, commit, and push again.`)
		}
		const blocking = await reviewBeforePush(dir).catch((err) => `the review before the push failed: ${err.message}`)
		if (blocking) {
			log('push-blocked', { dir, reason: 'review' })
			throw new Error(`Push blocked: ${blocking}\nFix these, commit, and push again.`)
		}
		if (key) green.add(key)
	}

	async function escalationGate(event, command) {
		const { sessionID, tool, input } = event
		const g = growth.get(sessionID) ?? { files: new Set(), fired: false, lifted: false, reason: '' }
		growth.set(sessionID, g)
		if (g.lifted) return
		if (g.fired) throw new Error(`This has grown past a small fix (${g.reason}). Wait for the owner: the Plan agent, or "keep going".`)
		const signals = []
		if (command && parseInstalls(command).length) signals.push('a new dependency')
		const edited = editedPaths(tool, input)
		const dir = edited.length ? ((await sessionDir(event)) ?? '') : ''
		for (const file of edited) {
			const abs = path.isAbsolute(file) ? file : path.join(dir, file)
			const isNew = tool === 'write' ? !fs.existsSync(abs) : /\*\*\* Add File:/.test(String(input?.patch ?? input?.patchText ?? ''))
			g.files.add(abs)
			const s = growthSignal(path.relative(dir, abs) || file, isNew)
			if (s) signals.push(s)
		}
		if (g.files.size >= config().escalationFiles) signals.push(`${g.files.size} files changed`)
		if (!signals.length) return
		g.fired = true
		g.reason = signals.join(', ')
		log('escalation', { sessionID, reason: g.reason })
		throw new Error(`This has grown past a small fix (${g.reason}). Tell the owner in one line and ask: switch to the Plan agent for a planned feature, or say "keep going".`)
	}

	async function onIdle(event) {
		try {
			const { sessionID, background } = event
			if (background?.length) return
			const turn = turns.get(sessionID) ?? { continued: false }
			if (turn.continued) return
			const info = await sessionInfo(sessionID)
			if (info?.agent !== 'build' || info?.parentID) return
			const dir = info.location?.directory
			if (!dir || !fs.existsSync(path.join(dir, 'dev-env'))) return
			const key = await treeKey(dir)
			if (!key || green.has(key)) return
			const failed = await runChecks(dir)
			if (!failed) {
				green.add(key)
				return
			}
			turns.set(sessionID, { continued: true })
			log('done-gate', { sessionID, dir })
			await ctx.session.synthetic({ sessionID, text: `${DONE_GATE} and they failed:\n${lastLines(failed)}\nFix this before you finish, or tell the owner what blocks you.` })
		} catch (err) {
			log('idle-hook-error', { error: err.message })
		}
	}

	return { onPrompt, onBuildCommand, beforeTool, onIdle, startBuild }
}

export default {
	id: 'agent-kit',
	async setup(ctx) {
		const kit = createAgentKit({ ctx })
		await ctx.session.hook('prompt', kit.onPrompt)
		await ctx.session.hook('experimental.idle', kit.onIdle)
		await ctx.tool.hook('execute.before', kit.beforeTool)
		await ctx.command.transform((editor) => {
			editor.add({ name: 'build', description: 'Build the approved plan of this Plan chat with the feature workflow', execute: kit.onBuildCommand })
		})
	},
}
