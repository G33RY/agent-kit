#!/usr/bin/env node
// Adds the dev-env contract to a repository: the engine and its shim, a dev-env.json
// with detected defaults, `.dev-env/` in .gitignore, the OpenChamber worktree setup
// command and a pre-push hook that runs `./dev-env build`. Idempotent: a second run
// changes nothing. `--update` refreshes only the engine and its shim.
//
//   dev-env-add <repo-dir> [--update]
//
// Exit codes: 0 done; 1 failed; 2 done except the pre-push hook (an existing hook
// or core.hooksPath that dev-env-add will not overwrite; the message says what to add).
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const KIT_TEMPLATE = path.resolve(import.meta.dirname, '../templates/dev-env')
export const SETUP_COMMAND = './dev-env install && ./dev-env env'
export const HOOK_MARKER = '# dev-env-gate (agent-kit)'
export const HOOK = `#!/usr/bin/env bash
${HOOK_MARKER}: blocks a push when ./dev-env build fails.
# Installed by agent-kit bin/dev-env-add in the repository's common hooks directory,
# so every worktree shares it. It gates the checkout you push from.
set -uo pipefail
root="$(git rev-parse --show-toplevel)" || exit 1
[ -x "$root/dev-env" ] || exit 0
pushing=0
while read -r _local_ref local_sha _remote_ref _remote_sha; do
	[[ "$local_sha" =~ ^0+$ ]] || pushing=1
done
[ "$pushing" = 1 ] || exit 0 # only branch deletions
echo "pre-push: ./dev-env build in $root"
if (cd "$root" && ./dev-env build); then
	exit 0
fi
echo "pre-push: ./dev-env build failed, so the push is blocked. Fix the failure above and push again." >&2
exit 1
`

class AddError extends Error {}

const engineVersion = (text) => text.match(/export const VERSION = '([^']+)'/)?.[1] ?? 'unknown'

function git(dir, ...args) {
	return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function writeJson(file, value, indent) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	fs.writeFileSync(file, `${JSON.stringify(value, null, indent)}\n`)
}

// ---------- detection ----------

function parseDotenv(text) {
	const vars = {}
	for (const line of text.split('\n')) {
		const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
		if (!m) continue
		let v = m[2].trim()
		if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1)
		vars[m[1]] = v
	}
	return vars
}

// Defaults from the repository's own files: package manager from the lockfile, commands
// from package.json scripts, worktree-local SQLite paths from the env example and Prisma.
export function detectConfig(repo) {
	const notes = []
	const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
	const scripts = pkg.scripts ?? {}
	const has = (f) => fs.existsSync(path.join(repo, f))
	const pms = [['npm', 'package-lock.json'], ['pnpm', 'pnpm-lock.yaml']].filter(([, f]) => has(f)).map(([pm]) => pm)
	if (pms.length > 1) throw new AddError('both package-lock.json and pnpm-lock.yaml exist; remove the stale one first')
	const pm = pms[0] ?? null
	if (!pm) notes.push('no package-lock.json or pnpm-lock.yaml: ./dev-env install fails until a lockfile is committed')
	const tool = pm ?? 'npm'
	const runScript = (s) => (s === 'start' || s === 'test' ? `${tool} ${s}` : `${tool} run ${s}`)
	const exec = tool === 'pnpm' ? 'pnpm exec' : 'npx'

	const config = {}
	if (pm) config.packageManager = pm

	const envExample = ['.env.example', '.env.sample'].find(has)
	const example = envExample ? parseDotenv(fs.readFileSync(path.join(repo, envExample), 'utf8')) : {}
	const vars = { PORT: '{{PORT}}', APP_URL: 'http://localhost:{{PORT}}' }
	let dbBase = null
	for (const [k, v] of Object.entries(example)) {
		const sqliteUrl = k === 'DATABASE_URL' && v.match(/^file:(.*?)(\?.*)?$/)
		if (sqliteUrl) {
			dbBase = path.basename(sqliteUrl[1])
			vars[k] = `file:{{DIR}}/.dev-env/${dbBase}${sqliteUrl[2] ?? ''}`
		} else if (/_PATH$/.test(k) && /\.(db|sqlite3?)$/.test(v)) vars[k] = `{{DIR}}/.dev-env/${path.basename(v)}`
		else if (k === 'DATABASE_URL' && /^postgres/.test(v)) notes.push('DATABASE_URL is Postgres: give each worktree its own database (see the dev-env README, "Postgres")')
	}

	const schemaFile = ['prisma/schema.prisma', 'schema.prisma'].find(has)
	const schema = schemaFile ? fs.readFileSync(path.join(repo, schemaFile), 'utf8') : ''
	const prismaSqlite = /provider\s*=\s*"sqlite"/.test(schema)
	if (schemaFile) {
		config.install = { generate: [{ name: 'prisma generate', run: `${exec} prisma generate` }], generateInputs: [schemaFile] }
	}
	config.env = { file: '.env', ...(envExample ? { seedFrom: envExample } : {}), vars }
	if (prismaSqlite) {
		dbBase ??= 'data.db'
		vars.DATABASE_URL ??= `file:{{DIR}}/.dev-env/${dbBase}`
		const dir = path.dirname(schemaFile)
		const migrations = has(path.join(dir, 'migrations'))
		const typedSql = /typedSql/.test(schema) && has(path.join(dir, 'sql'))
		config.database = {
			kind: 'sqlite',
			file: `.dev-env/${dbBase}`,
			inputs: [schemaFile, ...(migrations ? [path.join(dir, 'migrations')] : []), ...(typedSql ? [path.join(dir, 'sql')] : [])],
			migrate: [migrations ? `${exec} prisma migrate deploy` : `${exec} prisma db push --skip-generate`, ...(typedSql ? [`${exec} prisma generate --sql`] : [])],
			seed: pkg.prisma?.seed ? [`${exec} prisma db seed`] : [],
		}
	} else if (schemaFile) notes.push(`${schemaFile} is not SQLite: add "database" to dev-env.json by hand`)

	if (scripts.dev) config.dev = { run: runScript('dev') }
	else if (scripts.start) config.dev = { run: runScript('start') }
	else notes.push('no "dev" or "start" script: add "dev" to dev-env.json')
	if (scripts.build) config.build = { run: runScript('build') }
	else notes.push('no "build" script: add "build" to dev-env.json, or ./dev-env build fails')
	if (scripts.start) config.prod = { run: runScript('start'), env: { PORT: '{{PORT_1}}' } }
	else notes.push('no "start" script: add "prod" to dev-env.json, or ./dev-env build fails')
	config.ready = { routes: ['/'] }

	const checks = []
	if (scripts.lint) checks.push({ name: 'lint', run: runScript('lint') })
	if (scripts.typecheck) checks.push({ name: 'typecheck', run: runScript('typecheck') })
	const test = scripts.test
	if (test && !/no test specified/.test(test)) {
		if (/\bvitest\b/.test(test) && !/\bvitest\s+run\b|--run\b/.test(test)) checks.push({ name: 'unit', run: tool === 'pnpm' ? 'pnpm test --run' : 'npm test -- --run' })
		else checks.push({ name: 'test', run: runScript('test') })
	}
	if (checks.length === 0) notes.push('no lint, typecheck or test script: add "checks" to dev-env.json, or ./dev-env check fails')
	config.checks = checks
	if (usesViteMiddlewareMode(repo)) {
		notes.push('Vite runs in middleware mode: its HMR websocket takes port 24678 in every worktree. Make the app pass server.hmr.port from an env var and add it to env.vars, e.g. "HMR_PORT": "{{PORT_2}}"')
	}
	return { config, notes }
}

function usesViteMiddlewareMode(repo) {
	const dirs = [repo, path.join(repo, 'server')]
	return dirs.some((dir) => fs.existsSync(dir) && fs.readdirSync(dir).some((name) => /\.(c|m)?(j|t)s$/.test(name) && fs.statSync(path.join(dir, name)).isFile() && /middlewareMode/.test(fs.readFileSync(path.join(dir, name), 'utf8'))))
}

// ---------- steps ----------

function copyEngine(repo, update) {
	const results = []
	for (const name of ['dev-env.mjs', 'dev-env']) {
		const src = path.join(KIT_TEMPLATE, name)
		const dst = path.join(repo, name)
		const want = fs.readFileSync(src, 'utf8')
		if (!fs.existsSync(dst)) {
			if (update) throw new AddError(`${name} is not in ${repo}; run dev-env-add without --update first`)
			fs.writeFileSync(dst, want, { mode: name === 'dev-env' ? 0o755 : 0o644 })
			results.push(`added ${name}${name === 'dev-env.mjs' ? ` (engine ${engineVersion(want)})` : ''}`)
			continue
		}
		const have = fs.readFileSync(dst, 'utf8')
		if (have === want) {
			results.push(`${name} current`)
		} else if (update) {
			fs.writeFileSync(dst, want)
			results.push(name === 'dev-env.mjs' ? `updated dev-env.mjs (engine ${engineVersion(have)} -> ${engineVersion(want)})` : 'updated dev-env')
		} else {
			results.push(`kept ${name}, which differs from the kit's${name === 'dev-env.mjs' ? ` (engine ${engineVersion(have)}; kit ${engineVersion(want)})` : ''}: run with --update to refresh it`)
		}
		if (name === 'dev-env') fs.chmodSync(dst, 0o755)
	}
	return results
}

function writeConfig(repo) {
	const file = path.join(repo, 'dev-env.json')
	if (fs.existsSync(file)) return { result: 'kept dev-env.json', notes: [] }
	const { config, notes } = detectConfig(repo)
	writeJson(file, config, '\t')
	const summary = [config.packageManager ?? 'no lockfile', config.dev && 'dev', config.build && 'build', config.prod && 'prod', config.database && 'sqlite database', `checks: ${config.checks.map((c) => c.name).join(', ') || 'none'}`].filter(Boolean)
	return { result: `wrote dev-env.json (${summary.join('; ')})`, notes }
}

// dev-env writes `.dev-env/` and the env file's managed block in every worktree; both must be
// ignored, or every worktree looks dirty and a verifier that requires a clean tree always fails.
function ignoreState(repo) {
	const file = path.join(repo, '.gitignore')
	const config = JSON.parse(fs.readFileSync(path.join(repo, 'dev-env.json'), 'utf8'))
	const wanted = ['.dev-env/', config.env?.file ?? '.env']
	const ignored = (p) => {
		try {
			git(repo, 'check-ignore', '-q', '--no-index', p)
			return true
		} catch {
			return false
		}
	}
	const missing = wanted.filter((p) => !ignored(p))
	if (!missing.length) return '.gitignore current'
	const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
	fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
	return `added ${missing.join(' and ')} to .gitignore`
}

// OpenChamber's repository config (.openchamber/project.json, version 1): the setup
// command runs in every new worktree it creates.
function openChamberSetup(repo) {
	const file = path.join(repo, '.openchamber', 'project.json')
	if (!fs.existsSync(file)) {
		writeJson(file, { version: 1, setupWorktree: [SETUP_COMMAND] }, 2)
		return 'wrote .openchamber/project.json (setupWorktree)'
	}
	let doc
	try {
		doc = JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (error) {
		throw new AddError(`.openchamber/project.json is not valid JSON (${error.message}); fix it first`)
	}
	if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== 1) throw new AddError('.openchamber/project.json is not an OpenChamber version 1 config; fix it first')
	if (doc.setupWorktree !== undefined && !Array.isArray(doc.setupWorktree)) throw new AddError('.openchamber/project.json: setupWorktree is not a list; fix it first')
	if (doc.setupWorktree?.includes(SETUP_COMMAND)) return '.openchamber/project.json current'
	doc.setupWorktree = [...(doc.setupWorktree ?? []), SETUP_COMMAND]
	writeJson(file, doc, 2)
	return 'added the setup command to .openchamber/project.json setupWorktree'
}

function prePushHook(repo) {
	const hooksPathSetting = (() => {
		try {
			return git(repo, 'config', '--get', 'core.hooksPath')
		} catch {
			return ''
		}
	})()
	if (hooksPathSetting) {
		return { ok: false, result: `NOT installed the pre-push hook: core.hooksPath is "${hooksPathSetting}". Make its pre-push hook run \`./dev-env build\` when ./dev-env exists (see ${HOOK_MARKER.slice(2)} in bin/dev-env-add.mjs).` }
	}
	const hooks = path.join(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'hooks')
	const file = path.join(hooks, 'pre-push')
	if (fs.existsSync(file)) {
		const have = fs.readFileSync(file, 'utf8')
		if (!have.includes(HOOK_MARKER)) return { ok: false, result: `NOT installed the pre-push hook: ${file} already exists and is not dev-env's. Add this to it: [ -x ./dev-env ] && ./dev-env build || exit 1` }
		if (have === HOOK) return { ok: true, result: 'pre-push hook current' }
		fs.writeFileSync(file, HOOK, { mode: 0o755 })
		fs.chmodSync(file, 0o755)
		return { ok: true, result: `updated the pre-push hook (${file})` }
	}
	fs.mkdirSync(hooks, { recursive: true })
	fs.writeFileSync(file, HOOK, { mode: 0o755 })
	return { ok: true, result: `installed the pre-push hook (${file})` }
}

export function add(repoArg, { update = false } = {}) {
	if (!repoArg) throw new AddError('usage: dev-env-add <repo-dir> [--update]')
	const repo = fs.realpathSync(repoArg)
	let top
	try {
		top = fs.realpathSync(git(repo, 'rev-parse', '--show-toplevel'))
	} catch {
		throw new AddError(`${repo} is not a git checkout`)
	}
	if (top !== repo) throw new AddError(`${repo} is not the top of its checkout (${top}); pass that directory`)
	if (!fs.existsSync(path.join(repo, 'package.json'))) throw new AddError(`${repo} has no package.json; dev-env supports Node projects`)
	const lines = copyEngine(repo, update)
	if (update) return { lines, notes: [], hookOk: true }
	const { result, notes } = writeConfig(repo)
	lines.push(result, ignoreState(repo), openChamberSetup(repo))
	const hook = prePushHook(repo)
	lines.push(hook.result)
	return { lines, notes, hookOk: hook.ok }
}

export function main(argv, out = console.log) {
	const update = argv.includes('--update')
	const rest = argv.filter((a) => a !== '--update')
	if (rest.length !== 1 || rest[0].startsWith('-')) {
		out('usage: dev-env-add <repo-dir> [--update]')
		return 2
	}
	try {
		const { lines, notes, hookOk } = add(rest[0], { update })
		for (const l of lines) out(`dev-env-add: ${l}`)
		for (const n of notes) out(`dev-env-add: note: ${n}`)
		if (!update) out('dev-env-add: next: review dev-env.json (routes, checks), then commit dev-env, dev-env.mjs, dev-env.json, .gitignore and .openchamber/project.json')
		return hookOk ? 0 : 2
	} catch (error) {
		if (!(error instanceof AddError)) throw error
		out(`dev-env-add: FAIL, ${error.message}`)
		return 1
	}
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) process.exit(main(process.argv.slice(2)))
