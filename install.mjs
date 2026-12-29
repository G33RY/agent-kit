#!/usr/bin/env node
// agent-kit installer: idempotent and reversible.
//   node install.mjs [plan]        show what apply would change (default; changes nothing)
//   node install.mjs apply [--force]
//   node install.mjs refresh       re-render kit files after a rules or tiers change (the rules tool runs it)
//   node install.mjs verify        check that OpenCode loads the rules, shows the agents and blocks the web
//   node install.mjs uninstall [--force]
// Every target it writes is recorded with its hash in the manifest. It never overwrites
// a file it did not write (or that was edited since) without --force, and then keeps a
// backup that uninstall restores. Owner rules, learnings and tiers are never removed.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { renderSystemRules } from './bin/promote-learnings.mjs'
import { opencodeConfigDir } from './bin/opencode-config.mjs'
import { KIT, TIER_NAMES, loadTiers, renderFile } from './lib/render.mjs'

export { TIER_NAMES }

export const PLAYWRIGHT_VERSION = '1.64.0'
export const AST_GREP_VERSION = '0.51.4'
const DEPS = { 'playwright-core': PLAYWRIGHT_VERSION, '@ast-grep/cli': AST_GREP_VERSION }
// The plugin's settings. Thresholds come from measurement: 12 searches in a row is longer than
// 97% of past hunts; 12 files is past three quarters of past fix commits.
const PLUGIN_SETTINGS = { exploreThreshold: 12, escalationFiles: 12, checkTimeoutMs: 900_000, lookupTimeoutMs: 15_000 }
const AGENTS = [
	['plan', 'Plan agent (visible; the planner in chat; default for new chats)'],
	['build', 'Build agent (visible; the builder in chat)'],
	['research', 'research agent (visible; reads code, asks web and explore; changes nothing)'],
	['web', 'web helper (cheap tier; the only agent that reads the web)'],
	['explore', 'explore helper (cheap tier; no web)'],
	['planner', 'planner agent'],
	['builder', 'builder agent'],
	['reviewer', 'reviewer agent (no edit permission)'],
	['usability-reviewer', 'usability-reviewer agent (first-time user through the screen; no edit)'],
	['rules-keeper', 'rules-keeper agent (the only agent /learn runs as)'],
	['lesson-scribe', 'lesson-scribe agent (writes candidate lessons only)'],
	['case-writer', 'case-writer agent (writes replay probes for the gate; no tools)'],
	['principles-editor', 'principles-editor agent (the only agent that may edit the Principles)'],
	['plan-reviewer', 'plan-reviewer agent (one lens per call; the Plan agent runs three before showing a plan; no edit)'],
	['designer', 'designer agent (only when the owner asks for a design; no edit)'],
]

const COMMANDS = [
	['learn', '/learn command (save a standing rule from the owner)'],
	['review', '/review command (runs the checks itself, then reviews under the strict contract)'],
	['usability', '/usability command (the app in a browser at 1440 and 375; fails if it cannot)'],
	['plan-review', "/plan-review command (the plan review on the chat's latest plan)"],
	['lessons', "/lessons command (this session's failures to candidate lessons)"],
]

export function paths(home = os.homedir(), configDir) {
	const oc = configDir || opencodeConfigDir(process.env, home)
	const kitHome = path.join(oc, 'agent-kit')
	return {
		oc,
		kitHome,
		manifest: path.join(kitHome, 'manifest.json'),
		backups: path.join(kitHome, 'backup'),
		rulesDir: path.join(oc, 'rules'),
		rulesTool: path.join(kitHome, 'bin', 'rules'),
		lessonsTool: path.join(kitHome, 'bin', 'lessons'),
		screenTool: path.join(kitHome, 'bin', 'screen'),
		promoteTool: path.join(kitHome, 'bin', 'promote-learnings'),
		projectChecksTool: path.join(kitHome, 'bin', 'project-checks'),
		astGrep: path.join(kitHome, 'node_modules', '.bin', 'ast-grep'),
		plugin: path.join(oc, 'plugins', 'agent-kit', 'index.js'),
		pluginConfig: path.join(kitHome, 'plugin.json'),
		principles: path.join(oc, 'AGENTS.md'),
		systemRules: path.join(oc, 'rules', 'system-rules.md'),
		learning: path.join(oc, 'learning'),
		tiers: path.join(kitHome, 'tiers.json'),
		// Where an earlier kit listed the projects it put a feature workflow in; apply retires it.
		oldProjects: path.join(kitHome, 'projects.json'),
		config: path.join(oc, 'opencode.json'),
		claudeFallback: path.join(home, '.claude', 'CLAUDE.md'),
	}
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)
const json = (v) => `${JSON.stringify(v, null, 2)}\n`

function writeAtomic(file, content, mode = 0o644) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const tmp = `${file}.agent-kit.${process.pid}.tmp`
	fs.writeFileSync(tmp, content, { mode })
	fs.renameSync(tmp, file)
}

// Files the kit owns, rendered for this machine.
export function desiredFiles(p) {
	const render = (rel) => renderFile(p, rel)
	const agent = ([name, what]) => ({ target: path.join(p.oc, 'agents', `${name}.md`), content: render(`global/agents/${name}.md`), what })
	const tool = (name, what) => [
		{ target: path.join(p.kitHome, 'bin', `${name}.mjs`), content: render(`bin/${name}.mjs`), what },
		{ target: path.join(p.kitHome, 'bin', name), content: render(`bin/${name}`), what: `${what} (wrapper)`, mode: 0o755 },
	]
	return [
		{ target: p.principles, content: render('global/AGENTS.md'), what: 'Principles (the one global file; OpenChamber Settings → Behavior edits it)' },
		...COMMANDS.map(([name, what]) => ({ target: path.join(p.oc, 'commands', `${name}.md`), content: render(`global/commands/${name}.md`), what })),
		...AGENTS.map(agent),
		{ target: p.plugin, content: render('global/plugins/agent-kit/index.js'), what: 'agent-kit plugin (package check, web and shell guards, explore nudge, push, done and escalation gates)' },
		{ target: p.pluginConfig, content: json({ ...PLUGIN_SETTINGS, projectChecks: path.join(p.kitHome, 'bin', 'project-checks.mjs'), logFile: path.join(p.kitHome, 'plugin.log') }), what: "the plugin's settings" },
		...tool('rules', 'owner rules tool'),
		...tool('lessons', 'candidate lessons tool'),
		...tool('screen', 'screen tool (a browser driven by visible text)'),
		...tool('project-checks', "project-checks tool (the project's own scripts: first-use analysis, gates, fails-before, start and stop)"),
		...tool('promote-learnings', 'promote-learnings gate'),
		{ target: path.join(p.kitHome, 'bin', 'check-guard.mjs'), content: render('bin/check-guard.mjs'), what: 'protected-checks guard (module of the project-checks tool)' },
		{ target: path.join(p.kitHome, 'bin', 'prices.mjs'), content: render('bin/prices.mjs'), what: 'list prices for token usage' },
		{ target: path.join(p.kitHome, 'bin', 'opencode-config.mjs'), content: render('bin/opencode-config.mjs'), what: "OpenCode's config directory (module of the kit's tools)" },
		{ target: path.join(p.kitHome, 'gate', 'fixed-cases.json'), content: render('gate/fixed-cases.json'), what: "the gate's fixed test set" },
		{ target: path.join(p.kitHome, 'package.json'), content: json({ name: 'agent-kit-home', private: true, dependencies: DEPS }), what: 'pinned tools: playwright-core (screen), ast-grep (codemods)' },
	]
}

// Config entries the kit adds to the global opencode.json.
export function desiredConfig(p) {
	return {
		// In this order, after any of the owner's own entries: owner rules always load last.
		instructions: [p.systemRules, path.join(p.rulesDir, 'owner-rules.md')],
		permissions: [
			{ action: 'shell', resource: `${p.rulesTool} *`, effect: 'allow' },
			// Only the principles-editor agent (its own rule comes later and wins) may edit the Principles;
			// no agent may edit the gate, its fixed set, the system rules or the learning log.
			{ action: 'edit', resource: p.principles, effect: 'deny' },
			{ action: 'edit', resource: `${p.kitHome}/*`, effect: 'deny' },
			{ action: 'edit', resource: p.systemRules, effect: 'deny' },
			{ action: 'edit', resource: `${p.learning}/*`, effect: 'deny' },
			// The web helper is the only way to the web: its own allow comes later and wins.
			{ action: 'webfetch', resource: '*', effect: 'deny' },
			{ action: 'websearch', resource: '*', effect: 'deny' },
		],
		// New chats start in Plan; set only when the owner has no default of their own.
		defaultAgent: 'plan',
	}
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function loadManifest(p) {
	const m = read(p.manifest)
	return m ? JSON.parse(m) : { files: {}, config: { instructions: [], permissions: [] } }
}

function loadConfig(p) {
	const raw = read(p.config)
	if (raw === null) return { raw: null, json: {} }
	try {
		return { raw, json: JSON.parse(raw) }
	} catch {
		throw new Error(`${p.config} is not plain JSON (comments?); add the entries by hand or convert it first`)
	}
}

function fileSteps(p, manifest, force) {
	return desiredFiles(p).map((f) => {
		const cur = read(f.target)
		const recorded = manifest.files[f.target]?.sha256
		if (cur === f.content) return { kind: 'file', state: 'current', ...f }
		if (cur === null) return { kind: 'file', state: 'create', ...f }
		if (recorded && sha(cur) === recorded) return { kind: 'file', state: 'update', ...f }
		return { kind: 'file', state: force ? 'replace-with-backup' : 'blocked', reason: recorded ? 'edited since install' : 'exists and was not written by agent-kit', ...f }
	})
}

// Files an earlier kit version wrote that this one no longer ships: removed when unchanged
// (an earlier file they replaced is put back); an edited one blocks apply, or is backed up with --force.
function retiredSteps(p, manifest, force) {
	const shipped = new Set(desiredFiles(p).map((f) => f.target))
	return Object.entries(manifest.files)
		.filter(([target]) => !shipped.has(target))
		.map(([target, rec]) => {
			const cur = read(target)
			const step = { kind: 'retired', target, backup: rec.backup, what: 'no longer part of the kit' }
			if (cur === null) return { ...step, state: 'gone' }
			if (sha(cur) === rec.sha256) return { ...step, state: rec.backup && fs.existsSync(rec.backup) ? 'restore' : 'remove' }
			return { ...step, state: force ? 'remove-with-backup' : 'blocked', reason: 'edited since install' }
		})
}

export function plan(p, { force = false } = {}) {
	const manifest = loadManifest(p)
	const steps = [...fileSteps(p, manifest, force), ...retiredSteps(p, manifest, force)]
	const { json: cfg } = loadConfig(p)
	const want = desiredConfig(p)
	const addInstr = want.instructions.filter((i) => !(cfg.instructions ?? []).includes(i))
	const addPerm = want.permissions.filter((r) => !(cfg.permissions ?? []).some((x) => same(x, r)))
	const reorder = !addInstr.length && (cfg.instructions ?? []).slice(-want.instructions.length).join('\n') !== want.instructions.join('\n')
	const setDefault = cfg.default_agent === undefined
	steps.push({ kind: 'config', state: addInstr.length || addPerm.length || reorder || setDefault ? 'update' : 'current', target: p.config, addInstr, addPerm, reorder, setDefault })
	steps.push({ kind: 'rules', state: fs.existsSync(path.join(p.rulesDir, 'owner-rules.json')) ? 'keep' : 'create', target: p.rulesDir })
	steps.push({ kind: 'system-rules', state: fs.existsSync(p.systemRules) ? 'keep' : 'create', target: p.systemRules })
	const { added } = loadTiers(p)
	steps.push({ kind: 'tiers', state: !fs.existsSync(p.tiers) ? 'create' : added.length ? 'update' : 'keep', target: p.tiers, added })
	steps.push({ kind: 'deps', state: depsCurrent(p) ? 'current' : 'install', target: path.join(p.kitHome, 'node_modules') })
	for (const proj of oldWorkflows(p)) steps.push({ kind: 'old-workflow', state: proj.state, target: proj.file })
	return steps
}

function depsCurrent(p) {
	return Object.entries(DEPS).every(([name, version]) => {
		const f = path.join(p.kitHome, 'node_modules', name, 'package.json')
		return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).version === version
	})
}

// ---- the retired feature workflow: an earlier kit wrote feature.js into registered projects ----

// Each registered feature.js: 'remove' when still exactly what the kit wrote, 'kept' when edited.
function oldWorkflows(p) {
	const raw = read(p.oldProjects)
	if (raw === null) return []
	return JSON.parse(raw)
		.projects.filter((proj) => fs.existsSync(proj.file))
		.map((proj) => ({ ...proj, state: sha(read(proj.file)) === proj.sha256 ? 'remove' : 'kept (edited)' }))
}

// Removes the untouched ones (and the folders the kit made for them, when left empty), keeps the
// edited ones, reports each, then removes the list: nothing of the kit stays in a project.
function retireWorkflows(p, log) {
	if (!fs.existsSync(p.oldProjects)) return
	for (const proj of oldWorkflows(p)) {
		if (proj.state === 'remove') {
			fs.rmSync(proj.file)
			for (const dir of [path.dirname(proj.file), path.dirname(path.dirname(proj.file))]) if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
			log(`removed              ${proj.file}  (the retired feature workflow)`)
		} else log(`kept (edited)        ${proj.file}  (the retired feature workflow, edited since the kit wrote it; delete it there if unwanted)`)
	}
	fs.rmSync(p.oldProjects)
}

function describe(steps, p) {
	const out = []
	for (const s of steps) {
		const line = (note) => out.push(`${s.state.padEnd(20)} ${s.target}  (${note})`)
		if (s.kind === 'file' || s.kind === 'retired') line(`${s.what}${s.reason ? `; ${s.reason}` : ''}`)
		if (s.kind === 'config') line([...s.addInstr.map((i) => `instructions += ${i}`), ...s.addPerm.map((r) => `permissions += ${r.effect} ${r.action} "${r.resource}"`), ...(s.reorder ? ['instructions: owner rules moved last'] : []), ...(s.setDefault ? ['default_agent = plan'] : [])].join('; ') || 'entries present')
		if (s.kind === 'system-rules') line('system rules: written only by promote-learnings; never removed')
		if (s.kind === 'rules') line('owner rules store; never removed by uninstall')
		if (s.kind === 'tiers') line(s.added?.length ? `owner model tiers; adds ${s.added.join(', ')} with the kit's default; never overwrites a tier` : 'owner model tiers; never overwritten or removed')
		if (s.kind === 'deps') line(Object.entries(DEPS).map(([n, v]) => `${n} ${v}`).join(', '))
		if (s.kind === 'old-workflow') line(s.state === 'remove' ? 'the retired feature workflow, unchanged since the kit wrote it' : 'the retired feature workflow, edited since the kit wrote it; never removed')
	}
	const global = fs.existsSync(p.principles) ? p.principles : fs.existsSync(p.claudeFallback) ? `${p.claudeFallback} (fallback)` : 'none'
	out.push(`OpenCode's global file now: ${global}`)
	return out.join('\n')
}

function writeFiles(p, manifest, steps) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	for (const s of steps.filter((x) => x.kind === 'file' && x.state !== 'current' && x.state !== 'blocked')) {
		if (s.state === 'replace-with-backup') {
			const bak = path.join(p.backups, stamp, s.target.replace(/^\//, ''))
			fs.mkdirSync(path.dirname(bak), { recursive: true })
			fs.copyFileSync(s.target, bak)
			manifest.files[s.target] = { ...manifest.files[s.target], backup: manifest.files[s.target]?.backup ?? bak }
		}
		writeAtomic(s.target, s.content, s.mode ?? 0o644)
		manifest.files[s.target] = { ...manifest.files[s.target], sha256: sha(s.content) }
	}
	for (const s of steps.filter((x) => x.kind === 'file' && x.state === 'current')) manifest.files[s.target] = { ...manifest.files[s.target], sha256: sha(s.content) }
	for (const s of steps.filter((x) => x.kind === 'retired' && x.state !== 'blocked')) {
		if (s.state === 'remove-with-backup') {
			const bak = path.join(p.backups, stamp, s.target.replace(/^\//, ''))
			fs.mkdirSync(path.dirname(bak), { recursive: true })
			fs.copyFileSync(s.target, bak)
		}
		if (s.state === 'restore') fs.copyFileSync(s.backup, s.target)
		else if (s.state !== 'gone') fs.rmSync(s.target)
		delete manifest.files[s.target]
	}
	return stamp
}

export function apply(p, { force = false, deps = true, log = console.log } = {}) {
	const steps = plan(p, { force })
	const blocked = steps.filter((s) => s.state === 'blocked')
	if (blocked.length) {
		log(describe(steps, p))
		throw new Error(`blocked: ${blocked.map((s) => s.target).join(', ')}. Compare them with the kit, then re-run with --force (a backup is kept and restored by uninstall).`)
	}
	const manifest = loadManifest(p)
	const stamp = writeFiles(p, manifest, steps)
	const cfg = steps.find((s) => s.kind === 'config')
	if (cfg.state === 'update') {
		const { raw, json: conf } = loadConfig(p)
		if (raw === null) manifest.config.created = true
		else {
			const bak = path.join(p.backups, stamp, 'opencode.json')
			fs.mkdirSync(path.dirname(bak), { recursive: true })
			fs.writeFileSync(bak, raw)
		}
		const want = desiredConfig(p)
		conf.instructions = [...(conf.instructions ?? []).filter((i) => !want.instructions.includes(i)), ...want.instructions]
		conf.permissions = [...(conf.permissions ?? []), ...cfg.addPerm]
		if (cfg.setDefault) {
			conf.default_agent = want.defaultAgent
			manifest.config.defaultAgent = want.defaultAgent
		}
		writeAtomic(p.config, json(conf))
		manifest.config.instructions = [...new Set([...manifest.config.instructions, ...cfg.addInstr])]
		manifest.config.permissions = [...manifest.config.permissions, ...cfg.addPerm]
	}
	manifest.installedAt = new Date().toISOString()
	manifest.kitCommit = gitHead()
	manifest.kitRepo = KIT
	writeAtomic(p.manifest, json(manifest))
	if (steps.find((s) => s.kind === 'rules').state === 'create') {
		execFileSync(p.rulesTool, ['render'], { env: { ...process.env, AGENT_KIT_RULES_DIR: p.rulesDir }, stdio: 'ignore' })
	}
	if (!fs.existsSync(p.systemRules)) writeAtomic(p.systemRules, renderSystemRules([]))
	const tiersStep = steps.find((s) => s.kind === 'tiers')
	if (tiersStep.state === 'create') writeAtomic(p.tiers, json(defaultTiersFile()))
	if (tiersStep.state === 'update') {
		// Only the tiers the owner's file lacks are added, with the kit's default; theirs stay.
		const own = JSON.parse(read(p.tiers))
		const defaults = defaultTiersFile()
		writeAtomic(p.tiers, json({ ...own, ...Object.fromEntries(tiersStep.added.map((n) => [n, defaults[n]])) }))
	}
	if (deps && steps.find((s) => s.kind === 'deps').state === 'install') {
		execFileSync('npm', ['install', '--prefix', p.kitHome, '--no-audit', '--no-fund', '--prefer-offline', '--silent'], { stdio: 'ignore', timeout: 600_000 })
	}
	retireWorkflows(p, log)
	log(describe(steps, p))
	return steps
}

const defaultTiersFile = () => JSON.parse(fs.readFileSync(path.join(KIT, 'global', 'tiers.default.json'), 'utf8'))

// After a rules, lessons or tiers change: re-render the kit's files.
// Touches only files the kit wrote and nobody edited since; config, deps and settings stay as they are.
export function refresh(p, { log = console.log } = {}) {
	const manifest = loadManifest(p)
	if (!manifest.installedAt) throw new Error('agent-kit is not installed here; run install.sh apply first')
	const steps = fileSteps(p, manifest, false).filter((s) => s.state !== 'create')
	writeFiles(p, manifest, steps)
	writeAtomic(p.manifest, json(manifest))
	for (const s of steps.filter((x) => x.state === 'update')) log(`updated              ${s.target}`)
	for (const s of steps.filter((x) => x.state === 'blocked')) log(`kept (edited)        ${s.target}  (install.sh apply --force replaces it)`)
	retireWorkflows(p, log)
	return steps
}

// ---- OpenChamber settings: only code starts a workflow without a click ----

export const OPENCHAMBER_SETTINGS = { agentWorkflowAutoApprove: false }

// The OpenChamber that runs this shell, from the address it gives its OpenCode.
export function openchamberUrl(env = process.env) {
	const raw = env.AGENT_KIT_OPENCHAMBER_URL?.trim() || env.OPENCHAMBER_AGENT_TOOL_URL?.trim()
	return raw ? new URL(raw).origin : null
}

async function settingsCall(url, method, body, fetchImpl) {
	const res = await fetchImpl(`${url}/api/config/settings`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
	if (!res.ok) throw new Error(`OpenChamber settings ${method} answered HTTP ${res.status}`)
	return res.json()
}

export async function applyOpenChamber(p, { url = openchamberUrl(), fetchImpl = fetch, log = console.log } = {}) {
	if (!url) {
		log('skipped              OpenChamber settings  (not run from an OpenChamber session; set AGENT_KIT_OPENCHAMBER_URL to apply them)')
		return false
	}
	const manifest = loadManifest(p)
	const current = await settingsCall(url, 'GET', undefined, fetchImpl)
	const change = Object.fromEntries(Object.entries(OPENCHAMBER_SETTINGS).filter(([k, v]) => current[k] !== v))
	if (!Object.keys(change).length) {
		log(`current              ${url} settings  (${Object.keys(OPENCHAMBER_SETTINGS).join(', ')})`)
		return false
	}
	manifest.openchamber = { url, previous: { ...Object.fromEntries(Object.keys(change).map((k) => [k, current[k]])), ...manifest.openchamber?.previous } }
	await settingsCall(url, 'PUT', change, fetchImpl)
	writeAtomic(p.manifest, json(manifest))
	log(`updated              ${url} settings  (${Object.entries(change).map(([k, v]) => `${k} = ${v}`).join('; ')})`)
	return true
}

async function restoreOpenChamber(manifest, { fetchImpl = fetch, log = console.log } = {}) {
	const prev = manifest.openchamber
	if (!prev?.previous || !Object.keys(prev.previous).length) return
	try {
		await settingsCall(prev.url, 'PUT', prev.previous, fetchImpl)
		log(`restored   ${prev.url} settings (${Object.keys(prev.previous).join(', ')})`)
	} catch (err) {
		log(`could not restore ${prev.url} settings (${err.message}); set ${JSON.stringify(prev.previous)} in OpenChamber's settings by hand`)
	}
}

export async function uninstall(p, { force = false, log = console.log, fetchImpl = fetch } = {}) {
	const manifest = loadManifest(p)
	const kept = []
	for (const [target, rec] of Object.entries(manifest.files)) {
		const cur = read(target)
		if (cur === null) continue
		if (sha(cur) !== rec.sha256 && !force) {
			kept.push(target)
			continue
		}
		if (rec.backup && fs.existsSync(rec.backup)) fs.copyFileSync(rec.backup, target)
		else fs.rmSync(target)
		log(`${rec.backup ? 'restored' : 'removed'}  ${target}`)
	}
	const { raw, json: conf } = loadConfig(p)
	if (raw !== null) {
		conf.instructions = (conf.instructions ?? []).filter((i) => !manifest.config.instructions.includes(i))
		conf.permissions = (conf.permissions ?? []).filter((r) => !manifest.config.permissions.some((x) => same(x, r)))
		if (!conf.instructions.length) delete conf.instructions
		if (!conf.permissions.length) delete conf.permissions
		if (manifest.config.defaultAgent && conf.default_agent === manifest.config.defaultAgent) delete conf.default_agent
		if (manifest.config.created && Object.keys(conf).length === 0) fs.rmSync(p.config)
		else writeAtomic(p.config, json(conf))
		log(`cleaned    ${p.config}`)
	}
	await restoreOpenChamber(manifest, { fetchImpl, log })
	if (kept.length) {
		log(`kept (edited since install; re-run with --force to remove): ${kept.join(', ')}`)
		manifest.files = Object.fromEntries(Object.entries(manifest.files).filter(([t]) => kept.includes(t)))
		manifest.config = { instructions: [], permissions: [] }
		delete manifest.openchamber
		writeAtomic(p.manifest, json(manifest))
	} else {
		fs.rmSync(p.manifest, { force: true })
		fs.rmSync(path.join(p.kitHome, 'bin'), { recursive: true, force: true })
	}
	for (const f of ['node_modules', 'package-lock.json']) fs.rmSync(path.join(p.kitHome, f), { recursive: true, force: true })
	log(`kept       ${p.rulesDir} (owner rules and gate-promoted system rules), ${p.learning} (lessons and gate decisions), ${p.tiers} (owner model tiers)`)
}

// ---- verify: what a new chat will get, read from OpenCode itself (no model call) ----

// OpenCode's permission match: whole-value wildcards, last matching rule wins.
export function effect(rules, action, resource) {
	const match = (pattern, value) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`).test(value)
	let result = 'ask'
	for (const r of rules) if (match(r.action, action) && match(r.resource, resource)) result = r.effect
	return result
}

const VISIBLE = ['plan', 'build', 'research']
const HELPERS = ['web', 'explore']

export async function verify(p, { opencode = (args, cwd) => execFileSync('opencode', args, { cwd, encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'ignore'] }), log = console.log } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-kit-verify-'))
	const results = []
	const check = (name, ok, detail) => {
		results.push({ name, ok })
		log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : `: ${detail}`}`)
	}
	try {
		const sources = JSON.parse(opencode(['debug', 'config', '--standalone'], dir))
		const global = sources.find((s) => s.path === p.config)?.info ?? {}
		const want = desiredConfig(p)
		check('the rules load last in every chat', JSON.stringify((global.instructions ?? []).slice(-want.instructions.length)) === JSON.stringify(want.instructions), `instructions are ${JSON.stringify(global.instructions ?? [])}`)
		check('new chats start in Plan, unless the owner set their own default', global.default_agent === want.defaultAgent || loadManifest(p).config.defaultAgent === undefined, `default_agent is ${global.default_agent}`)
		const raw = JSON.parse(opencode(['debug', 'agents', '--standalone'], dir))
		const agents = Object.fromEntries((Array.isArray(raw) ? raw : Object.values(raw)).map((a) => [a.id ?? a.name, a]))
		for (const name of [...VISIBLE, ...HELPERS]) check(`agent ${name} is there`, !!agents[name], 'missing')
		for (const name of VISIBLE) check(`${name} shows in the agent picker`, !!agents[name] && agents[name].mode !== 'subagent' && !agents[name].hidden, `mode ${agents[name]?.mode}`)
		const url = 'https://example.com/'
		for (const [name, a] of Object.entries(agents)) {
			if (!a.permissions) continue
			const web = ['webfetch', 'websearch'].map((action) => effect(a.permissions, action, url))
			if (name === 'web') check('the web helper reaches the web', web.every((e) => e === 'allow'), `webfetch/websearch: ${web.join('/')}`)
			else if (web.some((e) => e !== 'deny')) check(`only the web helper reaches the web, but ${name} may too`, false, `webfetch/websearch: ${web.join('/')}`)
		}
		check('no other agent reaches the web', results.every((r) => !r.name.startsWith('only the web helper')), 'see above')
		const plugin = await import(`${p.plugin}?verify=${Date.now()}`)
		const hooks = {}
		const domain = (name) => ({ hook: async (hook, fn) => (hooks[`${name}.${hook}`] = fn), transform: async () => ({ dispose: async () => {} }) })
		const fake = new Proxy({ location: { directory: dir } }, { get: (target, key) => (key in target ? target[key] : domain(String(key))) })
		await plugin.default.setup(fake)
		const before = hooks['tool.execute.before']
		const blocks = async (command) => {
			try {
				await before({ tool: 'shell', agent: 'build', sessionID: 'verify', input: { command } })
				return false
			} catch {
				return true
			}
		}
		check('the plugin blocks an outside web address in shell', !!before && (await blocks('curl -s https://example.com/')), 'curl to example.com was not blocked')
		check('the plugin allows a local address', !!before && !(await blocks('curl -s http://localhost:3000/')), 'curl to localhost was blocked')
	} finally {
		fs.rmSync(dir, { recursive: true, force: true })
	}
	return results.every((r) => r.ok)
}

function gitHead() {
	try {
		return execFileSync('git', ['-C', KIT, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
	} catch {
		return null
	}
}

async function main(cmd, flags) {
	const force = flags.includes('--force')
	const p = paths()
	if (cmd === 'plan' || cmd === 'status') console.log(describe(plan(p, { force }), p))
	else if (cmd === 'apply') {
		apply(p, { force })
		await applyOpenChamber(p)
	} else if (cmd === 'refresh') refresh(p)
	else if (cmd === 'verify') return (await verify(p)) ? 0 : 1
	else if (cmd === 'uninstall') await uninstall(p, { force })
	else {
		console.log('usage: install.mjs [plan|status|apply|refresh|verify|uninstall] [--force]')
		return 2
	}
	return 0
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	const [cmd = 'plan', ...flags] = process.argv.slice(2)
	main(cmd, flags)
		.then((code) => {
			process.exitCode = code
		})
		.catch((err) => {
			console.log(`error: ${err.message}`)
			process.exitCode = 1
		})
}
