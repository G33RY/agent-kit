#!/usr/bin/env node
// Tokens and list-price cost of an OpenChamber workflow run, per step (phase) and per agent.
// OpenChamber records each agent's usage in its run file; under the claude-agent provider the
// recorded cost is 0 (subscription), so cost is priced from tokens at Anthropic list prices.
//   node tools/workflow-cost.mjs <runId> [--json]
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { price } from '../bin/prices.mjs'

export function summarize(run) {
	const rows = run.agents.map((a) => {
		const u = a.usage ?? {}
		const model = a.modelUsed ?? a.model
		return { phase: a.phase ?? '-', label: a.label ?? a.key, model, state: a.state, input: u.input ?? 0, output: (u.output ?? 0) + (u.reasoning ?? 0), cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, usd: price(model, u) }
	})
	const phases = {}
	for (const r of rows) {
		const p = (phases[r.phase] ??= { phase: r.phase, agents: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpriced: 0 })
		p.agents++
		for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) p[k] += r[k]
		if (r.usd === null) p.unpriced++
		else p.usd += r.usd
	}
	const total = Object.values(phases).reduce((t, p) => ({ usd: t.usd + p.usd, tokens: t.tokens + p.input + p.output + p.cacheRead + p.cacheWrite }), { usd: 0, tokens: 0 })
	return { runId: run.id, name: run.name, state: run.state, agents: rows, phases: Object.values(phases), total }
}

const runFile = (id) => path.join(process.env.OPENCHAMBER_DATA_DIR || path.join(os.homedir(), '.config', 'openchamber'), 'workflow-runs', `${id}.json`)

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
	const id = process.argv[2]
	if (!id) {
		console.log('usage: workflow-cost.mjs <runId> [--json]')
		process.exit(2)
	}
	const s = summarize(JSON.parse(fs.readFileSync(runFile(id), 'utf8')))
	if (process.argv.includes('--json')) console.log(JSON.stringify(s, null, 2))
	else {
		const k = (n) => `${(n / 1000).toFixed(1)}k`
		console.log(`${s.name} ${s.runId} (${s.state})`)
		for (const a of s.agents) console.log(`  ${a.phase.padEnd(8)} ${a.label.slice(0, 34).padEnd(34)} ${String(a.model).padEnd(24)} in ${k(a.input)} out ${k(a.output)} read ${k(a.cacheRead)} write ${k(a.cacheWrite)}  ${a.usd === null ? 'unpriced' : `$${a.usd.toFixed(3)}`}`)
		for (const p of s.phases) console.log(`  step ${p.phase}: ${p.agents} agents, $${p.usd.toFixed(3)}${p.unpriced ? ` (+${p.unpriced} unpriced)` : ''}`)
		console.log(`  total: ${k(s.total.tokens)} tokens, $${s.total.usd.toFixed(3)} at list prices`)
	}
}
