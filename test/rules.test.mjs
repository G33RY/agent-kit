import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
	add,
	retire,
	emptyStore,
	render,
	line,
	similarity,
	usedChars,
	roleUsedChars,
	roleBlock,
	checklist,
	checklistBlock,
	importRules,
	save,
	listBackups,
	main,
	DuplicateError,
	UsageError,
	DEFAULT_BUDGET,
	ROLE_BUDGET,
	MAX_BACKUPS,
} from '../bin/rules.mjs'

const now = new Date('2026-12-27T10:00:00Z')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rules-test-'))
const cli = path.resolve(import.meta.dirname, '../bin/rules.mjs')
// Every run gets its own manifest and learning paths, so no test touches a real install.
const isolated = (dir, extra = {}) => ({ AGENT_KIT_RULES_DIR: dir, AGENT_KIT_MANIFEST: path.join(dir, 'no-manifest.json'), AGENT_KIT_LEARNING_DIR: path.join(dir, 'learning'), ...extra })
const runWith = (dir, { env = {}, cwd } = {}, ...args) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, OPENCODE_SESSION_ID: 'ses_test', ...isolated(dir, env) }, cwd, encoding: 'utf8' })
const run = (dir, ...args) => runWith(dir, {}, ...args)
const capture = () => {
	const lines = []
	const out = (l) => lines.push(l)
	out.text = () => lines.join('\n')
	return out
}
const storeOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'owner-rules.json'), 'utf8'))
const writeStore = (dir, store) => fs.writeFileSync(path.join(dir, 'owner-rules.json'), JSON.stringify(store))

test('adding a rule makes it live with id, scope, date and source', () => {
	const { store, result } = add(emptyStore(), { text: 'Ask before adding a dependency the project does not have.', scope: 'global', kind: 'learn', ref: 'ses_1', now })
	assert.equal(result.entry.id, 'O1')
	assert.match(render(store), /- O1 \(global; 2026-12-27, learn\): Ask before adding a dependency the project does not have\.\n$/)
})

test('a near-duplicate is refused until the caller says merge, supersede or distinct', () => {
	let { store } = add(emptyStore(), { text: 'Always run the production build before you report done.', scope: 'global', now })
	assert.throws(() => add(store, { text: 'Always run the production build before you report it done.', scope: 'global', now }), DuplicateError)
	;({ store } = add(store, { text: 'Always run the production build before you report it done.', scope: 'global', mergeInto: 'O1', kind: 'chat', now }))
	assert.equal(store.entries.length, 1)
	assert.equal(store.entries[0].sources.length, 2)
})

test('superseding retires the old rule into history, keeps its sources and the live file shows only the new one', () => {
	let { store } = add(emptyStore(), { text: 'Use npm for every new project.', scope: 'global', quote: 'use npm', now })
	;({ store } = add(store, { text: 'Use pnpm for every new project.', scope: 'global', supersedes: ['O1'], quote: 'actually pnpm', now }))
	const live = render(store)
	assert.doesNotMatch(live, /O1/)
	assert.match(live, /O2 .*pnpm/)
	assert.equal(store.entries[0].status, 'superseded')
	assert.equal(store.entries[0].supersededBy, 'O2')
	assert.deepEqual(store.entries[1].sources.map((s) => s.quote), ['use npm', 'actually pnpm'])
})

test('retiring needs a reason and keeps the entry as history', () => {
	let { store } = add(emptyStore(), { text: 'Write all UI copy in Hungarian.', scope: 'project:acme/x', now })
	assert.throws(() => retire(store, { id: 'O1', now }), UsageError)
	;({ store } = retire(store, { id: 'O1', reason: 'owner: no longer true', now }))
	assert.equal(store.entries[0].status, 'retired')
	assert.match(render(store), /\(none yet\)/)
})

test('rule text limits and scope forms are enforced', () => {
	assert.throws(() => add(emptyStore(), { text: 'too short', scope: 'global', now }), UsageError)
	assert.throws(() => add(emptyStore(), { text: 'x'.repeat(401), scope: 'global', now }), UsageError)
	assert.throws(() => add(emptyStore(), { text: 'A perfectly good rule here.', scope: 'everywhere', now }), UsageError)
	assert.throws(() => add(emptyStore(), { text: 'A perfectly good rule here.', scope: 'global', kind: 'model', now }), UsageError)
})

test('project scope resolves to the origin remote, so every worktree of a repo shares it', () => {
	const repo = tmp()
	execFileSync('git', ['init', '-q', repo])
	execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:Acme/shop.git'])
	const { result } = add(emptyStore(), { text: 'Keep prices in integer cents.', scope: 'project', cwd: repo, now })
	assert.equal(result.entry.scope, 'project:Acme/shop')
})

test('similarity is word Jaccard', () => {
	assert.equal(similarity('a b c', 'a b c'), 1)
	assert.equal(similarity('a b', 'c d'), 0)
})

test('CLI: add, duplicate exit code 3, budget report, check and drift detection', () => {
	const dir = tmp()
	let r = run(dir, 'add', '--text', 'Quote the exit code of every check you report.', '--scope', 'global')
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /added: - O1 \(global; \d{4}-\d\d-\d\d, learn\)/)
	assert.match(r.stdout, new RegExp(`budget: \\d+/${DEFAULT_BUDGET}`))
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'owner-rules.json'))).entries[0].sources[0].ref, 'ses_test')
	r = run(dir, 'add', '--text', 'Quote the exit code of every check you report!', '--scope', 'global')
	assert.equal(r.status, 3)
	assert.match(r.stdout, /O1/)
	assert.equal(run(dir, 'check').status, 0)
	fs.appendFileSync(path.join(dir, 'owner-rules.md'), '- hand edit\n')
	assert.equal(run(dir, 'check').status, 1)
	assert.equal(run(dir, 'render').status, 0)
	assert.equal(run(dir, 'check').status, 0)
})

test('over budget: the owner rule is still saved and the reply is told to propose a consolidation', () => {
	const dir = tmp()
	const lines = []
	const store = { ...emptyStore(60) }
	fs.writeFileSync(path.join(dir, 'owner-rules.json'), JSON.stringify(store))
	const code = main(['add', '--text', 'Explain every trade-off in one short sentence.', '--scope', 'global'], { AGENT_KIT_RULES_DIR: dir }, (l) => lines.push(l))
	assert.equal(code, 0)
	assert.match(lines.join('\n'), /OVER BUDGET/)
	assert.equal(main(['check'], { AGENT_KIT_RULES_DIR: dir }, () => {}), 4)
	assert.ok(usedChars(JSON.parse(fs.readFileSync(path.join(dir, 'owner-rules.json')))) > 60)
})

test('concurrent writers never lose a rule', async () => {
	const dir = tmp()
	const texts = Array.from({ length: 8 }, (_, i) => `Rule number ${i} about topic ${'abcdefgh'[i]} stays distinct ${i * 7919}.`)
	const procs = texts.map(
		(t) =>
			new Promise((resolve) => {
				const p = spawn(process.execPath, [cli, 'add', '--distinct', '--text', t, '--scope', 'global'], { env: { ...process.env, ...isolated(dir) } })
				p.on('close', resolve)
			}),
	)
	const codes = await Promise.all(procs)
	assert.deepEqual(codes, texts.map(() => 0))
	const s = JSON.parse(fs.readFileSync(path.join(dir, 'owner-rules.json')))
	assert.equal(s.entries.length, 8)
	assert.equal(new Set(s.entries.map((e) => e.id)).size, 8)
})

// ---- roles ----

const PLANNER_RULE = 'Ask the owner before you split a feature into phases.'
const EXIT_CODE_RULE = 'Quote the exit code of every check you report.'

test('a role rule is saved with its role and shows it in its line; role "all" keeps the old line', () => {
	let { store, result } = add(emptyStore(), { text: PLANNER_RULE, scope: 'global', role: 'planner', kind: 'chat', now })
	assert.equal(result.entry.role, 'planner')
	assert.equal(line(result.entry), `- O1 (global, planner; 2026-12-27, chat): ${PLANNER_RULE}`)
	;({ store, result } = add(store, { text: EXIT_CODE_RULE, scope: 'global', kind: 'chat', now }))
	assert.equal(result.entry.role, 'all')
	assert.equal(line(result.entry), `- O2 (global; 2026-12-27, chat): ${EXIT_CODE_RULE}`)
	const old = { id: 'O3', text: 'A rule saved before roles existed.', scope: 'project:acme/shop', status: 'active', sources: [{ kind: 'learn', date: '2026-12-01' }] }
	assert.equal(line(old), '- O3 (project acme/shop; 2026-12-01, learn): A rule saved before roles existed.')
	assert.throws(() => add(emptyStore(), { text: 'A perfectly good rule here.', scope: 'global', role: 'designer', now }), UsageError)
	for (const role of ['planner', 'builder', 'reviewer', 'usability-reviewer', 'research', 'all']) {
		assert.equal(add(emptyStore(), { text: 'A perfectly good rule here.', scope: 'global', role, now }).result.entry.role, role)
	}
})

test('the live file and its budget hold only role "all" rules; a role has its own budget count', () => {
	let { store } = add(emptyStore(), { text: PLANNER_RULE, scope: 'global', role: 'planner', now })
	;({ store } = add(store, { text: EXIT_CODE_RULE, scope: 'global', now }))
	const live = render(store)
	assert.doesNotMatch(live, /O1/)
	assert.match(live, new RegExp(`- O2 \\(global; 2026-12-27, learn\\): ${EXIT_CODE_RULE}\\n$`))
	assert.equal(usedChars(store), line(store.entries[1]).length + 1)
	assert.equal(roleUsedChars(store, 'planner'), `- O1: ${PLANNER_RULE}`.length + 1)
})

test('roleBlock and checklist give a role its own active rules, with project rules only for their project', () => {
	let { store } = add(emptyStore(), { text: 'Check every form keeps its input after an error.', scope: 'global', role: 'reviewer', now })
	;({ store } = add(store, { text: 'Prices in this shop are integer cents; flag any float.', scope: 'project:acme/shop', role: 'reviewer', now }))
	;({ store } = add(store, { text: 'Other repository rule that never shows in the shop.', scope: 'project:acme/other', role: 'reviewer', now }))
	;({ store } = add(store, { text: PLANNER_RULE, scope: 'global', role: 'planner', now }))
	;({ store } = add(store, { text: 'A retired reviewer rule that must not appear.', scope: 'global', role: 'reviewer', now }))
	;({ store } = retire(store, { id: 'O5', reason: 'owner: drop it', now }))
	;({ store } = add(store, { text: EXIT_CODE_RULE, scope: 'global', now }))
	const rules = store.entries.filter((e) => e.status === 'active')

	assert.equal(roleBlock(rules, 'planner'), `## The owner's rules for this role\n\n- O4: ${PLANNER_RULE}\n`)
	assert.equal(roleBlock(rules, 'builder'), '')
	assert.equal(roleBlock(rules, 'reviewer', { project: 'acme/shop' }), "## The owner's rules for this role\n\n- O1: Check every form keeps its input after an error.\n- O2: Prices in this shop are integer cents; flag any float.\n")

	assert.deepEqual(checklist(rules, 'reviewer'), [{ id: 'O1', text: 'Check every form keeps its input after an error.' }])
	const items = checklist(rules, 'reviewer', { project: 'acme/shop' })
	assert.deepEqual(
		items.map((i) => i.id),
		['O1', 'O2'],
	)
	assert.deepEqual(checklist(rules, 'usability-reviewer'), [])
	assert.deepEqual(checklist(rules, 'planner'), [], 'only reviewing roles answer a checklist')
	assert.equal(
		checklistBlock(items),
		'## Checklist\n\nAnswer every line in `checklist`, by its id, with pass, fail or n/a and your evidence; a review that skips a line is rejected.\n\n- O1: Check every form keeps its input after an error.\n- O2: Prices in this shop are integer cents; flag any float.\n',
	)
	assert.equal(checklistBlock([]), '')
})

const longRule = (i) => `Rule ${'abcdefgh'[i]} ${Array.from({ length: 55 }, (_, k) => `w${i}x${k}`).join(' ')}.`

test('over a role budget: the rule is still saved, the reply is told to propose a consolidation, check exits 4', () => {
	const dir = tmp()
	let store = emptyStore()
	for (let i = 0; i < 4; i++) ({ store } = add(store, { text: longRule(i), scope: 'global', role: 'planner', now }))
	assert.ok(roleUsedChars(store, 'planner') <= ROLE_BUDGET)
	writeStore(dir, store)
	const out = capture()
	const code = main(['add', '--text', longRule(4), '--scope', 'global', '--role', 'planner'], isolated(dir), out, { runInstaller: () => {} })
	assert.equal(code, 0)
	assert.match(out.text(), new RegExp(`OVER BUDGET for the planner: \\d+/${ROLE_BUDGET} characters`))
	assert.match(out.text(), /propose to the owner which planner rules to merge or retire/)
	assert.match(out.text(), new RegExp(`^budget: 0/${DEFAULT_BUDGET} characters$`, 'm'), 'role rules do not count against the live file budget')
	assert.equal(storeOf(dir).entries.length, 5)
	assert.equal(main(['check'], isolated(dir), () => {}), 4)
})

// ---- refreshing agent prompts ----

function fakeKit(installScript) {
	const kit = tmp()
	fs.writeFileSync(path.join(kit, 'install.mjs'), installScript)
	const manifest = path.join(tmp(), 'manifest.json')
	fs.writeFileSync(manifest, JSON.stringify({ kitRepo: kit }))
	return { kit, manifest }
}

test('a change to a role rule runs the installer refresh; a change to an "all" rule does not', () => {
	const dir = tmp()
	const { kit, manifest } = fakeKit('')
	const calls = []
	const deps = { runInstaller: (repo, args) => calls.push([repo, args]) }
	const env = isolated(dir, { AGENT_KIT_MANIFEST: manifest })
	const out = capture()
	main(['add', '--text', EXIT_CODE_RULE, '--scope', 'global'], env, out, deps)
	assert.equal(calls.length, 0)
	main(['add', '--text', PLANNER_RULE, '--scope', 'global', '--role', 'planner'], env, out, deps)
	assert.deepEqual(calls, [[kit, ['refresh']]])
	assert.match(out.text(), /agent prompts refreshed/)
	main(['retire', 'O1', '--reason', 'owner: not needed'], env, out, deps)
	assert.equal(calls.length, 1)
	main(['retire', 'O2', '--reason', 'owner: not needed'], env, out, deps)
	assert.equal(calls.length, 2)
})

test('the CLI runs install.mjs refresh from the kit repository the manifest names', () => {
	const dir = tmp()
	const { kit, manifest } = fakeKit("import fs from 'node:fs'\nfs.writeFileSync(new URL('./ran.txt', import.meta.url), process.argv.slice(2).join(' '))\n")
	const r = runWith(dir, { env: { AGENT_KIT_MANIFEST: manifest } }, 'add', '--text', 'Check every form keeps its input after an error.', '--scope', 'global', '--role', 'reviewer')
	assert.equal(r.status, 0, r.stdout)
	assert.equal(fs.readFileSync(path.join(kit, 'ran.txt'), 'utf8'), 'refresh')
	assert.match(r.stdout, /added: - O1 \(global, reviewer; \d{4}-\d\d-\d\d, learn\)/)
	assert.match(r.stdout, /reviewer budget: \d+\/1500 characters/)
})

test('without a manifest, or when refresh fails, the role rule is saved and the warning says how to fix it', () => {
	const dir = tmp()
	let r = run(dir, 'add', '--text', 'Run the unit tests before every hand-over.', '--scope', 'global', '--role', 'builder')
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /NOT REFRESHED: the role rule is saved, but agent prompts were not refreshed: no installer manifest at /)
	assert.match(r.stdout, /run install\.sh apply from a kit checkout/)
	assert.equal(storeOf(dir).entries[0].role, 'builder')

	const { manifest } = fakeKit("process.stderr.write('refresh exploded\\n')\nprocess.exit(1)\n")
	r = runWith(dir, { env: { AGENT_KIT_MANIFEST: manifest } }, 'add', '--text', 'Name every new module after the one job it does.', '--scope', 'global', '--role', 'builder')
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /NOT REFRESHED: .*refresh failed: refresh exploded/)
	assert.equal(storeOf(dir).entries.length, 2)
})

// ---- export ----

const promoted = (candidate, lesson) => ({ at: '2026-12-20T10:00:00.000Z', candidate, lesson, role: 'builder', decision: 'promoted', reason: 'fixed the replay' })
const writeDecisions = (dir, list) => {
	fs.mkdirSync(path.join(dir, 'learning'), { recursive: true })
	fs.writeFileSync(path.join(dir, 'learning', 'decisions.jsonl'), list.map((d) => `${JSON.stringify(d)}\n`).join(''))
}

test('export writes the owner rules and the promoted system rules to one JSON file', () => {
	const dir = tmp()
	assert.equal(run(dir, 'add', '--text', EXIT_CODE_RULE, '--scope', 'global').status, 0)
	writeDecisions(dir, [promoted('aaaaaaaaaa', 'Read the failing test output before changing code.'), { ...promoted('bbbbbbbbbb', 'A lesson the gate turned down.'), decision: 'rejected' }])
	const outDir = tmp()
	const file = path.join(outDir, 'learnings.json')
	let r = run(dir, 'export', '--out', file)
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /exported .*learnings\.json: 1 owner rules \(1 active\) and 1 system rules/)
	const data = JSON.parse(fs.readFileSync(file, 'utf8'))
	assert.equal(data.kind, 'agent-kit-learnings')
	assert.equal(data.version, 1)
	assert.ok(Number.isFinite(Date.parse(data.exportedAt)))
	assert.deepEqual(data.ownerRules, storeOf(dir))
	assert.deepEqual(data.systemRules, [promoted('aaaaaaaaaa', 'Read the failing test output before changing code.')])

	r = runWith(dir, { cwd: outDir }, 'export')
	assert.equal(r.status, 0, r.stdout)
	assert.ok(fs.existsSync(path.join(outDir, `agent-kit-learnings-${new Date().toISOString().slice(0, 10)}.json`)))
})

test('a lesson the gate retired is neither exported nor rendered into the system rules on import', () => {
	const a = tmp()
	run(a, 'add', '--text', EXIT_CODE_RULE, '--scope', 'global')
	const retired = { at: '2026-12-21T10:00:00.000Z', candidate: 'dddddddddd', lesson: 'A lesson that stopped preventing its failure.', role: 'builder', decision: 'retired', reason: 'no longer prevents its failure' }
	writeDecisions(a, [promoted('aaaaaaaaaa', 'Read the failing test output before changing code.'), promoted('dddddddddd', 'A lesson that stopped preventing its failure.'), retired])
	const file = path.join(tmp(), 'learnings.json')
	assert.equal(run(a, 'export', '--out', file).status, 0)
	assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).systemRules.map((d) => d.candidate), ['aaaaaaaaaa'])

	const c = tmp()
	run(c, 'add', '--text', 'Use pnpm for every new project.', '--scope', 'global')
	writeDecisions(c, [promoted('dddddddddd', 'A lesson that stopped preventing its failure.'), retired])
	assert.equal(run(c, 'import', file).status, 0)
	const rules = fs.readFileSync(path.join(c, 'system-rules.md'), 'utf8')
	assert.match(rules, /Read the failing test output before changing code\./)
	assert.doesNotMatch(rules, /stopped preventing its failure/)
})

test('export refuses to write inside a git work tree unless --force, and says why', () => {
	const dir = tmp()
	run(dir, 'add', '--text', EXIT_CODE_RULE, '--scope', 'global')
	const repo = tmp()
	execFileSync('git', ['init', '-q', repo])
	let r = run(dir, 'export', '--out', path.join(repo, 'sub', 'learnings.json'))
	assert.equal(r.status, 2)
	assert.match(r.stdout, /refusing to write .* inside the git repository .*learnings never go into a repository/)
	assert.equal(fs.existsSync(path.join(repo, 'sub')), false)
	r = runWith(dir, { cwd: repo }, 'export')
	assert.equal(r.status, 2, 'the default file in a repository checkout is refused too')
	assert.deepEqual(fs.readdirSync(repo), ['.git'])
	r = run(dir, 'export', '--out', path.join(repo, 'learnings.json'), '--force')
	assert.equal(r.status, 0, r.stdout)
	assert.ok(fs.existsSync(path.join(repo, 'learnings.json')))
})

// ---- import ----

const entry = (id, text, extra = {}) => ({
	id,
	text,
	scope: 'global',
	role: 'all',
	status: 'active',
	created: '2026-12-01',
	updated: '2026-12-01',
	updatedAt: '2026-12-01T09:00:00.000Z',
	sources: [{ kind: 'learn', date: '2026-12-01' }],
	...extra,
})
const storeWith = (...entries) => ({ ...emptyStore(), nextId: Math.max(0, ...entries.map((e) => Number(e.id.slice(1)))) + 1, entries })

test('import adds a rule absent here with its own dates, renumbering it when its id is taken, and keeps links', () => {
	const local = storeWith(entry('O1', 'Use pnpm for every new project.'))
	const incoming = storeWith(
		entry('O1', 'Keep prices in integer cents everywhere.', { status: 'superseded', supersededBy: 'O2' }),
		entry('O2', 'Keep prices in integer cents, rounded half up.', { created: '2026-11-20', supersedes: ['O1'], role: 'reviewer' }),
	)
	const { store, result } = importRules(local, incoming, { now })
	assert.deepEqual(result.added, [
		{ id: 'O3', from: 'O1' },
		{ id: 'O2', from: 'O2' },
	])
	assert.equal(store.nextId, 4)
	const byId = Object.fromEntries(store.entries.map((e) => [e.id, e]))
	assert.equal(byId.O1.text, 'Use pnpm for every new project.')
	assert.equal(byId.O3.text, 'Keep prices in integer cents everywhere.')
	assert.equal(byId.O3.supersededBy, 'O2')
	assert.deepEqual(byId.O2.supersedes, ['O3'])
	assert.equal(byId.O2.created, '2026-11-20')
	assert.equal(byId.O2.updatedAt, '2026-12-01T09:00:00.000Z')
	assert.equal(byId.O2.role, 'reviewer')
	assert.deepEqual(byId.O2.sources, [
		{ kind: 'learn', date: '2026-12-01' },
		{ kind: 'import', date: '2026-12-27' },
	])
	assert.deepEqual(importRules(store, incoming, { now }).result.added, [], 'importing the same file again adds nothing')
})

test('import: the later change wins both ways, a newer local change is never overwritten, same time is skipped', () => {
	const local = storeWith(
		entry('O1', 'Use pnpm for every new project.'),
		entry('O2', 'Write all UI copy in plain English.', { status: 'retired', updatedAt: '2026-12-20T09:00:00.000Z', retired: { kind: 'learn', date: '2026-12-20', reason: 'owner: drop it' } }),
		entry('O3', 'Keep prices in integer cents everywhere.'),
		entry('O4', 'Name every module after its single job.', { updated: '2026-12-05', updatedAt: '2026-12-05T10:00:00.000Z' }),
	)
	const incoming = storeWith(
		entry('O1', 'Use pnpm for every new project.', { status: 'retired', updatedAt: '2026-12-15T09:00:00.000Z', retired: { kind: 'learn', date: '2026-12-15', reason: 'owner: switched' } }),
		entry('O2', 'Write all UI copy in plain English.', { updatedAt: '2026-12-10T09:00:00.000Z' }),
		entry('O3', 'Keep prices in integer cents everywhere.'),
		entry('O4', 'Name every module after its single job.', { updated: '2026-12-10', updatedAt: undefined, sources: [{ kind: 'chat', date: '2026-12-10' }] }),
	)
	delete incoming.entries[3].updatedAt
	const { store, result } = importRules(local, incoming, { now })
	assert.deepEqual(result.updated, ['O1', 'O4'])
	assert.deepEqual(result.keptLocal, ['O2'])
	assert.deepEqual(result.skipped, ['O3'])
	assert.deepEqual(result.added, [])
	const byId = Object.fromEntries(store.entries.map((e) => [e.id, e]))
	assert.equal(byId.O1.status, 'retired', 'the newer remote retirement wins')
	assert.equal(byId.O2.status, 'retired', 'the newer local retirement is not undone')
	assert.deepEqual(byId.O4.sources, [{ kind: 'chat', date: '2026-12-10' }], 'a rule without updatedAt is compared by its date')
	assert.equal(store.entries.length, 4)
})

test('import reports likely duplicates among added rules instead of failing', () => {
	const local = storeWith(entry('O1', 'Always run the production build before you report done.'))
	const incoming = storeWith(entry('O7', 'Always run the production build before you report it done.'))
	const { store, result } = importRules(local, incoming, { now })
	assert.deepEqual(result.added, [{ id: 'O7', from: 'O7' }])
	assert.equal(result.duplicates.length, 1)
	assert.equal(result.duplicates[0].id, 'O7')
	assert.equal(result.duplicates[0].dupes[0].id, 'O1')
	assert.equal(store.nextId, 8)
})

test('CLI import: summary, system rules appended once and rendered, duplicates reported, bad files refused', () => {
	const a = tmp()
	const b = tmp()
	run(a, 'add', '--text', EXIT_CODE_RULE, '--scope', 'global')
	writeDecisions(a, [promoted('aaaaaaaaaa', 'Read the failing test output before changing code.')])
	const file = path.join(tmp(), 'learnings.json')
	assert.equal(run(a, 'export', '--out', file).status, 0)

	run(b, 'add', '--text', 'Use pnpm for every new project.', '--scope', 'global')
	writeDecisions(b, [{ ...promoted('cccccccccc', 'A lesson the gate turned down here.'), decision: 'rejected' }])
	let r = run(b, 'import', file)
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /imported .*: added 1, updated 0, kept-local 0, skipped 0/)
	assert.match(r.stdout, /added O2 \(O1 in the export; that id is taken here\): Quote the exit code/)
	assert.match(r.stdout, /system rules: added 1, skipped 0/)
	assert.match(r.stdout, /backed up as .*owner-rules-\d{8}-\d{6}\.json/)
	assert.match(fs.readFileSync(path.join(b, 'owner-rules.md'), 'utf8'), /- O2 \(global; .*\): Quote the exit code/)
	assert.match(fs.readFileSync(path.join(b, 'system-rules.md'), 'utf8'), /- For the builder: Read the failing test output before changing code\./)
	assert.equal(fs.readFileSync(path.join(b, 'learning', 'decisions.jsonl'), 'utf8').trim().split('\n').length, 2)

	r = run(b, 'import', file)
	assert.match(r.stdout, /added 0, updated 0, kept-local 0, skipped 1/)
	assert.match(r.stdout, /system rules: added 0, skipped 1/)
	assert.equal(fs.readFileSync(path.join(b, 'learning', 'decisions.jsonl'), 'utf8').trim().split('\n').length, 2)

	const c = tmp()
	run(c, 'add', '--text', 'Quote the exit code of every check you reported.', '--scope', 'global')
	r = run(c, 'import', file)
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /likely duplicates[^\n]*\n {2}O2 ~ O1 \[/)

	const bad = path.join(tmp(), 'bad.json')
	fs.writeFileSync(bad, JSON.stringify({ kind: 'something-else', version: 1 }))
	r = run(c, 'import', bad)
	assert.equal(r.status, 2)
	assert.match(r.stdout, /not an agent-kit learnings export/)
})

// ---- backups ----

test('every write backs up the store first and only the newest 30 backups are kept', () => {
	const dir = tmp()
	let store = emptyStore()
	for (let i = 0; i < MAX_BACKUPS + 6; i++) {
		;({ store } = add(store, { text: `Rule number ${i} about topic ${i * 7919} stays distinct.`, scope: 'global', distinct: true, now }))
		save(dir, store, { now: new Date(Date.UTC(2026, 11, 27, 10, 0, i)) })
	}
	const list = listBackups(dir)
	assert.equal(list.length, MAX_BACKUPS)
	assert.equal(list[0], 'owner-rules-20261227-100035.json', 'newest first')
	assert.equal(list.at(-1), 'owner-rules-20261227-100006.json')
	const newest = JSON.parse(fs.readFileSync(path.join(dir, 'backups', list[0]), 'utf8'))
	assert.equal(newest.entries.length, MAX_BACKUPS + 5, 'a backup is the store before the write')

	save(dir, store, { now: new Date(Date.UTC(2026, 11, 27, 10, 0, 35)) })
	assert.equal(listBackups(dir)[0], 'owner-rules-20261227-100035-1.json', 'two writes in one second keep both backups')

	const r = run(dir, 'backups')
	assert.equal(r.status, 0)
	assert.equal(r.stdout.trim().split('\n')[0], path.join(dir, 'backups', 'owner-rules-20261227-100035-1.json'))
})

test('restore puts a backup back and backs up the current store first', () => {
	const dir = tmp()
	run(dir, 'add', '--text', EXIT_CODE_RULE, '--scope', 'global')
	run(dir, 'add', '--text', 'Use pnpm for every new project.', '--scope', 'global')
	const [onlyBackup] = listBackups(dir)
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', onlyBackup), 'utf8')).entries.length, 1)
	let r = run(dir, 'restore', onlyBackup)
	assert.equal(r.status, 0, r.stdout)
	assert.match(r.stdout, /restored .*: 1 active rules/)
	assert.equal(storeOf(dir).entries.length, 1)
	assert.doesNotMatch(fs.readFileSync(path.join(dir, 'owner-rules.md'), 'utf8'), /pnpm/)
	const backups = listBackups(dir)
	assert.equal(backups.length, 2)
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', backups[0]), 'utf8')).entries.length, 2, 'the store before the restore is kept')
	r = run(dir, 'restore', 'owner-rules-19990101-000000.json')
	assert.equal(r.status, 2)
	assert.match(r.stdout, /no backup/)
})

// A session on its own OpenCode config: what `rules add` writes, and the home rules it must not touch.
function configHome() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-config-'))
	const home = path.join(root, 'home')
	const homeRules = path.join(home, '.config', 'opencode', 'rules', 'owner-rules.md')
	fs.mkdirSync(path.dirname(homeRules), { recursive: true })
	fs.writeFileSync(homeRules, '# Owner rules\n\n- O1 (global; 2026-01-01, chat): The owner wrote this.\n')
	const addRule = (env) => {
		const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AGENT_KIT_|XDG_CONFIG_HOME$|OPENCODE_CONFIG_DIR$)/.test(k)))
		return spawnSync(process.execPath, [cli, 'add', '--text', 'Name every test after the behaviour it checks.', '--scope', 'global'], { env: { ...clean, HOME: home, OPENCODE_SESSION_ID: 'ses_test', ...env }, cwd: root, encoding: 'utf8' })
	}
	return { root, homeRules, before: fs.readFileSync(homeRules), addRule }
}

test('with XDG_CONFIG_HOME set, rules add writes into that config and leaves the home rules file byte for byte unchanged', () => {
	const c = configHome()
	const xdg = path.join(c.root, 'xdg')
	const r = c.addRule({ XDG_CONFIG_HOME: xdg })
	assert.equal(r.status, 0, r.stderr + r.stdout)
	assert.match(fs.readFileSync(path.join(xdg, 'opencode', 'rules', 'owner-rules.md'), 'utf8'), /Name every test after the behaviour it checks\./)
	assert.deepEqual(fs.readFileSync(c.homeRules), c.before)
})

test('with OPENCODE_CONFIG_DIR set, rules add writes there, as OpenCode reads its config from there even when XDG_CONFIG_HOME is set', () => {
	const c = configHome()
	const dir = path.join(c.root, 'oc')
	const r = c.addRule({ OPENCODE_CONFIG_DIR: dir, XDG_CONFIG_HOME: path.join(c.root, 'xdg') })
	assert.equal(r.status, 0, r.stderr + r.stdout)
	assert.match(fs.readFileSync(path.join(dir, 'rules', 'owner-rules.md'), 'utf8'), /Name every test after the behaviour it checks\./)
	assert.ok(!fs.existsSync(path.join(c.root, 'xdg', 'opencode', 'rules')), 'nothing under XDG_CONFIG_HOME')
	assert.deepEqual(fs.readFileSync(c.homeRules), c.before)
})
