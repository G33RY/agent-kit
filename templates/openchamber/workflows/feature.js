// agent-kit feature workflow: code decides that every step runs; agents decide what goes in.
// Plan -> owner question when the planner challenges or must ask -> Build -> Verify (bounded
// loop back to the builder) -> parallel Review (bounded fix loop) -> Learn (candidates only).
// With `plan` (a plan approved in the Plan chat, passed by the kit's plugin when the owner says
// "build"), it starts at Build. Start it from a session in the worktree the feature is built in:
// every agent works there.
// Models are named by tier. The tiers resolve to the owner's ~/.config/opencode/agent-kit/tiers.json,
// filled in when the kit adds or updates this file (owner rule: never hard-code model ids).
// The planner always runs on the strong tier (owner rule); it has no tier argument.
export const meta = {
	name: 'feature',
	description: 'Build one feature the owner asked for: plan, ask once, build, verify, review, learn.',
	phases: ['Plan', 'Decide', 'Build', 'Verify', 'Review', 'Learn'],
	args: {
		goal: { type: 'text', description: "The owner's request, word for word", required: true },
		plan: { type: 'text', description: 'A plan the owner approved in the Plan chat; when given, the run starts at Build', default: '' },
		base: { type: 'string', description: 'The branch the feature starts from', default: 'main' },
		branch: { type: 'string', description: 'Branch to build on; empty lets the builder name it feature/<short-name>', default: '' },
		maxBuildRounds: { type: 'integer', description: 'Verify failures sent back to the builder before asking the owner', default: 3 },
		maxReviewRounds: { type: 'integer', description: 'Blocking reviews sent back to the builder before asking the owner', default: 2 },
		buildTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'strong' },
		verifyTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'light', description: 'Runs the check scripts and reports exit codes' },
		securityTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'strong' },
		riskTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'standard', description: 'Checklist review' },
		usabilityTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'standard', description: 'First-time-user walk through the screen' },
		learnTier: { type: 'string', enum: ['strong', 'standard', 'light', 'cheap'], default: 'standard' },
		pr: { type: 'boolean', description: 'End by pushing the branch and opening a pull request against the base', default: false },
	},
}

const TIERS = {{TIERS_JSON}}
function tier(name) {
	if (!TIERS[name]) throw new Error(`model tier ${name} is not configured in tiers.json`)
	return TIERS[name]
}

// The reviewers' checklists: the owner's rules and kept lessons for their role. Each line must be
// answered by id; a review that skips one is asked again, then counted as blocking.
const CHECKLISTS = {{CHECKLIST_JSON}}

const str = { type: 'string' }
const strs = { type: 'array', items: str }
const PLAN = {
	type: 'object',
	properties: {
		need: str,
		files_read: strs,
		challenge: {
			type: 'object',
			properties: { raised: { type: 'boolean' }, proposal: str, fact: str, options: strs, recommended: str, owner_way_wins_if: str },
			required: ['raised'],
		},
		questions: {
			type: 'array',
			items: { type: 'object', properties: { question: str, recommended: str, why: str, options: strs }, required: ['question', 'recommended', 'options'] },
		},
		owner_words: strs,
		acceptance: {
			type: 'array',
			items: { type: 'object', properties: { id: str, check: str, owner_words: strs, how: { type: 'string', enum: ['test', 'browser'] } }, required: ['id', 'check', 'how'] },
		},
		concerns: strs,
		steps: strs,
		out_of_scope: strs,
		assumptions: strs,
		suggestions: strs,
	},
	required: ['need', 'challenge', 'questions', 'acceptance', 'steps'],
}
const BUILD = {
	type: 'object',
	properties: {
		pwd: str,
		base_sha: str,
		branch: str,
		head: str,
		done: { type: 'boolean' },
		challenge: str,
		commands: { type: 'array', items: { type: 'object', properties: { cmd: str, exit: { type: 'integer' } }, required: ['cmd', 'exit'] } },
		unproven: strs,
		summary: str,
	},
	required: ['pwd', 'base_sha', 'branch', 'head', 'done', 'commands', 'summary'],
}
const VERIFY = {
	type: 'object',
	properties: { head: str, dirty: { type: 'boolean' }, check_exit: { type: 'integer' }, build_exit: { type: 'integer' }, app_exit: { type: 'integer' }, app_url: str, failures: strs },
	required: ['head', 'dirty', 'check_exit', 'build_exit', 'app_exit', 'failures'],
}
const REVIEW = {
	type: 'object',
	properties: {
		blocking: { type: 'array', items: { type: 'object', properties: { file: str, line: { type: 'integer' }, issue: str, evidence: str, fix: str }, required: ['file', 'issue', 'evidence'] } },
		notes: strs,
		unproven: strs,
		checklist: { type: 'array', items: { type: 'object', properties: { id: str, answer: { type: 'string', enum: ['pass', 'fail', 'n/a'] }, evidence: str }, required: ['id', 'answer', 'evidence'] } },
	},
	required: ['blocking', 'notes'],
}
const PR = {
	type: 'object',
	properties: { pushed: { type: 'boolean' }, pr_url: str, error: str },
	required: ['pushed', 'pr_url', 'error'],
}
const DECIDE = {
	type: 'object',
	properties: { verdict: { type: 'string', enum: ['keep_plan', 'revise_plan', 'owner_must_decide'] }, reason: str, question: str, options: strs, recommended: str },
	required: ['verdict', 'reason'],
}

const json = (v) => JSON.stringify(v, null, 2)
const goalBlock = `## The owner's request, word for word\n\n${args.goal}\n`
const failures = [] // what went wrong in this run, for the Learn phase
const decisions = [] // the owner's answers, binding for every later step

// The planner's options are the answers besides its recommendation; drop any that repeat it.
function choicesFor(recommended, options) {
	const norm = (t) => String(t).toLowerCase().replace(/\(recommended\)/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
	const rec = norm(recommended)
	const rest = options.filter((o) => o && !/\brecommended\b/i.test(o) && norm(o) !== rec && !rec.startsWith(norm(o)))
	return [...new Set([recommended, ...rest].filter(Boolean))]
}

async function askOwner(question, options, recommended) {
	const a = await ask(`${question}\n\nRecommended: ${recommended}`, { choices: choicesFor(recommended, options) })
	const answer = { question, recommended, answer: a?.choice ?? null, note: a?.note ?? '' }
	decisions.push(answer)
	return answer
}

// Several questions: one card first, so the owner can take every recommendation at once.
async function askAll(items) {
	if (items.length > 1) {
		const list = items.map((q, i) => `${i + 1}. ${q.question}\n   Recommended: ${q.recommended}`).join('\n')
		const a = await ask(`The plan needs ${items.length} decisions from you:\n\n${list}`, { choices: ['Go with all the recommendations', 'Answer them one by one'] })
		if (a?.choice === 'Go with all the recommendations') {
			const answers = items.map((q) => ({ question: q.question, recommended: q.recommended, answer: q.recommended, note: a.note ?? '' }))
			decisions.push(...answers)
			return answers
		}
	}
	const answers = []
	for (const q of items) answers.push(await askOwner(q.question, q.options ?? [], q.recommended))
	return answers
}

// ---- Plan ----
const approvedPlan = args.plan.trim()
let planId = null
let plan = null
if (approvedPlan) log('Plan: approved in the Plan chat; starting at Build')
else {
	phase('Plan')
	planId = 'plan-1'
	plan = await agent(
		`${goalBlock}\nPlan this feature for the repository in your working directory. Follow your planner instructions. Return the plan. In each question, options are the answers besides your recommended one.`,
		{ id: planId, agent: 'planner', model: tier('strong'), schema: PLAN, label: 'Planner' },
	)
	if (!plan) throw new Error('The planner gave no usable plan')

	// ---- Decide: ask once, only what the plan needs ----
	phase('Decide')
	for (let round = 1; round <= 2 && (plan.challenge?.raised || plan.questions.length); round++) {
		const items = []
		if (plan.challenge?.raised) {
			const c = plan.challenge
			items.push({ question: `${c.proposal ? `Your proposal: ${c.proposal}. ` : ''}${c.fact}${c.owner_way_wins_if ? ` Your way is the better choice if ${c.owner_way_wins_if}.` : ''}`, options: c.options ?? [], recommended: c.recommended })
		}
		for (const q of plan.questions) items.push({ question: `${q.question}${q.why ? ` (${q.why})` : ''}`, options: q.options, recommended: q.recommended })
		const answers = await askAll(items)
		const next = `plan-${round + 1}`
		plan = await agent(
			`The owner answered:\n${json(answers)}\n\nThese are binding decisions. Revise the whole plan with them. Ask again only if an answer opened a new decision that changes the plan; otherwise questions is empty and the challenge is not raised.`,
			{ id: next, forkFrom: planId, schema: PLAN, label: `Planner, revision ${round}` },
		)
		if (!plan) throw new Error('The planner gave no usable revised plan')
		planId = next
	}
	log(`Plan: ${plan.acceptance.length} acceptance checks, ${plan.steps.length} steps`)
}
const planBlock = approvedPlan || json(plan)
// The acceptance checks: the planner's list, or the section of the approved plan.
const acceptanceBlock = approvedPlan ? (approvedPlan.match(/## Acceptance checks\s*\n([\s\S]*?)(?=\n## |$)/)?.[1]?.trim() ?? approvedPlan) : json(plan.acceptance)

// ---- Build, Verify (bounded loop) ----
let buildId = null
let buildN = 0
let build = null
async function runBuilder(prompt, label) {
	buildN += 1
	const id = `build-${buildN}`
	const opts = buildId ? { id, forkFrom: buildId, schema: BUILD, label, phase: 'Build' } : { id, agent: 'builder', model: tier(args.buildTier), schema: BUILD, label, phase: 'Build' }
	const r = await agent(prompt, opts)
	if (!r) throw new Error(`${label} failed to answer`)
	buildId = id
	if (r.challenge?.trim()) {
		// A planner from this run continues its own session; with an approved plan a fresh one reads it.
		const planner = planId ? { forkFrom: planId } : { agent: 'planner', model: tier('strong') }
		const context = planId ? '' : `${goalBlock}\n## The approved plan\n\n${planBlock}\n\n`
		const d = await agent(
			`${context}The builder challenges the plan:\n${r.challenge}\n\nDecide on the evidence. keep_plan: the plan stands. revise_plan: revise it, only when this does not change what the owner asked. owner_must_decide: it drops or changes what the owner asked, touches money or user data, or is hard to undo; then write one question with options and your recommendation.`,
			{ id: `decide-${buildN}`, ...planner, schema: DECIDE, label: 'Planner decides a challenge', phase: 'Decide' },
		)
		let instruction = d?.verdict === 'revise_plan' ? `The planner accepts your challenge: ${d.reason}` : `The plan stands: ${d?.reason ?? 'no decision'}`
		if (d?.verdict === 'owner_must_decide') {
			const a = await askOwner(d.question, d.options ?? [], d.recommended)
			instruction = `The owner decided: ${a.answer}${a.note ? ` (${a.note})` : ''}. This is binding.`
		}
		return runBuilder(`${instruction}\nContinue building, and return when done or blocked.`, `Builder after a challenge`)
	}
	return r
}
async function verify(round) {
	const v = await agent(
		`You verify a builder's work; you change nothing. In your working directory run, in order: \`git status --porcelain\`, \`git rev-parse HEAD\`, \`./dev-env install && ./dev-env env\`, \`./dev-env check\`, \`./dev-env build\`. Only when check and build both exit 0, start the app for the reviewers: \`./dev-env stop; ./dev-env start && ./dev-env ready\`; report that exit as app_exit and the address ready printed as app_url, and leave it running (otherwise app_exit is -1). Report the exit codes exactly as they were; dirty is true when git status printed anything. In failures, quote the lines that state each failure's cause, at most 20 lines each.`,
		{ id: `verify-${round}`, agent: 'reviewer', model: tier(args.verifyTier), schema: VERIFY, label: `Verify ${round}`, phase: 'Verify' },
	)
	const ok = !!v && v.check_exit === 0 && v.build_exit === 0 && v.app_exit === 0 && !v.dirty
	if (!ok) failures.push({ phase: 'verify', round, result: v })
	return { ok, v }
}

phase('Build')
build = await runBuilder(
	`${goalBlock}\n## The approved plan\n\n${planBlock}\n\n## The owner's decisions\n\n${json(decisions)}\n\nBuild it in your working directory, following your builder instructions. Before any change: run \`git rev-parse HEAD\` and report it as base_sha, then create and switch to the branch ${args.branch ? `\`${args.branch}\`` : 'feature/<a short name for this feature>'} from there (\`git switch -c\`). Never commit on ${args.base}.`,
	'Builder',
)

async function buildUntilVerified(maxRounds) {
	for (let round = 1; ; round++) {
		phase('Verify')
		const { ok, v } = await verify(`${buildN}`)
		if (ok) return v
		if (round >= maxRounds) {
			const a = await askOwner(`The checks still fail after ${round} rounds. Latest failures: ${(v?.failures ?? ['the verifier gave no answer']).join(' | ').slice(0, 1500)}`, ['Stop here and keep the branch as it is'], 'Give the builder one more round')
			if (a.answer !== 'Give the builder one more round') return null
		}
		phase('Build')
		build = { ...build, ...(await runBuilder(`Verification failed on your last commit:\n${json(v)}\n\nFind the cause, fix it, commit, and re-run the checks.`, `Builder fix ${round}`)), base_sha: build.base_sha }
	}
}

let verified = await buildUntilVerified(args.maxBuildRounds)

// ---- Review (parallel, bounded fix loop) ----
const unanswered = (items, r) => items.filter((c) => !(r?.checklist ?? []).some((a) => a.id === c.id && a.evidence?.trim()))
// One review with its role's checklist enforced: a skipped line is asked once more, then blocks;
// a line answered "fail" blocks too.
async function review(prompt, { id, agent: role, model, label }) {
	const items = CHECKLISTS[role] ?? []
	const answerAll = items.length ? `\n\nAnswer every line of your checklist in \`checklist\`, by id: ${items.map((c) => c.id).join(', ')}.` : ''
	let r = await agent(`${prompt}${answerAll}`, { id, agent: role, model, schema: REVIEW, label, phase: 'Review' })
	if (r && unanswered(items, r).length) {
		r = (await agent(`Your review left these checklist lines unanswered: ${unanswered(items, r).map((c) => `${c.id}: ${c.text}`).join(' | ')}. Answer every line with pass, fail or n/a and your evidence, and return the whole review again.`, { id: `${id}-checklist`, forkFrom: id, schema: REVIEW, label: `${label}, checklist`, phase: 'Review' })) ?? r
	}
	if (!r) return null
	const skipped = unanswered(items, r).map((c) => ({ file: '-', issue: `The review skipped checklist line ${c.id}: ${c.text}`, evidence: 'no answer with evidence for this id' }))
	const failed = (r.checklist ?? []).filter((a) => a.answer === 'fail').map((a) => ({ file: '-', issue: `Checklist line ${a.id} fails: ${items.find((c) => c.id === a.id)?.text ?? ''}`, evidence: a.evidence }))
	return { ...r, blocking: [...r.blocking, ...skipped, ...failed] }
}
let reviewBlocking = []
let reviewUnproven = null // what the last review round could not prove; null until a review ran
for (let round = 1; verified && round <= args.maxReviewRounds + 1; round++) {
	phase('Review')
	// What the builder could not prove is handed to the reviewers: each proves it or lists it in unproven.
	const leftOpen = build.unproven?.length ? `\n\n## Left unproven by the builder\n\n${build.unproven.map((u) => `- ${u}`).join('\n')}\n\nProve each of these that falls in your review, or list it in \`unproven\` with why.` : ''
	const checksBlock = `## Acceptance checks\n\n${acceptanceBlock}${leftOpen}`
	const brief = `${goalBlock}\n${checksBlock}\n\n## The owner's decisions\n\n${json(decisions)}\n\nThe change is \`git diff ${build.base_sha}...HEAD\` on branch \`${build.branch}\` in your working directory. The app is running at ${verified.app_url}: use it, but never start or stop it.`
	const [sec, risk, use] = await parallel([
		() => review(`${brief}\n\nReview security and privacy, including every side channel of anything private. Prove a leak or its absence with requests to the running app as different people.`, { id: `review-sec-${round}`, agent: 'reviewer', model: tier(args.securityTier), label: `Security and privacy review ${round}` }),
		() => review(`${brief}\n\nReview pull-request risk and goal fit: each acceptance check met and truly tested with the owner's exact values, data kept, nothing unrequested, no weakened tests. Read the code and run the tests.`, { id: `review-risk-${round}`, agent: 'reviewer', model: tier(args.riskTier), label: `Risk review ${round}` }),
		() => review(`${goalBlock}\n${checksBlock}\n\nThe app is running at ${verified.app_url}. Use it as a first-time user, at 1440 and at 375 wide, following your instructions. Run every browser acceptance check above exactly as written, at both widths; list in \`unproven\` each step you could not do, and why. In blocking, file is the screenshot path and evidence the steps and what you saw.`, { id: `review-use-${round}`, agent: 'usability-reviewer', model: tier(args.usabilityTier), label: `Usability review ${round}` }),
	])
	reviewBlocking = [...(sec?.blocking ?? []), ...(risk?.blocking ?? []), ...(use?.blocking ?? [])]
	reviewUnproven = [...new Set([...(sec?.unproven ?? []), ...(risk?.unproven ?? []), ...(use?.unproven ?? [])])]
	if (!sec || !risk || !use) reviewBlocking.push({ file: '-', issue: 'a reviewer gave no answer', evidence: 'review agent failed' })
	if (!reviewBlocking.length) break
	failures.push({ phase: 'review', round, blocking: reviewBlocking })
	if (round > args.maxReviewRounds) break
	phase('Build')
	build = { ...build, ...(await runBuilder(`The review found blocking defects:\n${json(reviewBlocking)}\n\nFix each with a test that fails before the fix, commit, and re-run the checks.`, `Builder review fix ${round}`)), base_sha: build.base_sha }
	verified = await buildUntilVerified(args.maxBuildRounds)
}

// Verify left the app running for the reviewers; stop it.
await agent('Run `./dev-env stop` in your working directory and answer with its output line. Do nothing else.', { id: 'stop-app', agent: 'reviewer', model: tier('light'), label: 'Stop the app', phase: 'Review' })

// ---- Learn: candidates only ----
let lessons = 'no failures, no lesson'
// The owner choosing against a recommendation is a signal too: the recommendation was off.
if (failures.length || decisions.some((d) => d.answer !== d.recommended)) {
	phase('Learn')
	lessons =
		(await agent(`A feature run finished. Its failures and the owner's answers:\n${json({ failures, decisions })}\n\nRecord candidate lessons following your instructions.`, { id: 'learn', agent: 'lesson-scribe', model: tier(args.learnTier), label: 'Candidate lessons', phase: 'Learn' })) ?? 'the lesson agent failed'
}

const status = !verified ? 'checks failing' : reviewBlocking.length ? 'review blocking' : 'verified and reviewed'

// ---- Pull request (only when asked for); the pre-push hook still gates the push ----
let pullRequest = null
if (args.pr && build?.branch) {
	const r = await agent(
		`${goalBlock}\nThe feature is built on branch \`${build.branch}\` in your working directory; the run ended with status "${status}". Do only this: run \`git push -u origin ${build.branch}\`, then \`gh pr create --base ${args.base} --head ${build.branch}\` with a short title and a body that says what changed and the status "${status}". Report pushed, the pull request's address as pr_url, and in error the lines that state why a step failed (empty when none). Never push to ${args.base}, never force-push, never skip hooks.`,
		{ id: 'pr', agent: 'builder', model: tier('light'), schema: PR, label: 'Push and open the pull request', phase: 'Review' },
	)
	pullRequest = r?.pushed && r.pr_url?.trim() ? { pr_url: r.pr_url.trim(), pr_error: '' } : { pr_url: null, pr_error: r?.error?.trim() || 'the pull-request agent gave no answer' }
}

return {
	status,
	branch: build?.branch,
	head: verified?.head ?? build?.head,
	acceptance: approvedPlan ? acceptanceBlock.split('\n').filter((l) => l.trim()) : plan.acceptance.map((a) => `${a.id}: ${a.check}`),
	decisions,
	unproven: reviewUnproven ?? build?.unproven ?? [],
	open_blocking: reviewBlocking,
	lessons,
	...pullRequest,
	cost: 'per-step tokens and cost: node <agent-kit>/tools/workflow-cost.mjs <runId>',
}
