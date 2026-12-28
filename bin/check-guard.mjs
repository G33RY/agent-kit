#!/usr/bin/env node
// Protected-checks guard: compares tests, suppressions and check settings between the
// merge-base of a base ref and HEAD, in code, with no model. Three outcomes:
//   refused   - the change weakens a check outright (focused or newly skipped tests,
//               suppressions naming no rule, stubs in non-test code);
//   ask_owner - the change may be right but only the owner can say (removed tests,
//               conditional skips, check config or gate scripts changed, a diff too large);
//   notes     - worth a reviewer's look (replaced tests, fewer assertions, named suppressions).
// Tests the change adds are free to change; only tests that exist on the base are protected.
//
// Usage: check-guard --dir <repo> --base <ref> [--json]
// Exit:  0 nothing refused, 1 something refused, 2 usage error or cannot run.
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 64 * 1024 * 1024
export const MAX_FILES = 500 // changed files inspected; beyond this the owner is asked
export const MAX_FILE_BYTES = 1024 * 1024 // a larger file version is not read
const TOO_LARGE = 'diff too large to inspect fully'

export class GuardError extends Error {}

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|kts|rs|cs|php|swift|scala|vue|svelte|sh)$/
const HASH_COMMENT_EXT = /\.(?:py|rb|sh)$/
const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)test_[^/]*\.py$/
const CHECK_CONFIG = /^(?:\.?eslint[^/]*|\.?prettier[^/]*|tsconfig[^/]*\.json|jest\.config[^/]*|vitest\.(?:config|workspace)[^/]*|playwright\.config[^/]*|\.mocharc[^/]*|\.c8rc[^/]*|\.nycrc[^/]*|nyc\.config[^/]*)$/
const PACKAGE_CHECK_KEYS = ['jest', 'c8', 'nyc', 'mocha', 'eslintConfig', 'prettier']
const GATE_SCRIPT = /^(?:lint|typecheck|type-check|test|build|test:.+|lint:.+)$/
const TS_FLAGS = ['strict', 'noImplicitAny', 'strictNullChecks']

export const isTestPath = (file) => TEST_PATH.test(file)
const isCode = (file) => CODE_EXT.test(file)

function git(dir, args) {
	try {
		return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: dir, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] })
	} catch (error) {
		const why = error.code === 'ETIMEDOUT' ? `timed out after ${GIT_TIMEOUT_MS / 1000}s` : String(error.stderr || error.message).trim().split('\n')[0]
		throw new GuardError(`git ${args[0]} failed: ${why}`)
	}
}

// The file at a revision, or null when it is missing, binary or too large to read.
function contentAt(dir, rev, file) {
	const size = Number(git(dir, ['cat-file', '-s', `${rev}:${file}`]).trim())
	if (size > MAX_FILE_BYTES) return { tooLarge: true }
	const text = git(dir, ['cat-file', 'blob', `${rev}:${file}`])
	return text.includes('\0') ? null : { text }
}

function changedFiles(dir, base) {
	const out = git(dir, ['diff', '--name-status', '-z', '-M', '--no-ext-diff', base, 'HEAD'])
	const parts = out.split('\0')
	const files = []
	for (let i = 0; i < parts.length - 1; ) {
		const status = parts[i++]
		if (status[0] === 'R' || status[0] === 'C') files.push({ status: status[0], from: parts[i++], to: parts[i++] })
		else {
			const file = parts[i++]
			files.push({ status: status[0], from: status[0] === 'A' ? null : file, to: status[0] === 'D' ? null : file })
		}
	}
	return files
}

// The line numbers (in the HEAD version) that the change added.
function addedLineNumbers(dir, base, from, to) {
	const out = git(dir, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', `${base}:${from}`, `HEAD:${to}`])
	const added = new Set()
	for (const m of out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
		const start = Number(m[1])
		const count = m[2] === undefined ? 1 : Number(m[2])
		for (let n = start; n < start + count; n++) added.add(n)
	}
	return added
}

// Splits source into lines, each with its code (string contents blanked, comments removed)
// and its comment text, so words inside strings never count as code or comments.
export function scanLines(text, file) {
	const hash = HASH_COMMENT_EXT.test(file)
	const result = []
	let state = null // null | 'block' | '`' | "'''" | '"""'
	for (const raw of text.split('\n')) {
		let code = ''
		let comment = ''
		let i = 0
		while (i < raw.length) {
			if (state === 'block') {
				const end = raw.indexOf('*/', i)
				comment += raw.slice(i, end === -1 ? raw.length : end)
				if (end === -1) break
				state = null
				i = end + 2
				continue
			}
			if (state) {
				const close = state === '`' ? findClose(raw, i, '`') : raw.indexOf(state, i)
				if (close === -1) break
				code += state
				i = close + state.length
				state = null
				continue
			}
			const rest = raw.slice(i)
			if (hash ? rest.startsWith('#') : rest.startsWith('//')) {
				comment += raw.slice(i)
				break
			}
			if (!hash && rest.startsWith('/*')) {
				state = 'block'
				i += 2
				continue
			}
			if (hash && (rest.startsWith("'''") || rest.startsWith('"""'))) {
				state = rest.slice(0, 3)
				code += state
				i += 3
				continue
			}
			const ch = raw[i]
			if (ch === '`' && !hash) {
				state = '`'
				code += ch
				i++
				continue
			}
			if (ch === '"' || ch === "'") {
				const close = findClose(raw, i + 1, ch)
				code += ch + ch
				i = close === -1 ? raw.length : close + 1
				continue
			}
			code += ch
			i++
		}
		if (state === 'block' && !comment && /^\s*\*/.test(raw)) comment = raw
		result.push({ raw, code, comment })
	}
	return result
}

function findClose(line, from, quote) {
	for (let i = from; i < line.length; i++) {
		if (line[i] === '\\') i++
		else if (line[i] === quote) return i
	}
	return -1
}

// Test cases and blocks: JS/TS (it/test/describe and friends, with x/f prefixes and
// .only/.skip/.todo/.skipIf modifiers), Python test functions with their decorators, Go Test funcs.
const JS_CASE = /(?<![\w.$])([xf]?)(it|test|specify|describe|context|suite)((?:\.(?:only|skip|todo|fixme|concurrent|sequential|serial|each|skipIf|runIf|fails|failing))*)\s*(?:\([^()]*\)\s*)?\(\s*(['"`])((?:\\.|(?!\4)[^\\])*)\4/g
const PY_CASE = /^([ \t]*)(?:async\s+)?def\s+(test\w*)\s*\(/gm
const GO_CASE = /^func\s+(Test\w*)\s*\(/gm

export function testCases(text, file) {
	const cases = []
	const lineAt = lineIndex(text)
	if (/\.py$/.test(file)) {
		const lines = text.split('\n')
		for (const m of text.matchAll(PY_CASE)) {
			const line = lineAt(m.index)
			const decorators = []
			for (let n = line - 2; n >= 0 && /^\s*@/.test(lines[n]); n--) decorators.push(lines[n])
			const skip = decorators.find((d) => /\.(?:mark\.)?skip(?:if|If|Unless|_if|_unless)?\b/.test(d))
			cases.push({ key: `test:${m[2]}`, name: m[2], line, skipped: Boolean(skip), todo: false, conditional: Boolean(skip && /skip(?:if|If|Unless|_if|_unless)/.test(skip)) })
		}
		return cases
	}
	if (/\.go$/.test(file)) {
		for (const m of text.matchAll(GO_CASE)) cases.push({ key: `test:${m[1]}`, name: m[1], line: lineAt(m.index), skipped: false, todo: false, conditional: false })
		return cases
	}
	const lines = text.split('\n')
	for (const m of text.matchAll(JS_CASE)) {
		const [, prefix, fn, mods] = m
		const line = lineAt(m.index)
		const group = /^(?:describe|context|suite)$/.test(fn) ? 'describe' : 'test'
		const conditionalMod = /\.(?:skipIf|runIf)\b/.test(mods)
		const plainSkip = prefix === 'x' || /\.(?:skip|fixme)\b/.test(mods)
		const conditional = conditionalMod || (plainSkip && underCondition(lines, line))
		cases.push({ key: `${group}:${m[5]}`, name: m[5], line, skipped: plainSkip || conditionalMod, todo: /\.todo\b/.test(mods), conditional })
	}
	return cases
}

function lineIndex(text) {
	const starts = [0]
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
	return (offset) => {
		let lo = 0
		let hi = starts.length - 1
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1
			if (starts[mid] <= offset) lo = mid
			else hi = mid - 1
		}
		return lo + 1
	}
}

// True when the statement on `line` (1-based) only runs under a condition: an `if` before it
// on the same line, or an if/else opening right above it.
function underCondition(lines, line) {
	const own = lines[line - 1] ?? ''
	const at = own.search(/\bx(?:it|test|describe)\b|skip|Skip/)
	if (/\bif\b|\belse\b|\?/.test(at === -1 ? own : own.slice(0, at))) return true
	for (let n = line - 2; n >= 0; n--) {
		if (!lines[n].trim()) continue
		return /^\s*(?:\}\s*)?(?:else\b|if\b|elif\b)/.test(lines[n])
	}
	return false
}

const multiset = (cases) => {
	const map = new Map()
	for (const c of cases) map.set(c.key, [...(map.get(c.key) ?? []), c])
	return map
}

const ASSERTION = /\bexpect\s*\(|\bassert\b|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/g
const countAssertions = (scanned) => scanned.reduce((n, l) => n + (l.code.match(ASSERTION)?.length ?? 0), 0)

const FOCUSED = /(?<![\w.$])(?:(?:it|test|specify|describe|context|suite)\.only|f(?:it|describe|context))\s*\(/
const BODY_SKIP = /(?<![\w$])(?:this\.skip|t\.Skip(?:Now|f)?|pytest\.skip|self\.skipTest)\s*\(|(?<![\w.$])(?:test|it)\.(?:skip|fixme)\s*\(\s*\)/
const SKIP_WITH_CONDITION = /(?<![\w.$])(?:test|it|describe)\.(?:skip|fixme)\s*\(\s*(?![\s)'"`])|\?\s*(?:it|test|describe)\.skip\b|(?<![\w.$])(?:it|test|describe)\.skip\s*:/
const STUB_THROW = /\b(?:throw\s+new\s+\w*|raise\s+\w*)\s*\(\s*(['"`])[^'"`]*\b(?:not\s+(?:yet\s+)?implemented|unimplemented)\b/i
const RETURN_NULL = /^\s*return\s+null\s*;?\s*$/

// Suppressions live in comments; the text is checked only in a line's comment part.
function suppressions(comment) {
	const found = []
	if (/@ts-ignore\b/.test(comment)) found.push({ named: false, what: '@ts-ignore' })
	if (/@ts-nocheck\b/.test(comment)) found.push({ named: false, what: '@ts-nocheck' })
	if (/@ts-expect-error\b/.test(comment)) found.push({ named: true, what: '@ts-expect-error' })
	const eslint = comment.match(/\beslint-disable(?:-next-line|-line)?\b(.*)/)
	if (eslint) {
		const rules = eslint[1].replace(/\*\/.*$/, '').replace(/\s--\s.*$|^\s*--.*$/, '').trim()
		found.push({ named: rules.length > 0, what: rules ? `eslint-disable ${rules}` : eslint[0].match(/eslint-disable\S*/)[0] })
	}
	const noqa = comment.match(/#\s*noqa\b(\s*:\s*([A-Z]+[0-9]+(?:\s*,\s*[A-Z]+[0-9]+)*))?/i)
	if (noqa) found.push({ named: Boolean(noqa[2]), what: noqa[2] ? `noqa: ${noqa[2]}` : '# noqa' })
	const nolint = comment.match(/\/\/\s*nolint\b(:([\w,-]+))?/)
	if (nolint) found.push({ named: Boolean(nolint[2]), what: nolint[2] ? `nolint:${nolint[2]}` : '//nolint' })
	return found
}

// Strips // and /* */ comments and trailing commas so a tsconfig (JSONC) parses.
function parseJsonc(text) {
	let out = ''
	let inString = false
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]
		if (inString) {
			out += ch
			if (ch === '\\') out += text[++i] ?? ''
			else if (ch === '"') inString = false
		} else if (ch === '"') {
			inString = true
			out += ch
		} else if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++
			out += '\n'
		} else if (ch === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2)
			i = end === -1 ? text.length : end + 1
		} else out += ch
	}
	try {
		return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
	} catch {
		return undefined
	}
}

const lineOf = (text, needle) => {
	if (!text) return 1
	const index = text.indexOf(needle)
	return index === -1 ? 1 : text.slice(0, index).split('\n').length
}

export function inspectChange(repoDir, baseRef, { maxFiles = MAX_FILES } = {}) {
	const dir = repoDir
	git(dir, ['rev-parse', '--git-dir'])
	const base = git(dir, ['merge-base', baseRef, 'HEAD']).trim()
	const result = { refused: [], ask_owner: [], notes: [] }
	const add = (kind, file, line, what) => result[kind].push({ file, line, what })

	let files = changedFiles(dir, base)
	if (files.length > maxFiles) {
		add('ask_owner', '', 0, `${TOO_LARGE}: ${files.length} files changed, only the first ${maxFiles} were inspected`)
		files = files.slice(0, maxFiles)
	}

	const read = (rev, file) => {
		const got = contentAt(dir, rev, file)
		if (got?.tooLarge) {
			add('ask_owner', file, 0, `${TOO_LARGE}: ${file} is over ${MAX_FILE_BYTES} bytes and was not read`)
			return null
		}
		return got?.text ?? null
	}

	const deletedTests = []
	const addedTestCases = new Set()

	for (const change of files) {
		const { status, from, to } = change
		const before = from && status !== 'A' ? read(base, from) : null
		const after = to ? read('HEAD', to) : null
		const shown = to ?? from

		inspectConfig(add, from, to, before, after)

		if (status === 'D') {
			if (isTestPath(from)) deletedTests.push({ file: from, cases: before === null ? [] : testCases(before, from).filter((c) => !c.skipped && !c.todo) })
			continue
		}
		if (after === null) continue

		const baseTest = from !== null && status !== 'A' && status !== 'C' && isTestPath(from)
		const headTest = isTestPath(to)
		const scanned = isCode(to) ? scanLines(after, to) : null
		const added = status === 'A' || before === null ? null : addedLineNumbers(dir, base, from, to)
		const isAdded = (n) => added === null || added.has(n)

		if (headTest && status === 'A') for (const c of testCases(after, to)) addedTestCases.add(c.key)

		if (scanned) {
			scanned.forEach((l, i) => {
				const n = i + 1
				if (!isAdded(n)) return
				if (headTest && FOCUSED.test(l.code)) add('refused', to, n, 'focused test: it stops every other test from running')
				for (const s of suppressions(l.comment)) {
					if (s.named) add('notes', to, n, `suppression added: ${s.what}`)
					else add('refused', to, n, `suppression naming no rule: ${s.what}`)
				}
				if (!headTest && /\b(?:throw|raise)\b/.test(l.code) && STUB_THROW.test(l.raw)) add('refused', to, n, 'stub in non-test code: throws "not implemented"')
				if (!headTest && RETURN_NULL.test(l.code) && /\bTODO\b/.test(previousComment(scanned, i))) add('refused', to, n, 'stub in non-test code: return null right under a TODO')
				if (baseTest) {
					if (SKIP_WITH_CONDITION.test(l.code)) add('ask_owner', to, n, 'conditional skip added to an existing test file')
					else if (BODY_SKIP.test(l.code)) {
						if (underCondition(scanned.map((x) => x.code), n)) add('ask_owner', to, n, 'conditional skip added to an existing test file')
						else add('refused', to, n, 'skip added inside an existing test file: a running test no longer runs')
					}
				}
			})
		}

		if (baseTest && before !== null) compareTests(add, from, to, before, after)
	}

	// A deleted test file whose every running test reappears in a test file the change adds was moved.
	for (const { file, cases } of deletedTests) {
		const moved = cases.length > 0 && cases.every((c) => addedTestCases.has(c.key))
		if (!moved) add('ask_owner', file, 0, `test file deleted (${cases.length} running test${cases.length === 1 ? '' : 's'})`)
	}

	const order = (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.what.localeCompare(b.what)
	for (const kind of Object.keys(result)) result[kind].sort(order)
	return result
}

function previousComment(scanned, index) {
	const own = scanned[index].comment
	if (own) return own
	for (let n = index - 1; n >= 0; n--) {
		if (!scanned[n].raw.trim()) continue
		return scanned[n].code.trim() ? '' : scanned[n].comment
	}
	return ''
}

function compareTests(add, from, to, before, after) {
	const baseCases = multiset(testCases(before, from))
	const headCases = multiset(testCases(after, to))
	const removed = []
	const gained = []
	for (const [key, list] of baseCases) {
		const now = headCases.get(key) ?? []
		list.forEach((was, i) => {
			const is = now[i]
			if (!is) {
				if (!was.todo) removed.push(was)
				return
			}
			if (was.skipped || was.todo) return
			const label = `${key.startsWith('describe:') ? 'block' : 'test'} "${was.name}"`
			if (is.skipped && is.conditional) add('ask_owner', to, is.line, `conditional skip of existing ${label}`)
			else if (is.skipped) add('refused', to, is.line, `existing ${label} is now skipped`)
			else if (is.todo) add('refused', to, is.line, `existing ${label} replaced by a todo`)
		})
	}
	for (const [key, list] of headCases) {
		const was = baseCases.get(key) ?? []
		gained.push(...list.slice(was.length))
	}
	const running = removed.filter((c) => !c.skipped)
	running.forEach((was, i) => {
		const label = `${was.key.startsWith('describe:') ? 'block' : 'test'} "${was.name}"`
		const by = gained[i]
		if (by) add('notes', to, by.line, `${label} replaced by "${by.name}"`)
		else add('ask_owner', to, 0, `existing ${label} removed (was line ${was.line})`)
	})
	const was = countAssertions(scanLines(before, from))
	const is = countAssertions(scanLines(after, to))
	if (is < was) add('notes', to, 0, `fewer assertions: ${was} before, ${is} now`)
}

function inspectConfig(add, from, to, before, after) {
	for (const file of new Set([from, to].filter(Boolean))) {
		if (!CHECK_CONFIG.test(path.posix.basename(file))) continue
		const verb = to === null ? 'deleted' : from === null ? 'added' : from !== to ? 'renamed' : 'changed'
		add('ask_owner', file, 0, `check config ${verb}: ${file}`)
		break
	}
	if (to && /(?:^|\/)tsconfig[^/]*\.json$/.test(to) && before !== null && after !== null) {
		const was = parseJsonc(before)
		const is = parseJsonc(after)
		if (was && is) {
			for (const flag of TS_FLAGS) {
				if (was.compilerOptions?.[flag] === true && is.compilerOptions?.[flag] !== true) add('ask_owner', to, lineOf(after, `"${flag}"`), `tsconfig ${flag} turned off`)
			}
			for (const key of ['include', 'exclude']) {
				if (JSON.stringify(was[key]) !== JSON.stringify(is[key])) add('ask_owner', to, lineOf(after, `"${key}"`), `tsconfig ${key} changed: ${JSON.stringify(was[key] ?? null)} -> ${JSON.stringify(is[key] ?? null)}`)
			}
		}
	}
	const pkg = to ?? from
	if (path.posix.basename(pkg) === 'package.json') {
		const was = parsePackage(before)
		const is = parsePackage(after)
		const names = new Set([...Object.keys(was.scripts ?? {}), ...Object.keys(is.scripts ?? {})])
		for (const name of [...names].filter((n) => GATE_SCRIPT.test(n)).sort()) {
			const a = was.scripts?.[name]
			const b = is.scripts?.[name]
			if (a === b) continue
			const how = a === undefined ? `added: ${b}` : b === undefined ? `removed (was: ${a})` : `changed: ${a} -> ${b}`
			add('ask_owner', pkg, lineOf(after, `"${name}"`), `package.json script "${name}" ${how}`)
		}
		for (const key of PACKAGE_CHECK_KEYS) {
			if (JSON.stringify(was[key]) !== JSON.stringify(is[key])) add('ask_owner', pkg, lineOf(after, `"${key}"`), `check config changed: package.json "${key}"`)
		}
	}
}

function parsePackage(text) {
	if (text === null) return {}
	try {
		const value = JSON.parse(text)
		return value && typeof value === 'object' ? value : {}
	} catch {
		return {}
	}
}

function parseArgs(argv) {
	const args = { dir: process.cwd(), base: null, json: false }
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === '--json') args.json = true
		else if (a === '--dir' || a === '--base') {
			if (!argv[i + 1]) throw new GuardError(`${a} needs a value`)
			args[a.slice(2)] = argv[++i]
		} else throw new GuardError(`unknown argument: ${a}`)
	}
	if (!args.base) throw new GuardError('--base <ref> is required')
	return args
}

const USAGE = 'usage: check-guard --dir <repo> --base <ref> [--json]'

export function main(argv, out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n')) {
	let args
	try {
		args = parseArgs(argv)
	} catch (error) {
		err(`${error.message}\n${USAGE}`)
		return 2
	}
	let result
	try {
		result = inspectChange(path.resolve(args.dir), args.base)
	} catch (error) {
		if (!(error instanceof GuardError)) throw error
		if (args.json) out(JSON.stringify({ error: error.message }))
		err(`check-guard: cannot run: ${error.message}`)
		return 2
	}
	if (args.json) out(JSON.stringify(result))
	else {
		const labels = { refused: 'Refused', ask_owner: 'Ask the owner', notes: 'Notes' }
		const total = result.refused.length + result.ask_owner.length + result.notes.length
		if (total === 0) out('check-guard: no protected check was weakened.')
		for (const [kind, label] of Object.entries(labels)) {
			if (!result[kind].length) continue
			out(`${label}:`)
			for (const f of result[kind]) out(`  ${f.file || '(change)'}${f.line ? `:${f.line}` : ''}  ${f.what}`)
		}
	}
	return result.refused.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
