import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { load as loadRules, save as saveRules, add as addRule } from '../bin/rules.mjs'
import { paths, plan, apply, uninstall, refresh, applyOpenChamber, verify } from '../install.mjs'
import { renderText } from '../lib/render.mjs'

function sandbox({ agents, config } = {}) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-install-'))
	const p = paths(home, path.join(home, '.config', 'opencode'))
	fs.mkdirSync(p.oc, { recursive: true })
	if (config !== undefined) fs.writeFileSync(p.config, config)
	if (agents !== undefined) fs.writeFileSync(path.join(p.oc, 'AGENTS.md'), agents)
	return p
}
const quiet = { log: () => {}, deps: false }
const original = `${JSON.stringify({ websearch: { provider: 'random' } }, null, 2)}\n`

test('apply installs the Principles, /learn, the rules tool, an empty live rules file and the config entries', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const principles = fs.readFileSync(path.join(p.oc, 'AGENTS.md'), 'utf8')
	assert.match(principles, /^# Global rules/)
	assert.ok(principles.includes(`${p.rulesTool} add`), 'tool path rendered')
	assert.doesNotMatch(principles, /\{\{RULES\}\}/)
	assert.ok(fs.existsSync(path.join(p.oc, 'commands', 'learn.md')))
	assert.match(fs.readFileSync(path.join(p.rulesDir, 'owner-rules.md'), 'utf8'), /# Owner rules/)
	const cfg = JSON.parse(fs.readFileSync(p.config, 'utf8'))
	assert.equal(cfg.websearch.provider, 'random')
	assert.deepEqual(cfg.instructions, [p.systemRules, path.join(p.rulesDir, 'owner-rules.md')])
	assert.match(fs.readFileSync(p.systemRules, 'utf8'), /# System rules[\s\S]*\(none yet\)/)
	assert.equal(cfg.permissions[0].resource, `${p.rulesTool} *`)
})

test('apply is idempotent', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const before = fs.readFileSync(p.config, 'utf8')
	assert.ok(plan(p).every((s) => s.kind === 'deps' || ['current', 'keep'].includes(s.state)))
	apply(p, quiet)
	assert.equal(fs.readFileSync(p.config, 'utf8'), before)
})

test('uninstall restores the machine exactly, but keeps owner rules data', async () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	await uninstall(p, quiet)
	assert.equal(fs.readFileSync(p.config, 'utf8'), original)
	assert.ok(!fs.existsSync(path.join(p.oc, 'AGENTS.md')))
	assert.ok(!fs.existsSync(path.join(p.oc, 'commands', 'learn.md')))
	assert.ok(!fs.existsSync(p.manifest))
	assert.ok(fs.existsSync(path.join(p.rulesDir, 'owner-rules.json')))
})

test('a global file the kit did not write blocks apply; --force backs it up and uninstall restores it', async () => {
	const p = sandbox({ agents: 'mine\n', config: original })
	assert.throws(() => apply(p, quiet), /blocked/)
	assert.equal(fs.readFileSync(path.join(p.oc, 'AGENTS.md'), 'utf8'), 'mine\n')
	apply(p, { ...quiet, force: true })
	await uninstall(p, quiet)
	assert.equal(fs.readFileSync(path.join(p.oc, 'AGENTS.md'), 'utf8'), 'mine\n')
})

test('an edit made after install (e.g. Settings → Behavior) blocks the next apply and survives uninstall', async () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	fs.appendFileSync(path.join(p.oc, 'AGENTS.md'), '- owner edit\n')
	assert.equal(plan(p).find((s) => s.target.endsWith('AGENTS.md')).state, 'blocked')
	await uninstall(p, quiet)
	assert.match(fs.readFileSync(path.join(p.oc, 'AGENTS.md'), 'utf8'), /owner edit/)
})

test('works without an existing opencode.json', async () => {
	const p = sandbox()
	apply(p, quiet)
	await uninstall(p, quiet)
	assert.ok(!fs.existsSync(p.config))
})

test("models are named by tier: agents get the owner's tiers, and a tier change reaches them on apply", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const tiers = JSON.parse(fs.readFileSync(p.tiers, 'utf8'))
	assert.match(fs.readFileSync(path.join(p.oc, 'agents', 'rules-keeper.md'), 'utf8'), new RegExp(`model: "${tiers.standard}"`))
	fs.writeFileSync(p.tiers, JSON.stringify({ ...tiers, strong: 'acme/big#max' }))
	apply(p, quiet)
	assert.match(fs.readFileSync(path.join(p.oc, 'agents', 'planner.md'), 'utf8'), /model: "acme\/big#max"/)
})

test('a malformed tier is refused before anything is written', () => {
	const p = sandbox({ config: original })
	fs.mkdirSync(p.kitHome, { recursive: true })
	fs.writeFileSync(p.tiers, JSON.stringify({ strong: 'big', standard: 'a/b', light: 'a/c', cheap: 'a/d' }))
	assert.throws(() => apply(p, quiet), /strong/)
	assert.ok(!fs.existsSync(path.join(p.oc, 'AGENTS.md')))
})

test('owner rules load last even after the owner adds instructions of their own', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const cfg = JSON.parse(fs.readFileSync(p.config, 'utf8'))
	cfg.instructions.push('/home/someone/mine.md')
	fs.writeFileSync(p.config, JSON.stringify(cfg))
	assert.equal(plan(p).find((s) => s.kind === 'config').state, 'update')
	apply(p, quiet)
	assert.deepEqual(JSON.parse(fs.readFileSync(p.config, 'utf8')).instructions, ['/home/someone/mine.md', p.systemRules, path.join(p.rulesDir, 'owner-rules.md')])
})

test('only the principles-editor may edit the Principles; no agent may edit the gate, its tests, the system rules or the learning log', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const cfg = JSON.parse(fs.readFileSync(p.config, 'utf8'))
	const denied = cfg.permissions.filter((r) => r.action === 'edit' && r.effect === 'deny').map((r) => r.resource)
	assert.deepEqual(denied, [p.principles, `${p.kitHome}/*`, p.systemRules, `${p.learning}/*`])
	for (const f of ['bin/promote-learnings.mjs', 'gate/fixed-cases.json']) assert.ok(fs.existsSync(path.join(p.kitHome, f)), f)
	const editor = fs.readFileSync(path.join(p.oc, 'agents', 'principles-editor.md'), 'utf8')
	assert.match(editor, new RegExp(`action: edit\\n    resource: "${p.principles}"\\n    effect: allow`))
	for (const name of fs.readdirSync(path.join(p.oc, 'agents')).filter((n) => n !== 'principles-editor.md')) {
		assert.doesNotMatch(fs.readFileSync(path.join(p.oc, 'agents', name), 'utf8'), /effect: allow[\s\S]*AGENTS\.md|AGENTS\.md"\n    effect: allow/, `${name} must not allow editing the Principles`)
	}
	assert.doesNotMatch(editor, /\{\{/)
})

const read = (f) => fs.readFileSync(f, 'utf8')
const agentFile = (p, name) => read(path.join(p.oc, 'agents', `${name}.md`))

test('Plan, Build and Research are the visible agents; Plan carries the planner prompt, Build the builder prompt; the rest are helpers', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const plan = agentFile(p, 'plan')
	assert.match(plan, /You are the planner/)
	assert.match(plan, /## In the Plan chat/)
	assert.match(plan, /`## Need`[\s\S]*`## Acceptance checks`[\s\S]*`## Steps`/)
	assert.match(agentFile(p, 'build'), /You are the builder[\s\S]*## In the Build chat/)
	assert.match(agentFile(p, 'research'), /mode: primary/)
	for (const name of ['planner', 'builder', 'reviewer', 'usability-reviewer', 'lesson-scribe', 'case-writer', 'principles-editor', 'rules-keeper', 'web', 'plan-reviewer', 'designer']) assert.match(agentFile(p, name), /mode: subagent/, name)
	for (const name of fs.readdirSync(path.join(p.oc, 'agents'))) assert.doesNotMatch(read(path.join(p.oc, 'agents', name)), /\{\{/, `${name} is fully rendered`)
})

test('the slash commands /review, /usability, /plan-review, /lessons and /learn are installed, fully rendered', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	for (const name of ['review', 'usability', 'plan-review', 'lessons', 'learn']) {
		const file = path.join(p.oc, 'commands', `${name}.md`)
		assert.ok(fs.existsSync(file), `/${name}`)
		assert.doesNotMatch(read(file), /\{\{/, `/${name} is fully rendered`)
	}
	assert.match(read(path.join(p.oc, 'commands', 'review.md')), new RegExp(`${p.projectChecksTool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} gate`))
})

test('the protected-checks module is installed next to the project-checks tool that imports it', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const settings = JSON.parse(read(p.pluginConfig))
	assert.ok(fs.existsSync(settings.projectChecks), 'the tool the plugin runs is installed')
	assert.ok(fs.statSync(p.projectChecksTool).mode & 0o111, 'the wrapper agents run is executable')
	assert.equal(read(path.join(p.kitHome, 'bin', 'check-guard.mjs')), fs.readFileSync(new URL('../bin/check-guard.mjs', import.meta.url), 'utf8'))
})

// OpenCode 2.6.6's shell permission check: its scanner splits a command into the simple commands it
// runs and matches each against the pattern (`*` is any text, a trailing " *" also matches nothing);
// a command it cannot analyse (a variable or backtick as the program) matches no allow rule.
const shellPatternMatches = (pattern, text) => {
	let re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
	if (re.endsWith(' .*')) re = `${re.slice(0, -3)}( .*)?`
	return new RegExp(`^${re}$`, 's').test(text)
}
const shellAllows = (pattern, command) => {
	const parts = command.split(/\s*(?:&&|\|\||;|\||\n)\s*/).filter(Boolean)
	return parts.every((part) => !/[$`]/.test(part) && !/^(for|do|done|while|if|then|fi)\b/.test(part) && shellPatternMatches(pattern, part))
}

test("the rules-keeper's permission allows every rules-tool command its prompt names, written as told, and nothing else", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const agent = read(path.join(p.oc, 'agents', 'rules-keeper.md'))
	const allow = agent.match(/- action: shell\n\s+resource: "([^"]+)"\n\s+effect: allow/)[1]
	assert.equal(allow, `${p.rulesTool} *`)
	assert.match(p.rulesTool, /^[\w./-]+$/, 'the tool path needs no quotes, so the agent types it exactly as the pattern has it')
	const forms = [...agent.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((c) => c.startsWith(`${p.rulesTool} `))
	assert.ok(forms.length >= 6, `the prompt names its rules-tool commands (${forms.length})`)
	for (const form of forms) {
		const command = form
			.replace(/\s*\[[^\]]*\]/g, '')
			.replace(/"<[^>]*>"/g, '"Name every test after the behaviour it checks."')
			.replace(/"owner: <[^>]*>"/g, '"owner: a test script wrote it"')
			.replace(/<([^>|]+)\|[^>]*>/g, '$1')
			.replace(/<file>/g, '/tmp/learnings.json')
			.replace(/<[^>]*>/g, 'O4')
		assert.ok(shellAllows(allow, command), command)
	}
	const tool = p.rulesTool
	for (const refused of [`R=${tool}; for i in O4 O7 O9; do $R retire $i --reason "x"; done`, `for i in O4 O7; do ${tool} retire $i --reason "x"; done`, `${tool} retire O4 --reason "x" | tail -1`, `cd /tmp && ${tool} list`, `${tool} list; echo done`, 'rules list', `cat ${path.join(p.rulesDir, 'owner-rules.md')}`]) {
		assert.ok(!shellAllows(allow, refused), refused)
	}
	assert.ok(shellAllows(allow, `${tool} list; ${tool} check`), "OpenCode allows a chain of the tool's own commands; the prompt still asks for one per call")
})

test('every installed kit module loads: nothing it imports is missing from the install', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const bin = path.join(p.kitHome, 'bin')
	for (const f of fs.readdirSync(bin).filter((x) => x.endsWith('.mjs'))) {
		const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(path.join(bin, f))})`], { encoding: 'utf8' })
		assert.equal(r.status, 0, `${f}: ${r.stderr.split('\n').find((l) => /Error/.test(l)) ?? r.stderr}`)
	}
})

test('tiers: the planner is pinned to strong, helpers to cheap, and a tier the owner lacks is added without touching theirs', () => {
	const p = sandbox({ config: original })
	fs.mkdirSync(p.kitHome, { recursive: true })
	fs.writeFileSync(p.tiers, JSON.stringify({ strong: 'acme/big', standard: 'acme/mid', light: 'acme/small' }))
	assert.deepEqual(plan(p).find((s) => s.kind === 'tiers').added, ['cheap'])
	apply(p, quiet)
	const tiers = JSON.parse(read(p.tiers))
	assert.equal(tiers.strong, 'acme/big')
	assert.match(tiers.cheap, /^[\w.-]+\/[\w.-]+/)
	assert.match(agentFile(p, 'planner'), /model: "acme\/big"/)
	assert.match(agentFile(p, 'plan'), /model: "acme\/big"/)
	assert.match(agentFile(p, 'web'), new RegExp(`model: "${tiers.cheap}"`))
	assert.match(agentFile(p, 'explore'), new RegExp(`model: "${tiers.cheap}"`))
	const owners = new Set(Object.values(tiers))
	for (const name of fs.readdirSync(path.join(p.oc, 'agents'))) for (const [, model] of read(path.join(p.oc, 'agents', name)).matchAll(/^model: "(.+)"$/gm)) assert.ok(owners.has(model), `${name} names ${model}, which is not in the owner's tiers`)
})

test('the web is denied globally; only the web helper allows it; Plan is the default agent unless the owner chose one', async () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const cfg = JSON.parse(read(p.config))
	for (const action of ['webfetch', 'websearch']) assert.ok(cfg.permissions.some((r) => r.action === action && r.effect === 'deny' && r.resource === '*'))
	assert.match(agentFile(p, 'web'), /action: websearch\n {4}resource: "\*"\n {4}effect: allow/)
	assert.equal(cfg.default_agent, 'plan')
	await uninstall(p, quiet)
	assert.equal(read(p.config), original)
	const own = sandbox({ config: JSON.stringify({ default_agent: 'build' }) })
	apply(own, quiet)
	assert.equal(JSON.parse(read(own.config)).default_agent, 'build')
})

test('the plugin and its settings are installed; apply then refresh change nothing more', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	assert.ok(fs.existsSync(p.plugin))
	assert.equal(JSON.parse(read(p.pluginConfig)).exploreThreshold, 12)
	const before = read(p.manifest)
	assert.ok(refresh(p, quiet).every((s) => s.state === 'current'))
	assert.equal(JSON.parse(read(p.manifest)).files[p.plugin].sha256, JSON.parse(before).files[p.plugin].sha256)
})

test("the plugin's settings name the installed project-checks tool and nothing of the removed workflow or model reviewer", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const settings = JSON.parse(read(p.pluginConfig))
	assert.equal(settings.projectChecks, path.join(p.kitHome, 'bin', 'project-checks.mjs'))
	for (const gone of ['featureWorkflow', 'reviewerAgent', 'reviewerTier', 'reviewerModel']) assert.ok(!(gone in settings), `${gone} is gone`)
	const plugin = plan(p).find((s) => s.target === p.plugin)
	assert.doesNotMatch(plugin.what, /build trigger/)
})

test('{{PROJECT_CHECKS}} renders to the installed project-checks wrapper', () => {
	const p = sandbox({ config: original })
	assert.equal(renderText(p, 'run {{PROJECT_CHECKS}} gate --json', { tiers: {}, src: { ownerRules: [], lessons: [] } }), `run ${path.join(p.kitHome, 'bin', 'project-checks')} gate --json`)
})

test("a lesson kept for a role reaches its prompt, and leaves it on refresh once the gate retired it", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const kept = { at: '2026-12-20T10:00:00.000Z', candidate: 'eeeeeeeeee', lesson: 'Run the failing test alone before changing code.', role: 'builder', decision: 'promoted', reason: 'fixed the replay' }
	fs.mkdirSync(p.learning, { recursive: true })
	fs.writeFileSync(path.join(p.learning, 'decisions.jsonl'), `${JSON.stringify(kept)}\n`)
	refresh(p, quiet)
	assert.match(agentFile(p, 'builder'), /L-eeeeee: Run the failing test alone before changing code\./)
	fs.appendFileSync(path.join(p.learning, 'decisions.jsonl'), `${JSON.stringify({ ...kept, at: '2026-12-21T10:00:00.000Z', decision: 'retired', reason: 'no longer prevents its failure' })}\n`)
	refresh(p, quiet)
	assert.doesNotMatch(agentFile(p, 'builder'), /Run the failing test alone/)
})

test("a role rule reaches that role's prompts and the reviewer's checklist on refresh", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const now = new Date('2027-01-02T00:00:00Z')
	let store = loadRules(p.rulesDir)
	;({ store } = addRule(store, { text: 'Ask about money before anything else.', scope: 'global', role: 'planner', now }))
	;({ store } = addRule(store, { text: 'Check every form has a label.', scope: 'global', role: 'reviewer', now }))
	saveRules(p.rulesDir, store, { now })
	refresh(p, quiet)
	assert.match(agentFile(p, 'planner'), /O\d+: Ask about money before anything else\./)
	assert.match(agentFile(p, 'plan'), /O\d+: Ask about money before anything else\./)
	assert.doesNotMatch(agentFile(p, 'builder'), /Ask about money/)
	assert.match(agentFile(p, 'reviewer'), /## Checklist[\s\S]*O\d+: Check every form has a label\./)
})

test('OpenChamber: auto-approval of agent-started workflows is turned off, and uninstall puts it back', async () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	let settings = { agentWorkflowAutoApprove: true, other: 1 }
	const calls = []
	const fetchImpl = async (url, { method, body }) => {
		calls.push(method)
		if (method === 'PUT') settings = { ...settings, ...JSON.parse(body) }
		return { ok: true, status: 200, json: async () => settings }
	}
	assert.equal(await applyOpenChamber(p, { url: 'http://127.0.0.1:1', fetchImpl, log: () => {} }), true)
	assert.equal(settings.agentWorkflowAutoApprove, false)
	assert.equal(await applyOpenChamber(p, { url: 'http://127.0.0.1:1', fetchImpl, log: () => {} }), false, 'idempotent')
	await uninstall(p, { ...quiet, fetchImpl })
	assert.equal(settings.agentWorkflowAutoApprove, true)
	assert.equal(await applyOpenChamber(p, { url: null, log: () => {} }), false, 'no OpenChamber: skipped, said so')
})

test('verify reads what OpenCode resolves and fails when another agent can reach the web', async () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const cfg = JSON.parse(read(p.config))
	const agent = (id, mode, permissions) => ({ id, mode, permissions })
	const deny = [{ action: 'webfetch', resource: '*', effect: 'deny' }, { action: 'websearch', resource: '*', effect: 'deny' }]
	const agents = (webFor) => [agent('plan', 'primary', deny), agent('build', 'primary', webFor === 'build' ? [] : deny), agent('research', 'primary', deny), agent('explore', 'subagent', deny), agent('web', 'subagent', [...deny, { action: 'webfetch', resource: '*', effect: 'allow' }, { action: 'websearch', resource: '*', effect: 'allow' }])]
	const fake = (webFor) => (args) => JSON.stringify(args[1] === 'config' ? [{ type: 'document', path: p.config, info: cfg }] : agents(webFor))
	const lines = []
	assert.equal(await verify(p, { opencode: fake(null), log: (l) => lines.push(l) }), true, lines.join('\n'))
	assert.equal(await verify(p, { opencode: fake('build'), log: () => {} }), false)
})

// An earlier kit wrote feature.js into registered projects and listed them in projects.json.
function registerOldWorkflow(p, content = '// feature workflow the kit wrote\n') {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-'))
	const file = path.join(repo, '.openchamber', 'workflows', 'feature.js')
	fs.mkdirSync(path.dirname(file), { recursive: true })
	fs.writeFileSync(file, content)
	const list = fs.existsSync(p.oldProjects) ? JSON.parse(read(p.oldProjects)).projects : []
	fs.writeFileSync(p.oldProjects, JSON.stringify({ projects: [...list, { root: repo, file, sha256: crypto.createHash('sha256').update(content).digest('hex') }] }))
	return { repo, file }
}

for (const run of ['apply', 'refresh']) {
	test(`${run} retires the feature workflow: an untouched feature.js is removed, an edited one kept, both reported, and projects.json removed`, () => {
		const p = sandbox({ config: original })
		apply(p, quiet)
		const untouched = registerOldWorkflow(p)
		const edited = registerOldWorkflow(p)
		fs.appendFileSync(edited.file, '// owner edit\n')
		const lines = []
		;(run === 'apply' ? apply : refresh)(p, { ...quiet, log: (l) => lines.push(l) })
		assert.ok(!fs.existsSync(untouched.file), 'the untouched feature.js is removed')
		assert.ok(!fs.existsSync(path.join(untouched.repo, '.openchamber')), 'the folders the kit made are removed when empty')
		assert.ok(fs.existsSync(untouched.repo), 'the project itself stays')
		assert.match(read(edited.file), /owner edit/)
		const out = lines.join('\n')
		assert.match(out, new RegExp(`removed .*${untouched.file.replaceAll('.', '\\.')}`))
		assert.match(out, new RegExp(`kept \\(edited\\) .*${edited.file.replaceAll('.', '\\.')}`))
		assert.ok(!fs.existsSync(p.oldProjects), 'projects.json is removed')
		const again = []
		;(run === 'apply' ? apply : refresh)(p, { ...quiet, log: (l) => again.push(l) })
		assert.doesNotMatch(again.join('\n'), /feature\.js/, 'nothing left to report the next time')
	})
}

test('a file an earlier kit version wrote and this one no longer ships is removed; an edited one blocks apply and --force backs it up', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const old = path.join(p.kitHome, 'eval', 'fixed-cases.json')
	const record = (content) => {
		fs.mkdirSync(path.dirname(old), { recursive: true })
		fs.writeFileSync(old, content)
		const m = JSON.parse(read(p.manifest))
		m.files[old] = { sha256: crypto.createHash('sha256').update(content).digest('hex') }
		fs.writeFileSync(p.manifest, JSON.stringify(m))
	}
	record('[]\n')
	assert.equal(plan(p).find((s) => s.target === old).state, 'remove')
	apply(p, quiet)
	assert.ok(!fs.existsSync(old))
	assert.equal(JSON.parse(read(p.manifest)).files[old], undefined)
	assert.ok(plan(p).every((s) => s.target !== old), 'nothing left to do for it')
	record('[]\n')
	fs.appendFileSync(old, 'owner edit\n')
	assert.throws(() => apply(p, quiet), /blocked: .*eval\/fixed-cases\.json/)
	assert.ok(fs.existsSync(old))
	apply(p, { ...quiet, force: true })
	assert.ok(!fs.existsSync(old))
	const backups = fs.readdirSync(p.backups, { recursive: true }).filter((f) => String(f).endsWith(path.join('eval', 'fixed-cases.json')))
	assert.equal(backups.length, 1, 'the edited copy was backed up')
})
