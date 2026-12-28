import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { load as loadRules, save as saveRules, add as addRule } from '../bin/rules.mjs'
import { paths, plan, apply, uninstall, addWorkflow, renderFeature, refresh, applyOpenChamber, verify } from '../install.mjs'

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

test('models are named by tier: agents and feature.js get the owner\'s tiers, and a tier change reaches registered projects', () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const tiers = JSON.parse(fs.readFileSync(p.tiers, 'utf8'))
	assert.match(fs.readFileSync(path.join(p.oc, 'agents', 'rules-keeper.md'), 'utf8'), new RegExp(`model: "${tiers.standard}"`))
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-'))
	const file = addWorkflow(p, repo)
	const wf = fs.readFileSync(file, 'utf8')
	assert.doesNotMatch(wf, /\{\{/)
	assert.match(wf, /agent: 'planner', model: tier\('strong'\)/)
	assert.doesNotMatch(wf.replace(/const TIERS = .*\n/, ''), /claude-agent\//, 'no model id outside the tier table')
	fs.writeFileSync(p.tiers, JSON.stringify({ ...tiers, strong: 'acme/big#max' }))
	apply(p, quiet)
	assert.match(fs.readFileSync(file, 'utf8'), /"strong":"acme\/big#max"/)
	fs.appendFileSync(file, '// mine\n')
	assert.throws(() => addWorkflow(p, repo), /edited/)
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
	for (const name of ['planner', 'builder', 'reviewer', 'usability-reviewer', 'lesson-scribe', 'case-writer', 'principles-editor', 'rules-keeper', 'web']) assert.match(agentFile(p, name), /mode: subagent/, name)
	for (const name of fs.readdirSync(path.join(p.oc, 'agents'))) assert.doesNotMatch(read(path.join(p.oc, 'agents', name)), /\{\{/, `${name} is fully rendered`)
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
	assert.equal(JSON.parse(read(p.pluginConfig)).reviewerModel, 'acme/mid')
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

test("a role rule reaches that role's prompts and the reviewers' checklist in feature.js on refresh", () => {
	const p = sandbox({ config: original })
	apply(p, quiet)
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-repo-'))
	const wf = addWorkflow(p, repo)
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
	assert.match(read(wf), /"reviewer":\[\{"id":"O\d+","text":"Check every form has a label\."\}\]/)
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
