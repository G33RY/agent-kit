// agent-kit plugin for OpenCode: what must always happen, done by code instead of left to a model.
//   - package check: an install of a package that doesn't exist, is deprecated or has known
//     vulnerabilities is blocked with the reason
//   - web guard: shell commands that reach an outside web address are refused (the web helper reads the web)
//   - explore nudge: a long run of searches is stopped once and pointed at the explore helper
//   - shell guards: force pushes, rm -rf of .git or outside the worktree (unless the owner named that path), secret files, publishing,
//     deploys to production and git config that runs commands are refused for every agent; agents
//     that may not edit cannot change files through the shell either
//   - push gate: git push / gh pr create run only after `project-checks gate` passes (no model call)
//   - done gate: a Build chat that changed files is checked before it goes idle (one continuation
//     per turn), and stops a stuck loop by sending the agent to the owner
//   - owner's words: a Plan chat's plan that misses an exact value from the owner's request is
//     sent back once to add it
//   - escalation gate: a "small fix" that grows past a threshold stops once, unless the chat carries out a plan the owner approved; it never silences the status report
//     for the owner's choice
// Dependency-free: node built-ins only. A hook's own failure never stops a prompt; the shell
// guards fail closed.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULTS = {
	projectChecks: null,
	exploreThreshold: 12,
	escalationFiles: 12,
	checkTimeoutMs: 900_000,
	lookupTimeoutMs: 15_000,
	logFile: null,
}
const LOG_CAP = 2 * 1024 * 1024
const OUTPUT_CAP = 400_000
const QUOTE_LINES = 40
// Every message the plugin itself adds to a chat starts with this, so it is never taken for the owner's.
const KIT = '[agent-kit]'
// Tools that tell the owner where the chat stands; no gate may silence them.
const OWNER_STATUS_TOOLS = new Set(['openchamber_report', 'question'])
const STUCK_REPEATS = 3

// ---------------------------------------------------------------- configuration and log

// OpenCode's config directory in OpenCode's order, as bin/opencode-config.mjs (installed apart from
// this plugin, so not importable here); a test holds the two to the same answer.
export function opencodeConfigDir(env = process.env) {
	return env.OPENCODE_CONFIG_DIR?.trim() || path.join(env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'opencode')
}

export function configPath(env = process.env) {
	return env.AGENT_KIT_PLUGIN_CONFIG?.trim() || path.join(opencodeConfigDir(env), 'agent-kit', 'plugin.json')
}

export function loadConfig(env = process.env) {
	let own = {}
	try {
		own = JSON.parse(fs.readFileSync(configPath(env), 'utf8'))
	} catch {
		// No settings file: the defaults below apply (without projectChecks nothing is checked, and that is logged).
	}
	return { ...DEFAULTS, ...own }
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
// The & of a redirection (2>&1, >&2, &>file) is part of its command, not a separator.
export function commandParts(command) {
	const parts = []
	let current = ''
	let quote = null
	const text = String(command ?? '')
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		const redirection = ch === '&' && (/[<>]$/.test(current) || text[i + 1] === '>')
		if (quote) {
			if (ch === quote) quote = null
		} else if (ch === '"' || ch === "'") quote = ch
		else if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && !redirection)) {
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
	const dir = push?.match(/^git\s+-C\s+(\S+)/)?.[1]?.replace(/^(['"])(.*)\1$/, '$2') ?? null
	return { push: !!push, pr, skipsHooks, dir }
}

// ---------------------------------------------------------------- plans in a Plan chat

const messageText = (m) => (typeof m?.text === 'string' ? m.text : Array.isArray(m?.content) ? m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('\n') : '')

function section(text, heading) {
	const m = text.match(new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'))
	return m ? m[1].trim() : null
}

// The latest plan and the owner's request, or the reason building can't start.
const isPlanMessage = (m) => m?.type === 'assistant' && ['Need', 'Acceptance checks', 'Steps'].every((h) => new RegExp(`^## ${h}\\b`, 'm').test(messageText(m)))

export function findPlan(messages) {
	const list = Array.isArray(messages) ? messages : []
	const goal = messageText(list.find((m) => m?.type === 'user')).trim()
	const plan = [...list].reverse().find(isPlanMessage)
	if (!plan) return { error: 'there is no plan yet: the latest plan needs the headings "## Need", "## Acceptance checks" and "## Steps"' }
	const text = messageText(plan).slice(messageText(plan).search(/^## Need\b/m)).trim()
	const open = section(text, 'Open questions')
	if (open && !/^(none|-?\s*none\.?|n\/a)$/i.test(open)) return { error: 'the plan still has open questions; answer them first' }
	if (!goal) return { error: "the owner's request could not be found in this chat" }
	return { goal, plan: text, hash: crypto.createHash('sha256').update(text).digest('hex') }
}

// ---------------------------------------------------------------- the owner's approval
// The one place that decides what the owner said and approved. Only the owner's own messages and
// their answers on question cards count; agent text never does, nor the kit's own messages.

// What the owner said in a chat, in order: { at, kind: 'message', text } for their messages and
// { at, kind: 'card', question, choice } for each question they answered on a card.
export function ownerAnswers(messages) {
	const out = []
	;(Array.isArray(messages) ? messages : []).forEach((m, at) => {
		if (m?.type === 'user') {
			const text = messageText(m)
			if (!text.trim().toLowerCase().startsWith(KIT.toLowerCase())) out.push({ at, kind: 'message', text })
		}
		if (m?.type !== 'assistant' || !Array.isArray(m.content)) return
		for (const c of m.content) {
			if (c?.type !== 'tool' || c.name !== 'question' || c.state?.status !== 'completed') continue
			const answers = c.state?.metadata?.answers ?? []
			const questions = c.state?.input?.questions ?? []
			answers.forEach((chosen, i) => {
				if (Array.isArray(chosen) && chosen.length) out.push({ at, kind: 'card', question: `${questions[i]?.header ?? ''}\n${questions[i]?.question ?? ''}`, choice: chosen.join('\n') })
			})
		}
	})
	return out
}

// The owner's go-ahead on a message: its first line is "build", or it says "keep going" or "doit".
export function isOwnerApproval(text) {
	const first = String(text ?? '').trim().split('\n')[0].toLowerCase()
	if (first.startsWith(KIT.toLowerCase())) return false
	const words = first.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim()
	return words === 'build' || /\b(keep going|doit)\b/.test(words)
}

// A settled plan the owner approved after it was written: a go-ahead message or any card answer.
export function approvedPlan(messages) {
	const list = Array.isArray(messages) ? messages : []
	if (findPlan(list).error) return false
	const at = list.findLastIndex(isPlanMessage)
	return ownerAnswers(list).some((a) => a.at > at && (a.kind === 'card' || isOwnerApproval(a.text)))
}

const YES = '(ok(ay)?|yes|yep|sure|go ahead|delete|remove|approve|allow)'
const SAYS_YES = new RegExp(`\\b${YES}\\b`, 'i')
const STARTS_YES = new RegExp(`^\\s*${YES}\\b`, 'i')
const SAYS_NO = /\b(no|not|don'?t|do not|never|keep)\b/i
const NAMED_PATH = /(?<![\w/~.-])(~(?=\/|$)|\/)[^\s"'`,;()]*/g

// The paths the owner allowed deleting, one entry per OK: their message saying yes and naming the
// path, or their yes on a card whose question names it. A wildcard or a variable names no path.
export function ownerDeleteApprovals(messages) {
	const approvals = []
	for (const a of ownerAnswers(messages)) {
		const yes = a.kind === 'message' ? SAYS_YES.test(a.text) && !SAYS_NO.test(a.text) : STARTS_YES.test(a.choice) && !SAYS_NO.test(a.choice)
		if (!yes) continue
		const text = a.kind === 'message' ? a.text : `${a.question}\n${a.choice}`
		for (const [raw] of text.matchAll(NAMED_PATH)) {
			const named = raw.replace(/[.:!?]+$/, '')
			if (!named || /[*?[\]{}$`]/.test(named)) continue
			approvals.push({ key: `${a.at}:${named}`, path: path.resolve(expandHome(named)) })
		}
	}
	return approvals
}

const QUOTED = [/"([^"\n]+)"/g, /“([^”\n]+)”/g, /(?<!\w)'([^'\n]+)'(?!\w)/g, /(?<!\w)‘([^’\n]+)’(?!\w)/g, /`([^`\n]+)`/g]
const UNIT = 'px|pt|em|rem|vh|vw|ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?|days?|weeks?|months?|years?|b|bytes?|kb|mb|gb|tb|kib|mib|gib|mm|cm|m|km|g|kg|fps|hz|dpi|chars?|characters?'
const MEASURE = new RegExp(`(?<![\\w.])\\d+(?:[.,]\\d+)?(?:\\s?%|\\s?(?:${UNIT})\\b)`, 'gi')

// The exact values in the owner's words, in the order written: text in "double quotes",
// 'single quotes' or `backticks`, and numbers with a unit or %. An apostrophe (don't) is no quote.
export function ownerValues(text) {
	const found = []
	for (const pattern of QUOTED) for (const m of String(text ?? '').matchAll(pattern)) found.push({ at: m.index, value: m[1].trim() })
	for (const m of String(text ?? '').matchAll(MEASURE)) found.push({ at: m.index, value: m[0] })
	return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.value).filter(Boolean))]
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

// ---------------------------------------------------------------- shell guards

// Agents that read and judge but may not change files.
export const NO_EDIT_AGENTS = new Set(['planner', 'plan-reviewer', 'reviewer', 'usability-reviewer', 'designer', 'plan'])

const MAX_NESTED = 50
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'nohup', 'time', 'nice', 'exec'])
const SHELLS = /^(ba|z|da|k)?sh$/
const DEVICES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/
const RISKY_GIT_CONFIG = /^(core\.hookspath|core\.fsmonitor|core\.sshcommand|credential\..*helper|filter\..+)$/i
const GIT_CONFIG_READS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l', 'get', 'list'])
const GIT_CHANGES = new Set(['commit', 'checkout', 'switch', 'reset', 'stash', 'restore', 'merge', 'rebase', 'cherry-pick', 'apply', 'am'])

// A file whose contents are secret: .env and .env.* (but not .example/.sample/.template), SSH keys,
// *.pem, credentials.json, secrets.yml/.yaml.
export function isSecretFile(file) {
	const base = path.basename(String(file))
	if (/^\.env(\..+)?$/.test(base)) return !/\.(example|sample|template)$/i.test(base)
	return /^(id_rsa|id_ed25519|credentials\.json|secrets\.ya?ml)$/.test(base) || /\.pem$/i.test(base)
}

// The program and its arguments, past VAR=value assignments and wrappers (sudo, env, timeout, xargs).
function programTokens(part) {
	let t = tokens(part)
	for (let round = 0; round < 10; round++) {
		while (t.length && /^[A-Za-z_]\w*=/.test(t[0])) t = t.slice(1)
		const name = path.basename(t[0] ?? '')
		if (WRAPPERS.has(name)) t = t.slice(1)
		else if (name === 'env') {
			t = t.slice(1)
			while (t[0]?.startsWith('-')) t = t.slice(1)
		} else if (name === 'timeout') {
			t = t.slice(1)
			while (t[0]?.startsWith('-')) t = t.slice(1)
			t = t.slice(1) // the duration
		} else if (name === 'xargs') {
			t = t.slice(1)
			while (t[0]?.startsWith('-')) t = t.slice(/^-[nILPsdE]$/.test(t[0]) ? 2 : 1)
		} else break
	}
	return t.length ? [path.basename(t[0]), ...t.slice(1)] : []
}

// Every simple command a shell line runs, also inside $(...), `...`, sh -c "..." and eval.
export function shellSegments(command) {
	const segments = []
	const queue = [String(command ?? '')]
	for (let n = 0; queue.length; n++) {
		if (n >= MAX_NESTED) throw new Error('the command nests too many commands to check')
		const text = queue.shift()
		for (const m of text.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) queue.push(m[1] ?? m[2])
		for (const part of commandParts(text)) {
			segments.push(part)
			const t = programTokens(part)
			const c = t.findIndex((x, i) => i > 0 && /^-\w*c$/.test(x))
			if (SHELLS.test(t[0] ?? '') && c > 0 && t[c + 1]) queue.push(t[c + 1])
			if (t[0] === 'eval') queue.push(t.slice(1).join(' '))
		}
	}
	return segments
}

// Files a simple command writes with > or >> (not 2>&1, >&2 or /dev/null).
export function redirectTargets(part) {
	const targets = []
	let quote = null
	for (let i = 0; i < part.length; i++) {
		const ch = part[i]
		if (quote) {
			if (ch === quote) quote = null
			continue
		}
		if (ch === '"' || ch === "'") {
			quote = ch
			continue
		}
		if (ch !== '>' || part[i - 1] === '<') continue
		let j = i + 1
		if (part[j] === '>' || part[j] === '|') j++
		while (part[j] === ' ') j++
		if (part[j] === '&' && /[\d-]/.test(part[j + 1] ?? '')) continue
		if (part[j] === '&') j++
		if (part[j] === '(') continue
		const word = part.slice(j).match(/^("[^"]*"|'[^']*'|[^\s;|&<>]+)/)?.[1]
		i = j
		if (!word) continue
		const target = word.replace(/^(['"])(.*)\1$/, '$2')
		if (!DEVICES.test(target)) targets.push(target)
	}
	return targets
}

const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)
const isInside = (target, root) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)

function realRoots(root) {
	const roots = [path.resolve(root)]
	try {
		roots.push(fs.realpathSync(root))
	} catch {
		// The worktree may not exist on this machine (a remote location): the lexical path stands alone.
	}
	return roots
}

function gitParts(t) {
	const configs = []
	let dir = null
	let i = 1
	while (i < t.length && t[i].startsWith('-')) {
		const x = t[i]
		if (x === '-C') dir = t[i + 1] ?? null
		if (x === '-c') configs.push(t[i + 1] ?? '')
		if (x === '--config-env') configs.push(t[i + 1] ?? '')
		if (x.startsWith('--config-env=')) configs.push(x.slice('--config-env='.length))
		i += ['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace', '--exec-path'].includes(x) ? 2 : 1
	}
	return { dir, configs: configs.map((c) => c.split('=')[0]), sub: t[i], args: t.slice(i + 1) }
}

const refuse = (what, instead) => `${what}. Instead, ${instead}`
const ASK = 'ask the owner'
const ASK_TO_DELETE = (target) => `ask the owner on a question card that names the exact path (${target}); their OK allows that one delete`

// Never deleted, even with the owner's OK: /, the home folder, OpenCode's config folder, or
// anything outside the home folder.
function neverDeleted(abs) {
	const home = path.resolve(os.homedir())
	const configs = [path.join(home, '.config', 'opencode'), opencodeConfigDir()].map((p) => path.resolve(p))
	return abs === path.sep || abs === home || configs.includes(abs) || !isInside(abs, home)
}

// Why agent-kit refuses this shell command for any agent, or null. `root` is the session's worktree
// (null when unknown) and `cwd` the directory the command starts in. `allowDelete(path)` says
// whether the owner allowed deleting that exact path outside the worktree.
export function shellGuard(command, { root, cwd, allowDelete = () => false }) {
	const roots = root ? realRoots(root) : []
	let here = cwd ?? root ?? null
	const where = (p) => {
		if (/[$`{]/.test(p) || /^~[^/]/.test(p)) return null
		const expanded = expandHome(p)
		if (path.isAbsolute(expanded)) return path.resolve(expanded)
		return here ? path.resolve(here, expanded) : null
	}
	const insideWorktree = (abs) => roots.some((r) => isInside(abs, r))
	for (const part of shellSegments(command)) {
		const t = programTokens(part)
		const program = t[0] ?? ''
		if (program === 'cd') {
			here = t[1] ? where(t[1]) : os.homedir()
			continue
		}

		// Secret files: read or written by any program; echo and printf only through a redirection.
		const sources = program === 'echo' || program === 'printf' ? [] : t.slice(1).flatMap((x) => x.split('='))
		let named = [...sources, ...redirectTargets(part)]
		if (program === 'cp') {
			const files = t.slice(1).filter((x) => !x.startsWith('-'))
			const dest = files.at(-1)
			if (dest && /^\.env/.test(path.basename(dest)) && files.slice(0, -1).every((f) => !isSecretFile(f))) named = named.filter((x) => x !== dest)
		}
		const secret = named.find(isSecretFile)
		if (secret) return refuse(`Reading or writing ${secret} is refused: it is a secret file`, `use its .example template, or ${ASK} for the value you need`)

		if (program === 'rm') {
			const flags = t.slice(1).filter((x) => /^-[A-Za-z]+$/.test(x) || /^--(recursive|force)$/.test(x))
			const recursive = flags.some((x) => /^-[A-Za-z]*[rR]/.test(x) || x === '--recursive')
			const force = flags.some((x) => /^-[A-Za-z]*f/.test(x) || x === '--force')
			if (recursive && force) {
				for (const target of t.slice(1).filter((x) => !x.startsWith('-'))) {
					const abs = where(target)
					const segments = abs ? abs.split(path.sep) : []
					if (abs && (segments.includes('.git') || roots.some((r) => abs === r) || segments.some((s) => s.startsWith('.') && /[*?[]/.test(s)))) return refuse(`rm -rf ${target} is refused: it would delete .git, the repository's history`, `delete only the files you mean, or ${ASK}`)
					if (abs && roots.length && insideWorktree(abs)) continue
					if (abs && !neverDeleted(abs) && allowDelete(abs)) continue
					if (!abs || !roots.length) return refuse(`rm -rf ${target} is refused: agent-kit cannot tell where it points (a variable, a brace, or an unknown worktree)`, `write the path out inside this worktree, or ${ASK_TO_DELETE(target)}`)
					return refuse(`rm -rf ${target} is refused: it is outside this session's worktree (${root})`, `delete only inside the worktree, or ${ASK_TO_DELETE(target)}`)
				}
			}
		}

		if (['npm', 'pnpm', 'yarn'].includes(program) && (t[1] === 'publish' || (t[1] === 'npm' && t[2] === 'publish'))) return refuse(`${program} publish is refused: publishing a package is the owner's call`, ASK)
		if (program === 'gh' && t[1] === 'release' && t[2] === 'create') return refuse('gh release create is refused: publishing a release is the owner\'s call', ASK)
		if (/deploy/i.test(part) && /(^|[^a-z])prod(uction)?([^a-z]|$)/i.test(part)) return refuse('A deploy to production is refused: it is the owner\'s call', `deploy to a test environment, or ${ASK}`)

		if (program === 'git') {
			const g = gitParts(t)
			const risky = g.configs.find((key) => RISKY_GIT_CONFIG.test(key))
			if (risky) return refuse(`git -c ${risky} is refused: that setting can run commands or skip hooks`, `run git without it, or ${ASK}`)
			if (g.sub === 'config' && !g.args.some((x) => GIT_CONFIG_READS.has(x))) {
				const key = g.args.filter((x) => !x.startsWith('-')).find((x) => x !== 'set' && x !== 'unset')
				if (key && RISKY_GIT_CONFIG.test(key)) return refuse(`git config ${key} is refused: that setting can run commands or skip hooks`, ASK)
			}
			if (g.sub === 'push') {
				if (g.args.some((x) => x === '--force' || x === '--force-with-lease' || x.startsWith('--force-with-lease=') || /^-[A-Za-z]*f[A-Za-z]*$/.test(x) || x.startsWith('+'))) return refuse('A force push is refused: it rewrites history others may have', `add a new commit on top and push normally, or ${ASK}`)
				if (g.args.includes('--tags')) return refuse('git push --tags is refused: publishing tags is the owner\'s call', `push the branch without --tags, or ${ASK}`)
			}
			if (g.sub === 'reset' && g.args.includes('--hard')) {
				const abs = g.dir ? where(g.dir) : here
				if (!abs || !roots.length || !insideWorktree(abs)) return refuse(`git reset --hard is refused outside this session's worktree${root ? ` (${root})` : ''}`, `run it only inside the worktree, or ${ASK}`)
			}
		}
	}
	return null
}

// Why an agent that may not edit cannot run this shell command, or null.
export function writeGuard(command, agent) {
	if (!NO_EDIT_AGENTS.has(agent)) return null
	const refused = (what) => `The ${agent} agent may not change files: ${what} is refused. Instead, report what should change, and let the Build agent make it.`
	for (const part of shellSegments(command)) {
		const t = programTokens(part)
		const program = t[0] ?? ''
		if (program === 'rm' || program === 'mv') return refused(program)
		if (program === 'sed' && t.slice(1).some((x) => /^-[A-Za-z]*i/.test(x) || x.startsWith('--in-place'))) return refused('sed -i')
		const written = redirectTargets(part)
		if (written.length) return refused(`writing ${written[0]} with a redirection`)
		if (program === 'tee' && t.slice(1).some((x) => !x.startsWith('-') && !DEVICES.test(x))) return refused('tee to a file')
		if (program === 'git') {
			const { sub } = gitParts(t)
			if (GIT_CHANGES.has(sub)) return refused(`git ${sub}`)
		}
	}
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
const indent = (text) => String(text).split('\n').map((l) => `    ${l}`).join('\n')
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const shortHash = (text) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16)

// ---------------------------------------------------------------- project-checks answers

// The one JSON object `project-checks gate --json` prints, or null. Other output (stderr) may come
// before it, so a line that starts with { is tried as well.
export function parseGateReport(output) {
	const text = String(output ?? '').trim()
	for (const start of new Set([0, text.search(/^\{/m), text.lastIndexOf('\n{') + 1])) {
		if (start < 0) continue
		try {
			const value = JSON.parse(text.slice(start))
			if (value && typeof value === 'object' && !Array.isArray(value)) return value
		} catch {
			// Not the JSON object from this start; the next start is tried.
		}
	}
	return null
}

const describeItem = (item) => (typeof item === 'string' ? item : [item?.file && `${item.file}${item?.line ? `:${item.line}` : ''}`, item?.what ?? item?.reason].filter(Boolean).join(': ') || JSON.stringify(item))

// What failed in a gate report, quoting the cause lines of each new failure and each refusal.
export function describeGateFailure(report, exit) {
	const checks = Array.isArray(report.checks) ? report.checks : []
	const lines = []
	for (const name of report.new_failures ?? []) {
		const check = checks.find((c) => c?.name === name)
		lines.push(`- ${name}${check?.command ? ` (\`${check.command}\`)` : ''} failed${check?.exit != null ? ` with exit ${check.exit}` : ''}${check?.cause ? `:\n${indent(lastLines(check.cause))}` : ''}`)
	}
	for (const item of report.guard?.refused ?? []) lines.push(`- refused: ${describeItem(item)}`)
	for (const item of report.guard?.ask_owner ?? []) lines.push(`- ask the owner about: ${describeItem(item)}`)
	if (!lines.length) lines.push(`- ${report.summary || `project-checks reported a failure (exit ${exit}) without naming a check`}`)
	return lines.join('\n')
}

// ---------------------------------------------------------------- the plugin

export function createAgentKit({ ctx, env = process.env, fetchImpl = globalThis.fetch, run = runCommand, config: fixedConfig = null }) {
	const config = () => fixedConfig ?? loadConfig(env)
	const log = (event, detail) => logger(config())(event, detail)
	const searches = new Map() // sessionID -> consecutive search calls
	const growth = new Map() // sessionID -> { files:Set, fired, lifted, reason }
	const usedDeletes = new Map() // sessionID -> keys of the owner's delete OKs already used (one delete each)
	const planned = new Map() // sessionID -> whether the chat carries out a plan the owner approved (false is asked again after a new message)
	const doneGates = new Map() // sessionID -> the done gate's state, see doneState
	const green = new Set() // tree keys known to pass project-checks gate
	const wordsChecked = new Set() // `${sessionID}\n${planHash}` already checked for the owner's words

	const unwrap = (r) => r?.data ?? r
	async function sessionInfo(sessionID) {
		return unwrap(await ctx.session.get({ sessionID }))
	}
	async function messages(sessionID) {
		const r = unwrap(await ctx.session.context({ sessionID }))
		return Array.isArray(r) ? r : (r?.messages ?? [])
	}
	const say = (sessionID, text) => ctx.session.synthetic({ sessionID, text: `${KIT} ${text}` })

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

	// ---- project-checks gate
	async function treeKey(dir) {
		const head = await run('git rev-parse HEAD', { cwd: dir, timeoutMs: 15_000 })
		const status = await run('git status --porcelain', { cwd: dir, timeoutMs: 15_000 })
		if (head.code !== 0) return null
		return `${dir}\n${head.output.trim()}\n${status.output.trim() === '' ? 'clean' : crypto.createHash('sha256').update(status.output).digest('hex')}`
	}

	// Runs `project-checks gate` on dir. verdict: 'passed', 'unchecked' (nothing could be checked:
	// never a pass) or 'failed' with the text to quote and a signature of what failed.
	async function projectGate(dir) {
		const cfg = config()
		if (!cfg.projectChecks) {
			log('project-checks-missing', { dir })
			return { verdict: 'unchecked', reason: 'the projectChecks setting is missing from plugin.json' }
		}
		const r = await run(`node ${shellQuote(cfg.projectChecks)} gate --json --dir ${shellQuote(dir)}`, { cwd: dir, timeoutMs: cfg.checkTimeoutMs })
		const report = r.timedOut ? null : parseGateReport(r.output)
		if (r.code === 2 && /no project scripts/i.test(report ? `${report.summary ?? ''} ${report.error ?? ''}` : r.output)) return { verdict: 'unchecked', reason: 'the project has no project scripts for project-checks to run' }
		if (report && r.code === 0 && report.ok === true) return { verdict: 'passed', report }
		let text
		if (r.timedOut) text = `project-checks gate did not finish within ${cfg.checkTimeoutMs / 60_000} minutes`
		else if (!report) text = `project-checks gave no usable answer (exit ${r.code}):\n${indent(lastLines(r.output))}`
		else if (r.code === 2) text = `project-checks could not run the checks (exit 2): ${report.summary || report.error || 'no reason given'}`
		else text = `the project's checks failed on a clean checkout of HEAD:\n${describeGateFailure(report, r.code)}`
		const named = report && r.code !== 2 ? [...(report.new_failures ?? []), ...(report.guard?.refused ?? []).map((x) => `refused ${describeItem(x)}`)] : []
		const names = named.length ? [...new Set(named)].sort() : ['project-checks']
		return { verdict: 'failed', report, text, names, sig: `${names.join(',')}#${shortHash(text)}` }
	}

	// ---- hooks
	async function onPrompt(event) {
		try {
			const { sessionID } = event
			const text = event.prompt?.text ?? ''
			if (planned.get(sessionID) === false) planned.delete(sessionID)
			// The plugin's own messages are not the owner's: they start no new turn.
			if (text.startsWith(KIT)) return
			if (isOwnerApproval(text) && growth.get(sessionID)?.fired) growth.get(sessionID).lifted = true
			const gate = doneState(sessionID)
			Object.assign(gate, { continued: false, stopped: false, turnKey: null })
			const info = await sessionInfo(sessionID)
			if (info?.agent === 'build' && !info.parentID && info.location?.directory) gate.turnKey = await treeKey(info.location.directory)
		} catch (err) {
			log('prompt-hook-error', { error: err.message })
		}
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
			await shellGuards(event, command)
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

	// Fail closed: a command the guards cannot judge is refused.
	async function shellGuards(event, command) {
		let reason
		try {
			const info = await sessionInfo(event.sessionID).catch((err) => log('session-lookup-error', { error: err.message }))
			const root = info?.location?.directory || ctx.location?.directory || null
			const workdir = event.input?.workdir
			const cwd = !workdir ? root : path.isAbsolute(workdir) ? workdir : root ? path.resolve(root, workdir) : null
			const used = usedDeletes.get(event.sessionID) ?? new Set()
			// A chat that cannot be read holds no OK: only deletes inside the worktree go through.
			const chat = /\brm\b/.test(command) ? await messages(event.sessionID).catch((err) => (log('delete-approval-lookup-error', { error: err.message }), [])) : []
			const approvals = ownerDeleteApprovals(chat).filter((a) => !used.has(a.key))
			const taking = []
			const allowDelete = (abs) => {
				const a = approvals.find((x) => x.path === abs && !taking.includes(x))
				if (a) taking.push(a)
				return Boolean(a)
			}
			reason = shellGuard(command, { root, cwd, allowDelete }) ?? writeGuard(command, event.agent)
			if (!reason && taking.length) {
				for (const a of taking) used.add(a.key)
				usedDeletes.set(event.sessionID, used)
				log('owner-allowed-delete', { sessionID: event.sessionID, paths: taking.map((a) => a.path) })
			}
		} catch (err) {
			reason = `agent-kit's shell guard could not check this command (${err.message}), so it is refused. Instead, split it into simple commands, or ask the owner.`
		}
		if (reason) {
			log('shell-refused', { sessionID: event.sessionID, agent: event.agent })
			throw new Error(reason)
		}
	}

	// The directory a tool call works in: its workdir, else the session's, else the plugin's.
	async function sessionDir(event) {
		if (event.input?.workdir) return event.input.workdir
		const info = await sessionInfo(event.sessionID).catch((err) => log('session-lookup-error', { error: err.message }))
		return info?.location?.directory || ctx.location?.directory
	}

	async function pushGate(event, push) {
		if (push.skipsHooks) throw new Error('Pushing with --no-verify is blocked: the checks must run. Push without it.')
		const base = await sessionDir(event)
		if (!base) throw new Error('Push blocked: agent-kit could not find the directory this push runs in, so nothing could be checked. Run the push with a workdir.')
		const dir = push.dir ? path.resolve(base, push.dir) : base
		const key = await treeKey(dir)
		if (key && green.has(key)) return
		const result = await projectGate(dir)
		if (result.verdict === 'passed') {
			if (key) green.add(key)
			return
		}
		if (result.verdict === 'unchecked') {
			log('push-unchecked', { dir, reason: result.reason })
			await say(event.sessionID, `Nothing was checked before this push: ${result.reason}.`).catch((err) => log('push-note-error', { error: err.message }))
			return
		}
		log('push-blocked', { dir })
		throw new Error(`Push blocked: ${result.text}\nFix the cause, commit, and push again.`)
	}

	// Whether the chat carries out a plan the owner approved: then a big change is the planned
	// feature, not a small fix.
	async function holdsApprovedPlan(sessionID) {
		if (planned.has(sessionID)) return planned.get(sessionID)
		try {
			const approved = approvedPlan(await messages(sessionID))
			planned.set(sessionID, approved)
			return approved
		} catch (err) {
			log('plan-lookup-error', { sessionID, error: err.message })
			return false
		}
	}

	async function escalationGate(event, command) {
		const { sessionID, tool, input } = event
		// The owner must always hear that the chat waits for them.
		if (OWNER_STATUS_TOOLS.has(tool)) return
		if (await holdsApprovedPlan(sessionID)) return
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

	// ---- the done gate
	// turnKey: the tree when the owner's message came; continued: the one extra turn is used;
	// stopped: the stuck-loop message went out; failedKey: the tree of the last failure;
	// failures: signatures since the last pass; baseNoted: base failures already reported.
	function doneState(sessionID) {
		if (!doneGates.has(sessionID)) doneGates.set(sessionID, { turnKey: null, continued: false, stopped: false, failedKey: null, failures: [], baseNoted: new Set() })
		return doneGates.get(sessionID)
	}

	function stuckReason(failures) {
		const last = failures.at(-1)
		const recent = failures.slice(-STUCK_REPEATS)
		if (recent.length === STUCK_REPEATS && recent.every((f) => f.sig === last.sig)) return `the same checks failed the same way ${STUCK_REPEATS} times in a row (${last.names.join(', ')})`
		const [a, b, c, d] = failures.slice(-4)
		if (d && a.sig === c.sig && b.sig === d.sig && a.sig !== b.sig) return `the checks keep alternating between two failures (${a.names.join(', ')} and ${b.names.join(', ')})`
		return null
	}

	// Failures already on the base are outside the task: named once per session, never continued on.
	function baseNote(gate, report) {
		const fresh = (report?.already_failing_on_base ?? []).filter((name) => !gate.baseNoted.has(name))
		for (const name of fresh) gate.baseNoted.add(name)
		return fresh.length ? `Already failing on the base before this change (${fresh.join(', ')}): outside this task, so do not fix them here; tell the owner in one line.` : ''
	}

	async function stopLoop(sessionID, gate, reason, result) {
		Object.assign(gate, { stopped: true, continued: true, failures: [] })
		log('done-gate-stuck', { sessionID, reason })
		const note = result ? baseNote(gate, result.report) : ''
		await say(sessionID, `done gate stopped: ${reason}. Do not try again on your own. Stop now and ask the owner what to do, with real options you name: a different approach you would take (say concretely which), accepting the failure as known and stopping, or stopping here. Recommend one and say why.${result ? `\n${result.text}` : ''}${note ? `\n${note}` : ''}`)
	}

	async function doneGate(sessionID, info) {
		const gate = doneState(sessionID)
		const dir = info.location?.directory
		if (gate.stopped || !dir) return
		const key = await treeKey(dir)
		if (!key) return
		if (gate.continued && key === gate.failedKey) return stopLoop(sessionID, gate, 'you went idle again without changing anything since the checks failed', null)
		if (!gate.continued && key === gate.turnKey) return // no files changed in this turn
		if (green.has(key)) return
		const result = await projectGate(dir)
		if (result.verdict === 'unchecked') {
			log('done-gate-unchecked', { sessionID, dir, reason: result.reason })
			return
		}
		if (result.verdict === 'passed') {
			green.add(key)
			Object.assign(gate, { failures: [], failedKey: null })
			const note = baseNote(gate, result.report)
			if (note) await say(sessionID, `done gate: ${note}`)
			return
		}
		gate.failedKey = key
		gate.failures.push({ sig: result.sig, names: result.names })
		const stuck = stuckReason(gate.failures)
		if (stuck) return stopLoop(sessionID, gate, stuck, result)
		const note = baseNote(gate, result.report)
		if (gate.continued) {
			log('done-gate-limit', { sessionID, dir })
			if (note) await say(sessionID, `done gate: ${note}`)
			return
		}
		gate.continued = true
		log('done-gate', { sessionID, dir })
		const dirty = key.endsWith('\nclean') ? '' : 'Uncommitted changes were not part of this check; commit them so the gate checks them.\n'
		await say(sessionID, `done gate: ${result.text}\n${dirty}${note ? `${note}\n` : ''}Fix this before you finish, or tell the owner what blocks you.`)
	}

	// ---- the owner's words
	async function ownerWordsCheck(sessionID) {
		const found = findPlan(await messages(sessionID))
		if (found.error) return
		const key = `${sessionID}\n${found.hash}`
		if (wordsChecked.has(key)) return
		wordsChecked.add(key)
		const missing = ownerValues(found.goal).filter((value) => !found.plan.includes(value))
		if (!missing.length) return
		log('owner-words', { sessionID, missing: missing.length })
		await say(sessionID, `owner's words: the owner's first message gives exact values that this plan does not contain verbatim:\n${missing.map((v) => `- ${v}`).join('\n')}\nFor each, add it to the plan's acceptance checks verbatim, character for character, or name it under Out of scope with the reason. Then show the revised plan.`)
	}

	async function onIdle(event) {
		try {
			const { sessionID, background } = event
			if (background?.length) return
			const info = await sessionInfo(sessionID)
			if (!info || info.parentID) return
			if (info.agent === 'plan') await ownerWordsCheck(sessionID)
			if (info.agent === 'build') await doneGate(sessionID, info)
		} catch (err) {
			log('idle-hook-error', { error: err.message })
		}
	}

	return { onPrompt, beforeTool, onIdle }
}

export default {
	id: 'agent-kit',
	async setup(ctx) {
		const kit = createAgentKit({ ctx })
		await ctx.session.hook('prompt', kit.onPrompt)
		await ctx.session.hook('experimental.idle', kit.onIdle)
		await ctx.tool.hook('execute.before', kit.beforeTool)
	},
}
