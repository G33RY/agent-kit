#!/usr/bin/env node
// Adds the kit's feature workflow to a project, rendered with the owner's model tiers, and
// registers it so every `install.sh apply` re-renders it after a tier change.
//   workflow-add <repo-dir> [--force]
import { paths, addWorkflow } from '../install.mjs'

const [repo, ...flags] = process.argv.slice(2)
if (!repo) {
	console.log('usage: workflow-add <repo-dir> [--force]')
	process.exit(2)
}
try {
	console.log(`workflow-add: wrote ${addWorkflow(paths(), repo, { force: flags.includes('--force') })}`)
} catch (err) {
	console.log(`workflow-add: ${err.message}`)
	process.exitCode = 1
}
