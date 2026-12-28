import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { add, list, UsageError } from '../bin/lessons.mjs'
import { summarize } from '../tools/workflow-cost.mjs'
import { price } from '../bin/prices.mjs'

test('a candidate lesson needs a trigger and evidence and is stored as a candidate, never applied', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lessons-'))
	assert.throws(() => add(dir, { lesson: 'Run the production build before hand-over.' }), UsageError)
	assert.throws(() => add(dir, { lesson: 'x'.repeat(241), trigger: 't', evidence: 'e' }), UsageError)
	add(dir, { lesson: 'Run the production build before hand-over.', trigger: 'build failed after merge', evidence: 'verify-1: build_exit 1', role: 'builder', kind: 'check' })
	const [c] = list(dir)
	assert.equal(c.status, 'candidate')
	assert.equal(c.kind, 'check')
})

test('workflow cost groups agents by step and prices tokens at list prices', () => {
	const run = {
		id: 'wf_x',
		name: 'feature',
		state: 'completed',
		agents: [
			{ key: 'a', label: 'Planner', phase: 'Plan', model: 'claude-agent/opus', state: 'completed', usage: { input: 1000, output: 1000, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0 } },
			{ key: 'b', label: 'Verify 1', phase: 'Verify', model: 'claude-agent/sonnet#low', state: 'completed', usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 1_000_000 } },
		],
	}
	const s = summarize(run)
	assert.equal(s.phases.length, 2)
	assert.ok(Math.abs(s.phases[0].usd - (0.004 + 0.02 + 0.2)) < 1e-9)
	assert.ok(Math.abs(s.phases[1].usd - 2.5) < 1e-9)
	assert.equal(price('unknown/model', {}), null)
})
