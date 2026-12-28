import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Runs the feature workflow as OpenChamber does (a script body with its globals), with fake agents.
const TEMPLATE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'openchamber', 'workflows', 'feature.js'), 'utf8')
const AsyncFunction = (async () => {}).constructor

const PLAN = '## Need\nA way back.\n\n## Acceptance checks\n1. **test**: the note page links "Back to all notes" to /.\n2. **browser**: at 1440 and 375, click it, land on the list; Back returns to the note.\n\n## Steps\n1. Add the link.\n'

async function runFeature(answers, extraArgs = {}) {
	const body = TEMPLATE.replace('export const meta', 'const meta').replace('{{TIERS_JSON}}', JSON.stringify({ strong: 'p/s', standard: 'p/m', light: 'p/l', cheap: 'p/c' })).replace('{{CHECKLIST_JSON}}', '{}')
	const prompts = {}
	const agent = async (prompt, opts) => {
		prompts[opts.id] = prompt
		const key = Object.keys(answers).find((k) => opts.id.startsWith(k))
		return key ? answers[key] : null
	}
	const args = { goal: 'Add a back link', plan: PLAN, base: 'main', branch: '', maxBuildRounds: 1, maxReviewRounds: 1, buildTier: 'strong', verifyTier: 'light', securityTier: 'strong', riskTier: 'standard', usabilityTier: 'standard', learnTier: 'standard', pr: false, ...extraArgs }
	const run = new AsyncFunction('args', 'agent', 'parallel', 'phase', 'log', 'ask', body)
	const result = await run(args, agent, (fns) => Promise.all(fns.map((f) => f())), () => {}, () => {}, async () => null)
	return { result, prompts }
}

const BUILT = { pwd: '/w', base_sha: 'a1', branch: 'feature/back', head: 'b2', done: true, commands: [{ cmd: './dev-env check', exit: 0 }], unproven: ['Check 2 (browser) was not run; left for the review'], summary: 'done' }
const VERIFIED = { head: 'b2', dirty: false, check_exit: 0, build_exit: 0, app_exit: 0, app_url: 'http://localhost:26010', failures: [] }
const clean = (extra = {}) => ({ blocking: [], notes: [], ...extra })
const base = { 'build-': BUILT, 'verify-': VERIFIED, 'review-sec-': clean(), 'review-risk-': clean(), 'stop-app': 'stopped' }

test('the usability reviewer gets the acceptance checks and what the builder left unproven, and proves the browser checks as written', async () => {
	const { prompts } = await runFeature({ ...base, 'review-use-': clean() })
	const use = prompts['review-use-1']
	assert.match(use, /2\. \*\*browser\*\*: at 1440 and 375, click it, land on the list; Back returns to the note\./)
	assert.match(use, /Check 2 \(browser\) was not run; left for the review/)
	assert.match(use, /exactly as written/)
	assert.match(prompts['review-risk-1'], /Check 2 \(browser\) was not run; left for the review/)
})

test('once the reviews ran, the report lists what they left unproven, not the builder\'s list from before them', async () => {
	const proven = await runFeature({ ...base, 'review-use-': clean() })
	assert.deepEqual(proven.result.unproven, [])
	const notProven = await runFeature({ ...base, 'review-use-': clean({ unproven: ['Check 2: the screen tool has no Back button, so "Back returns to the note" is unproven'] }) })
	assert.deepEqual(notProven.result.unproven, ['Check 2: the screen tool has no Back button, so "Back returns to the note" is unproven'])
})

test('when the checks never pass, the review does not run and the builder\'s unproven list stands', async () => {
	const { result, prompts } = await runFeature({ ...base, 'verify-': { ...VERIFIED, check_exit: 1, app_exit: -1, failures: ['test failed'] } })
	assert.equal(prompts['review-use-1'], undefined)
	assert.equal(result.status, 'checks failing')
	assert.deepEqual(result.unproven, BUILT.unproven)
})

test('with pr, the run ends by pushing the branch and opening a pull request against the base, and reports its address', async () => {
	const { result, prompts } = await runFeature({ ...base, 'review-use-': clean(), 'pr': { pushed: true, pr_url: 'https://example.test/o/r/pull/7', error: '' } }, { pr: true })
	assert.match(prompts.pr, /git push -u origin feature\/back/)
	assert.match(prompts.pr, /gh pr create --base main --head feature\/back/)
	assert.equal(result.pr_url, 'https://example.test/o/r/pull/7')
})

test('a pull request that could not be opened is reported with the reason; without pr no push is asked for', async () => {
	const failed = await runFeature({ ...base, 'review-use-': clean(), 'pr': { pushed: false, pr_url: '', error: 'Push blocked: ./dev-env check and build failed' } }, { pr: true })
	assert.equal(failed.result.pr_url, null)
	assert.match(failed.result.pr_error, /Push blocked/)
	const none = await runFeature({ ...base, 'review-use-': clean() })
	assert.equal(none.prompts.pr, undefined)
	assert.equal(none.result.pr_url, undefined)
})
