import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { add, list, learningDir, UsageError } from '../bin/lessons.mjs'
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

test('a model with no list price has no price', () => {
	assert.equal(price('unknown/model', {}), null)
})

test("the lessons store follows the session's OpenCode config: OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME, then the home config", () => {
	const home = os.homedir()
	assert.equal(learningDir({ OPENCODE_CONFIG_DIR: '/s/oc', XDG_CONFIG_HOME: '/s/xdg' }), '/s/oc/learning')
	assert.equal(learningDir({ XDG_CONFIG_HOME: '/s/xdg' }), '/s/xdg/opencode/learning')
	assert.equal(learningDir({}), path.join(home, '.config', 'opencode', 'learning'))
	assert.equal(learningDir({ AGENT_KIT_LEARNING_DIR: '/s/l', OPENCODE_CONFIG_DIR: '/s/oc' }), '/s/l')
})
