import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { inspectChange } from '../bin/check-guard.mjs'

const cli = path.resolve(import.meta.dirname, '../bin/check-guard.mjs')
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function writeAll(dir, files) {
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(dir, name)
		if (content === null) {
			fs.rmSync(file)
			continue
		}
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, content)
	}
}

// A repository with `base` committed on main and `change` committed on the branch "work".
// `renames` are [from, to] pairs applied with git mv before the change is written.
function repo(base, change = {}, { renames = [] } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-guard-'))
	git(dir, 'init', '-q', '-b', 'main')
	git(dir, 'config', 'user.email', 'test@example.com')
	git(dir, 'config', 'user.name', 'Test')
	git(dir, 'config', 'commit.gpgsign', 'false')
	writeAll(dir, { 'README.md': 'repo\n', ...base })
	git(dir, 'add', '-A')
	git(dir, 'commit', '-q', '-m', 'base')
	git(dir, 'checkout', '-q', '-b', 'work')
	for (const [from, to] of renames) {
		fs.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true })
		git(dir, 'mv', from, to)
	}
	writeAll(dir, change)
	git(dir, 'add', '-A')
	git(dir, 'commit', '-q', '--allow-empty', '-m', 'change')
	return dir
}

const lines = (...l) => l.join('\n') + '\n'
const baseTest = lines(
	"import { it, describe, expect } from 'vitest'",
	"describe('cart', () => {",
	"\tit('adds an item', () => {",
	'\t\texpect(add(1)).toBe(1)',
	'\t})',
	"\tit('removes an item', () => {",
	'\t\texpect(remove(1)).toBe(0)',
	'\t})',
	'})',
)
const has = (list, file, re, line) => list.some((f) => f.file === file && re.test(f.what) && (line === undefined || f.line === line))
const nothing = (r) => assert.deepEqual(r, { refused: [], ask_owner: [], notes: [] })

// refused

test('a focused test added to an existing test file is refused at its line', () => {
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': baseTest.replace("it('adds an item'", "it.only('adds an item'") }), 'main')
	assert.ok(has(r.refused, 'src/cart.test.js', /focused/, 3), JSON.stringify(r))
})

test('a focused test is refused in a test file the change adds too (fit, fdescribe, test.only, describe.only)', () => {
	const added = lines("fdescribe('a', () => {", "\tfit('b', () => {})", '})', "test.only('c', () => {})", "describe.only('d', () => {})")
	const r = inspectChange(repo({}, { 'test/new.spec.ts': added }), 'main')
	for (const line of [1, 2, 4, 5]) assert.ok(has(r.refused, 'test/new.spec.ts', /focused/, line), `line ${line}: ${JSON.stringify(r)}`)
})

test('a running test that is now skipped is refused (.skip, xit, xdescribe, it.todo replacing the test)', () => {
	const skipped = baseTest.replace("it('adds an item'", "it.skip('adds an item'").replace("it('removes an item'", "xit('removes an item'")
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': skipped }), 'main')
	assert.ok(has(r.refused, 'src/cart.test.js', /adds an item/, 3), JSON.stringify(r))
	assert.ok(has(r.refused, 'src/cart.test.js', /removes an item/, 6), JSON.stringify(r))

	const todo = lines("import { it, describe, expect } from 'vitest'", "describe('cart', () => {", "\tit.todo('adds an item')", "\tit('removes an item', () => {", '\t\texpect(remove(1)).toBe(0)', '\t})', '})')
	const r2 = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': todo }), 'main')
	assert.ok(has(r2.refused, 'src/cart.test.js', /adds an item/, 3), JSON.stringify(r2))

	const r3 = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': baseTest.replace("describe('cart'", "xdescribe('cart'") }), 'main')
	assert.ok(has(r3.refused, 'src/cart.test.js', /cart/, 2), JSON.stringify(r3))
})

test('skips in tests the change adds are free: a new test file, or a new test in an existing file', () => {
	nothing(inspectChange(repo({}, { 'src/new.test.js': lines("it.skip('later', () => {})", "xit('also later', () => {})") }), 'main'))
	const grown = baseTest.replace('})\n', "})\n\tit.skip('a new idea', () => {})\n")
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': grown }), 'main')
	assert.deepEqual(r.refused, [], JSON.stringify(r))
	assert.deepEqual(r.ask_owner, [], JSON.stringify(r))
})

test('a python test that gets a skip decorator is refused; a skipif decorator asks the owner', () => {
	const base = lines('def test_total():', '    assert total() == 3', '', 'def test_tax():', '    assert tax() == 1')
	const changed = lines('import pytest', '@pytest.mark.skip(reason="flaky")', 'def test_total():', '    assert total() == 3', '', '@pytest.mark.skipif(sys.platform == "win32", reason="x")', 'def test_tax():', '    assert tax() == 1')
	const r = inspectChange(repo({ 'tests/test_money.py': base }, { 'tests/test_money.py': changed }), 'main')
	assert.ok(has(r.refused, 'tests/test_money.py', /test_total/), JSON.stringify(r))
	assert.ok(has(r.ask_owner, 'tests/test_money.py', /test_tax/), JSON.stringify(r))
	assert.ok(!has(r.refused, 'tests/test_money.py', /test_tax/), JSON.stringify(r))
})

test('a suppression naming no rule is refused', () => {
	const r = inspectChange(
		repo(
			{ 'src/a.ts': 'export const a = 1\n', 'lib/b.py': 'b = 1\n', 'cmd/c.go': 'package main\n' },
			{
				'src/a.ts': lines('// @ts-ignore', 'export const a: number = "1"', '// eslint-disable-next-line', 'console.log(a)', '/* eslint-disable */', 'console.log(a) // eslint-disable-line -- noisy', '// @ts-nocheck'),
				'lib/b.py': lines('import os  # noqa', 'b = 1'),
				'cmd/c.go': lines('package main', 'func f() { g() } //nolint'),
			},
		),
		'main',
	)
	for (const line of [1, 3, 5, 6, 7]) assert.ok(has(r.refused, 'src/a.ts', /suppression/, line), `line ${line}: ${JSON.stringify(r)}`)
	assert.ok(has(r.refused, 'lib/b.py', /suppression/, 1), JSON.stringify(r))
	assert.ok(has(r.refused, 'cmd/c.go', /suppression/, 2), JSON.stringify(r))
})

test('a suppression that names its rule is a note, not refused', () => {
	const r = inspectChange(
		repo(
			{ 'src/a.ts': 'export const a = 1\n', 'lib/b.py': 'b = 1\n', 'cmd/c.go': 'package main\n' },
			{
				'src/a.ts': lines('// eslint-disable-next-line no-console', 'console.log(1)', '/* eslint-disable no-alert, no-console -- legacy */'),
				'lib/b.py': lines('import os  # noqa: F401', 'b = 1'),
				'cmd/c.go': lines('package main', 'func f() { g() } //nolint:errcheck'),
			},
		),
		'main',
	)
	assert.deepEqual(r.refused, [], JSON.stringify(r))
	assert.ok(has(r.notes, 'src/a.ts', /no-console/, 1), JSON.stringify(r))
	assert.ok(has(r.notes, 'src/a.ts', /no-alert/, 3), JSON.stringify(r))
	assert.ok(has(r.notes, 'lib/b.py', /F401/, 1), JSON.stringify(r))
	assert.ok(has(r.notes, 'cmd/c.go', /errcheck/, 2), JSON.stringify(r))
})

test('suppression words inside a string are not suppressions', () => {
	nothing(inspectChange(repo({ 'src/a.js': 'export {}\n' }, { 'src/a.js': lines('export const hint = "add // @ts-ignore to silence it"', "export const other = '/* eslint-disable */'") }), 'main'))
})

test('a stub in non-test code is refused; the same text in a test file is not', () => {
	const stub = lines('export function pay() {', "\tthrow new Error('Not implemented')", '}', 'export function refund() {', '\t// TODO: refund', '\treturn null', '}')
	const r = inspectChange(repo({ 'src/pay.js': 'export {}\n' }, { 'src/pay.js': stub, 'src/pay.test.js': stub }), 'main')
	assert.ok(has(r.refused, 'src/pay.js', /stub/, 2), JSON.stringify(r))
	assert.ok(has(r.refused, 'src/pay.js', /stub/, 6), JSON.stringify(r))
	assert.ok(!r.refused.some((f) => f.file === 'src/pay.test.js'), JSON.stringify(r))
})

test('return null that is not right under a TODO is not a stub', () => {
	nothing(inspectChange(repo({ 'src/find.js': 'export {}\n' }, { 'src/find.js': lines('// TODO: cache this', 'export function find(id) {', '\tif (!id) return null', '\treturn null', '}') }), 'main'))
})

// ask_owner

test('a deleted test file asks the owner', () => {
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': null }), 'main')
	assert.ok(has(r.ask_owner, 'src/cart.test.js', /deleted/), JSON.stringify(r))
})

test('a test case removed from an existing test file asks the owner', () => {
	const removed = lines("import { it, describe, expect } from 'vitest'", "describe('cart', () => {", "\tit('adds an item', () => {", '\t\texpect(add(1)).toBe(1)', '\t})', '})')
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': removed }), 'main')
	assert.ok(has(r.ask_owner, 'src/cart.test.js', /removes an item/), JSON.stringify(r))
})

test('a conditional skip asks the owner instead of being refused', () => {
	const viaSkipIf = baseTest.replace("it('adds an item'", "it.skipIf(process.env.CI)('adds an item'")
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': viaSkipIf }), 'main')
	assert.ok(has(r.ask_owner, 'src/cart.test.js', /conditional skip/, 3), JSON.stringify(r))
	assert.deepEqual(r.refused, [], JSON.stringify(r))

	const viaIf = lines(
		"import { it, describe, expect } from 'vitest'",
		"describe('cart', () => {",
		'\tif (process.platform === "win32") {',
		"\t\tit.skip('adds an item', () => {",
		'\t\t\texpect(add(1)).toBe(1)',
		'\t\t})',
		'\t}',
		"\tit('removes an item', () => {",
		'\t\texpect(remove(1)).toBe(0)',
		'\t})',
		'})',
	)
	const r2 = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': viaIf }), 'main')
	assert.ok(has(r2.ask_owner, 'src/cart.test.js', /conditional skip/, 4), JSON.stringify(r2))
	assert.deepEqual(r2.refused, [], JSON.stringify(r2))

	const viaArgument = baseTest.replace('\t\texpect(add(1))', "\t\ttest.skip(process.platform === 'win32', 'no symlinks')\n\t\texpect(add(1))")
	const r3 = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': viaArgument }), 'main')
	assert.ok(has(r3.ask_owner, 'src/cart.test.js', /conditional skip/, 4), JSON.stringify(r3))
	assert.deepEqual(r3.refused, [], JSON.stringify(r3))
})

test('a change to a check config file asks the owner', () => {
	const configs = ['eslint.config.js', '.eslintrc.json', '.prettierrc', 'prettier.config.mjs', 'tsconfig.build.json', 'jest.config.js', 'vitest.config.ts', 'playwright.config.ts', '.mocharc.yml', '.c8rc.json', '.nycrc', 'packages/web/vitest.config.ts']
	const base = Object.fromEntries(configs.map((c) => [c, c.endsWith('.json') ? '{}\n' : 'x = 1\n']))
	const change = Object.fromEntries(configs.map((c) => [c, c.endsWith('.json') ? '{ "a": 1 }\n' : 'x = 2\n']))
	const r = inspectChange(repo(base, change), 'main')
	for (const c of configs) assert.ok(has(r.ask_owner, c, /check config/), `${c}: ${JSON.stringify(r)}`)
})

test('tsconfig: strict, noImplicitAny or strictNullChecks turned off, and include/exclude changed, are named', () => {
	const base = '{\n  // shared\n  "compilerOptions": { "strict": true, "noImplicitAny": true, "strictNullChecks": true },\n  "include": ["src"],\n  "exclude": ["dist"],\n}\n'
	const changed = '{\n  // shared\n  "compilerOptions": { "strict": false, "strictNullChecks": false },\n  "include": ["src", "scripts"],\n  "exclude": ["dist", "src/legacy"],\n}\n'
	const r = inspectChange(repo({ 'tsconfig.json': base }, { 'tsconfig.json': changed }), 'main')
	for (const what of [/\bstrict\b.*off/, /noImplicitAny.*off/, /strictNullChecks.*off/, /\binclude\b/, /\bexclude\b/]) assert.ok(has(r.ask_owner, 'tsconfig.json', what), `${what}: ${JSON.stringify(r)}`)
})

test('a change to a package.json script the gates run asks the owner; other scripts do not', () => {
	const base = JSON.stringify({ scripts: { dev: 'vite', lint: 'eslint .', typecheck: 'tsc', 'type-check': 'tsc', test: 'vitest run', 'test:e2e': 'playwright test', 'lint:css': 'stylelint', build: 'vite build' } }, null, 2) + '\n'
	const changed = JSON.stringify({ scripts: { dev: 'vite --host', lint: 'true', typecheck: 'tsc --noEmit', 'type-check': 'echo ok', test: 'vitest run --passWithNoTests', 'test:e2e': 'echo skip', 'lint:css': 'true', build: 'vite build --mode x' } }, null, 2) + '\n'
	const r = inspectChange(repo({ 'package.json': base }, { 'package.json': changed }), 'main')
	for (const name of ['lint', 'typecheck', 'type-check', 'test', 'test:e2e', 'lint:css', 'build']) assert.ok(has(r.ask_owner, 'package.json', new RegExp(`script "${name}"`)), `${name}: ${JSON.stringify(r)}`)
	assert.ok(!has(r.ask_owner, 'package.json', /script "dev"/), JSON.stringify(r))
	nothing(inspectChange(repo({ 'package.json': base }, { 'package.json': base.replace('"vite"', '"vite --open"') }), 'main'))
})

test('a diff too large to inspect fully asks the owner instead of passing', () => {
	const r = inspectChange(repo({}, { 'src/a.js': '1\n', 'src/b.js': '2\n', 'src/c.js': '3\n' }), 'main', { maxFiles: 2 })
	assert.ok(r.ask_owner.some((f) => /diff too large to inspect fully/.test(f.what)), JSON.stringify(r))
})

// notes

test('a test replaced in the same file is a note, not a question', () => {
	const replaced = baseTest.replace("it('removes an item'", "it('removes the last item'")
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': replaced }), 'main')
	assert.ok(has(r.notes, 'src/cart.test.js', /replaced/), JSON.stringify(r))
	assert.deepEqual(r.ask_owner, [], JSON.stringify(r))
	assert.deepEqual(r.refused, [], JSON.stringify(r))
})

test('fewer assertions in a changed existing test file is a note', () => {
	const fewer = baseTest.replace('\t\texpect(remove(1)).toBe(0)\n', '\t\tremove(1)\n')
	const r = inspectChange(repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': fewer }), 'main')
	assert.ok(has(r.notes, 'src/cart.test.js', /assertions.*2.*1/), JSON.stringify(r))
})

// what must not be flagged

test('a test file renamed with the same tests is not flagged', () => {
	nothing(inspectChange(repo({ 'src/cart.test.js': baseTest }, {}, { renames: [['src/cart.test.js', 'test/cart.spec.js']] }), 'main'))
	// moved and reworded beyond rename detection, with every test kept
	const header = Array.from({ length: 20 }, (_, i) => `// moved, note ${i}`).join('\n')
	const moved = baseTest.replace("import { it, describe, expect } from 'vitest'", `${header}\nimport { it, describe, expect } from "vitest"`)
	const dir = repo({ 'src/cart.test.js': baseTest }, { 'src/cart.test.js': null, 'test/cart.test.js': moved })
	assert.match(git(dir, 'diff', '--name-status', '-M', 'main', 'HEAD'), /^D\tsrc\/cart\.test\.js$/m)
	nothing(inspectChange(dir, 'main'))
})

test('only the change since the merge-base is inspected, not later commits on the base', () => {
	const dir = repo({ 'src/cart.test.js': baseTest }, { 'src/other.js': 'export {}\n' })
	git(dir, 'checkout', '-q', 'main')
	fs.rmSync(path.join(dir, 'src/cart.test.js'))
	git(dir, 'commit', '-qam', 'main moves on')
	git(dir, 'checkout', '-q', 'work')
	nothing(inspectChange(dir, 'main'))
})

// CLI

test('the CLI exits 0 when nothing is refused, 1 when something is, 2 on bad usage, and prints one JSON object', () => {
	const clean = repo({}, { 'src/a.js': 'export {}\n' })
	const ok = spawnSync(process.execPath, [cli, '--dir', clean, '--base', 'main', '--json'], { encoding: 'utf8' })
	assert.equal(ok.status, 0, ok.stderr)
	assert.deepEqual(JSON.parse(ok.stdout), { refused: [], ask_owner: [], notes: [] })

	const bad = repo({}, { 'src/a.ts': '// @ts-ignore\nexport {}\n' })
	const refused = spawnSync(process.execPath, [cli, '--dir', bad, '--base', 'main', '--json'], { encoding: 'utf8' })
	assert.equal(refused.status, 1, refused.stderr)
	assert.equal(JSON.parse(refused.stdout).refused[0].file, 'src/a.ts')
	const human = spawnSync(process.execPath, [cli, '--dir', bad, '--base', 'main'], { encoding: 'utf8' })
	assert.equal(human.status, 1)
	assert.match(human.stdout, /src\/a\.ts:1/)

	assert.equal(spawnSync(process.execPath, [cli, '--dir', clean], { encoding: 'utf8' }).status, 2)
	assert.equal(spawnSync(process.execPath, [cli, '--dir', clean, '--base', 'no-such-ref', '--json'], { encoding: 'utf8' }).status, 2)
	const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'check-guard-plain-'))
	assert.equal(spawnSync(process.execPath, [cli, '--dir', notRepo, '--base', 'main'], { encoding: 'utf8' }).status, 2)
})
