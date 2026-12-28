// Renders the kit's templates for this machine. Templates name tiers, tool paths, other agents'
// prompts and role learnings by placeholder; this module is the only place they are filled in:
//   {{TIER:<name>}}  {{TIERS_JSON}}     the owner's model tiers (tiers.json)
//   {{RULES}} {{LESSONS}} {{SCREEN}} {{PROMOTE}} {{AST_GREP}} {{PRINCIPLES}} {{OC}}   installed paths
//   {{INCLUDE:<agent>}}                 another agent's prompt (its body, rendered)
//   {{ROLE_RULES:<role>}}               the owner's rules and kept lessons for that role
//   {{CHECKLIST:<role>}}                the same, as checklist lines a reviewer must answer
//   {{CHECKLIST_JSON}}                  every reviewer role's checklist, for feature.js
import fs from 'node:fs'
import path from 'node:path'
import { load as loadRules, active, roleBlock, checklist, checklistBlock } from '../bin/rules.mjs'
import { decisions } from '../bin/promote-learnings.mjs'

export const KIT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
export const TIER_NAMES = ['strong', 'standard', 'light', 'cheap']
export const CHECKLIST_ROLES = ['reviewer', 'usability-reviewer']
const MODEL_REF = /^[\w.-]+\/[\w.-]+(#[\w.-]+)?$/

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)
const defaultTiers = () => JSON.parse(fs.readFileSync(path.join(KIT, 'global', 'tiers.default.json'), 'utf8'))

// The owner's tiers. A tier the kit added after their file was written takes the kit's default
// (`added` names them, so apply can write them in); a malformed tier is an error.
export function loadTiers(p) {
	const own = JSON.parse(read(p.tiers) ?? '{}')
	const defaults = defaultTiers()
	const added = TIER_NAMES.filter((n) => !(n in own))
	const tiers = Object.fromEntries(TIER_NAMES.map((n) => [n, n in own ? own[n] : defaults[n]]))
	for (const [n, ref] of Object.entries(tiers)) if (typeof ref !== 'string' || !MODEL_REF.test(ref)) throw new Error(`tiers.json: "${n}" must be a model reference like provider/model or provider/model#variant`)
	return { tiers, added: read(p.tiers) === null ? [] : added }
}

// Role learnings: the owner's active rules for a role, then lessons the gate kept for it.
function roleSources(p) {
	const store = fs.existsSync(path.join(p.rulesDir, 'owner-rules.json')) ? loadRules(p.rulesDir) : null
	const ownerRules = store ? active(store) : []
	const lessons = decisions({ learning: p.learning }).filter((d) => d.decision === 'promoted' && d.role && d.role !== 'any')
	return { ownerRules, lessons }
}

function lessonItems(lessons, role) {
	return lessons.filter((d) => d.role === role).map((d) => ({ id: `L-${d.candidate.slice(0, 6)}`, text: d.lesson }))
}

export function checklistFor(src, role) {
	return [...checklist(src.ownerRules, role), ...lessonItems(src.lessons, role)]
}

function roleRules(src, role) {
	const lessons = lessonItems(src.lessons, role)
	const owner = roleBlock(src.ownerRules, role)
	const kept = lessons.length ? `## Lessons kept for this role\n\n${lessons.map((l) => `- ${l.id}: ${l.text}`).join('\n')}\n` : ''
	return [owner, kept].filter(Boolean).join('\n')
}

const body = (markdown) => markdown.replace(/^---\n[\s\S]*?\n---\n/, '').trim()

export function renderText(p, text, { tiers = loadTiers(p).tiers, src = roleSources(p), depth = 0 } = {}) {
	if (depth > 3) throw new Error('{{INCLUDE}} nests too deep')
	const tier = (n) => {
		if (!tiers[n]) throw new Error(`unknown tier ${n}`)
		return tiers[n]
	}
	const checklists = Object.fromEntries(CHECKLIST_ROLES.map((r) => [r, checklistFor(src, r)]))
	return text
		.replace(/\{\{INCLUDE:([\w-]+)\}\}/g, (_, name) => renderText(p, body(fs.readFileSync(path.join(KIT, 'global', 'agents', `${name}.md`), 'utf8')), { tiers, src, depth: depth + 1 }))
		.replaceAll('{{RULES}}', p.rulesTool)
		.replaceAll('{{LESSONS}}', p.lessonsTool)
		.replaceAll('{{SCREEN}}', p.screenTool)
		.replaceAll('{{PROMOTE}}', p.promoteTool)
		.replaceAll('{{AST_GREP}}', p.astGrep)
		.replaceAll('{{PRINCIPLES}}', p.principles)
		.replaceAll('{{OC}}', p.oc)
		.replaceAll('{{TIERS_JSON}}', JSON.stringify(tiers))
		.replaceAll('{{CHECKLIST_JSON}}', JSON.stringify(checklists))
		.replace(/\n?\{\{ROLE_RULES:([\w-]+)\}\}/g, (_, role) => {
			const block = roleRules(src, role)
			return block ? `\n\n${block.trimEnd()}` : ''
		})
		.replace(/\n?\{\{CHECKLIST:([\w-]+)\}\}/g, (_, role) => {
			const items = checklists[role] ?? checklistFor(src, role)
			return items.length ? `\n\n${checklistBlock(items).trimEnd()}` : ''
		})
		.replace(/\{\{TIER:(\w+)\}\}/g, (_, n) => tier(n))
}

export const renderFile = (p, rel) => renderText(p, fs.readFileSync(path.join(KIT, rel), 'utf8'))
export const renderFeature = (p) => renderFile(p, path.join('templates', 'openchamber', 'workflows', 'feature.js'))
