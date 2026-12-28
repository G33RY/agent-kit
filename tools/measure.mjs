#!/usr/bin/env node
// Always-on cost of the kit: the text OpenCode puts in every system prompt, as it puts it
// ("Instructions from: <path>\n<content>"). Estimate at 4 characters per token (OpenCode's
// own context estimator); pass --exact to count with Claude's tokenizer through the Claude
// Code CLI (two tiny calls: with and without the text, same system prompt otherwise).
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { paths, desiredFiles } from '../install.mjs'
import { render, emptyStore } from '../bin/rules.mjs'

const p = paths()
const principles = desiredFiles(p).find((f) => f.target.endsWith('AGENTS.md'))
const ownerFile = path.join(p.rulesDir, 'owner-rules.md')
const owner = fs.existsSync(ownerFile) ? fs.readFileSync(ownerFile, 'utf8') : render(emptyStore())
const block = (file, text) => `Instructions from: ${file}\n${text}`
const parts = [
	{ name: 'Principles (AGENTS.md)', text: block(principles.target, principles.content) },
	{ name: 'owner rules (live file)', text: block(ownerFile, owner) },
]

// --exact needs MEASURE_MODEL: a model name the claude CLI accepts.
const model = process.env.MEASURE_MODEL
function exact(text) {
	if (!model) throw new Error('set MEASURE_MODEL to the model to count with')
	const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp/opencode', 'kit-measure-'))
	const count = (system) => {
		const f = path.join(dir, 'system.txt')
		fs.writeFileSync(f, system)
		const out = execFileSync('claude', ['-p', 'Reply with OK.', '--model', model, '--output-format', 'json', '--setting-sources', '', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--system-prompt-file', f], { cwd: dir, encoding: 'utf8', timeout: 120_000 })
		const u = JSON.parse(out).usage
		return u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
	}
	return count(`You are a test.\n\n${text}`) - count('You are a test.')
}

const want = process.argv.includes('--exact')
const rows = parts.map((r) => ({
	name: r.name,
	chars: r.text.length,
	est: Math.round(r.text.length / 4),
	exact: want && r.text ? exact(r.text) : undefined,
}))
const total = rows.slice(0, 2).reduce((a, r) => ({ chars: a.chars + r.chars, est: a.est + r.est, exact: want ? a.exact + r.exact : undefined }), { chars: 0, est: 0, exact: 0 })
for (const r of [...rows.slice(0, 2), { name: 'kit total (always on)', ...total }, rows[2]]) {
	console.log(`${r.name.padEnd(32)} ${String(r.chars).padStart(6)} chars  ~${String(r.est).padStart(5)} tokens (est)${r.exact !== undefined ? `  ${r.exact} tokens (exact)` : ''}`)
}
