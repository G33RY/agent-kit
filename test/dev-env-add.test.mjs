import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { detectConfig, HOOK, HOOK_MARKER, SETUP_COMMAND } from '../bin/dev-env-add.mjs'

const CLI = path.resolve(import.meta.dirname, '../bin/dev-env-add.mjs')
const ENGINE = path.resolve(import.meta.dirname, '../templates/dev-env/dev-env.mjs')
const add = (...args) => {
	const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
	return { code: r.status, out: r.stdout + r.stderr }
}
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8')

// A repository shaped like an Epic Stack app: npm lockfile, Prisma on SQLite with
// typed SQL and a seed, .env.example with SQLite paths, vitest in watch mode by default.
function epicLikeRepo() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-add-'))
	git(dir, 'init', '-q', '-b', 'main')
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
		name: 'app',
		scripts: { build: 'react-router build', dev: 'node index.ts', start: 'cross-env NODE_ENV=production node index.ts', lint: 'eslint .', typecheck: 'tsc', test: 'vitest', 'test:e2e:run': 'playwright test' },
		prisma: { seed: 'tsx prisma/seed.ts' },
	}))
	fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}')
	fs.writeFileSync(path.join(dir, '.env.example'), 'DATABASE_PATH="./prisma/data.db"\nDATABASE_URL="file:./data.db?connection_limit=1"\nCACHE_DATABASE_PATH="./other/cache.db"\nSESSION_SECRET="s3cret"\n')
	fs.mkdirSync(path.join(dir, 'prisma/migrations'), { recursive: true })
	fs.mkdirSync(path.join(dir, 'prisma/sql'))
	fs.writeFileSync(path.join(dir, 'prisma/schema.prisma'), 'generator client {\n  previewFeatures = ["typedSql"]\n}\ndatasource db {\n  provider = "sqlite"\n  url = env("DATABASE_URL")\n}\n')
	fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules')
	git(dir, 'add', '.')
	git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init')
	return dir
}

test('detects npm, scripts, vitest run mode, Prisma SQLite with typed SQL and seed, and worktree-local SQLite paths', () => {
	const dir = epicLikeRepo()
	const { config, notes } = detectConfig(dir)
	assert.deepEqual(notes, [])
	assert.equal(config.packageManager, 'npm')
	assert.deepEqual(config.install, { generate: [{ name: 'prisma generate', run: 'npx prisma generate' }], generateInputs: ['prisma/schema.prisma'] })
	assert.deepEqual(config.env, {
		file: '.env',
		seedFrom: '.env.example',
		vars: {
			PORT: '{{PORT}}',
			APP_URL: 'http://localhost:{{PORT}}',
			DATABASE_PATH: '{{DIR}}/.dev-env/data.db',
			DATABASE_URL: 'file:{{DIR}}/.dev-env/data.db?connection_limit=1',
			CACHE_DATABASE_PATH: '{{DIR}}/.dev-env/cache.db',
		},
	})
	assert.deepEqual(config.database, {
		kind: 'sqlite',
		file: '.dev-env/data.db',
		inputs: ['prisma/schema.prisma', 'prisma/migrations', 'prisma/sql'],
		migrate: ['npx prisma migrate deploy', 'npx prisma generate --sql'],
		seed: ['npx prisma db seed'],
	})
	assert.deepEqual(config.dev, { run: 'npm run dev' })
	assert.deepEqual(config.build, { run: 'npm run build' })
	assert.deepEqual(config.prod, { run: 'npm start', env: { PORT: '{{PORT_1}}' } })
	assert.deepEqual(config.checks, [
		{ name: 'lint', run: 'npm run lint' },
		{ name: 'typecheck', run: 'npm run typecheck' },
		{ name: 'unit', run: 'npm test -- --run' },
	])
	fs.mkdirSync(path.join(dir, 'server'))
	fs.writeFileSync(path.join(dir, 'server/index.ts'), "vite.createServer({ server: { middlewareMode: true } })\n")
	assert.match(detectConfig(dir).notes.join('\n'), /HMR websocket takes port 24678 in every worktree/)
})

test('a pnpm project gets pnpm commands; missing scripts and lockfile become notes', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-add-'))
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite', test: 'vitest run' } }))
	assert.match(detectConfig(dir).notes.join('\n'), /no package-lock\.json or pnpm-lock\.yaml/)
	fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
	const { config, notes } = detectConfig(dir)
	assert.equal(config.packageManager, 'pnpm')
	assert.deepEqual(config.dev, { run: 'pnpm run dev' })
	assert.deepEqual(config.checks, [{ name: 'test', run: 'pnpm test' }])
	assert.match(notes.join('\n'), /no "build" script/)
	assert.match(notes.join('\n'), /no "start" script/)
})

test('adds engine, shim, config, .gitignore entry, OpenChamber setup and the shared pre-push hook; a second run changes nothing', () => {
	const dir = epicLikeRepo()
	const r = add(dir)
	assert.equal(r.code, 0, r.out)
	assert.equal(read(dir, 'dev-env.mjs'), read(ENGINE))
	assert.ok(fs.statSync(path.join(dir, 'dev-env')).mode & 0o100, 'shim is executable')
	assert.equal(JSON.parse(read(dir, 'dev-env.json')).packageManager, 'npm')
	assert.equal(read(dir, '.gitignore'), 'node_modules\n.dev-env/\n.env\n')
	assert.deepEqual(JSON.parse(read(dir, '.openchamber/project.json')), { version: 1, setupWorktree: [SETUP_COMMAND] })
	const hook = path.join(dir, '.git/hooks/pre-push')
	assert.equal(read(hook), HOOK)
	assert.ok(fs.statSync(hook).mode & 0o100)

	const snapshot = () => Object.fromEntries(['dev-env.mjs', 'dev-env', 'dev-env.json', '.gitignore', '.openchamber/project.json', '.git/hooks/pre-push'].map((f) => [f, read(dir, f)]))
	const before = snapshot()
	const again = add(dir)
	assert.equal(again.code, 0, again.out)
	assert.deepEqual(snapshot(), before)
	assert.match(again.out, /dev-env\.mjs current/)
	assert.match(again.out, /kept dev-env\.json/)
	assert.match(again.out, /\.gitignore current/)
	assert.match(again.out, /\.openchamber\/project\.json current/)
	assert.match(again.out, /pre-push hook current/)
})

test('merges into an existing .openchamber/project.json and refuses an invalid one', () => {
	const dir = epicLikeRepo()
	fs.mkdirSync(path.join(dir, '.openchamber'))
	const existing = { version: 1, setupWorktree: ['bun install'], projectActions: [{ id: 'dev', name: 'Dev', command: 'npm run dev' }] }
	fs.writeFileSync(path.join(dir, '.openchamber/project.json'), JSON.stringify(existing))
	assert.equal(add(dir).code, 0)
	assert.deepEqual(JSON.parse(read(dir, '.openchamber/project.json')), { ...existing, setupWorktree: ['bun install', SETUP_COMMAND] })

	const bad = epicLikeRepo()
	fs.mkdirSync(path.join(bad, '.openchamber'))
	fs.writeFileSync(path.join(bad, '.openchamber/project.json'), '{"version": 1, "setupWorktree": "npm i"}')
	const r = add(bad)
	assert.equal(r.code, 1)
	assert.match(r.out, /setupWorktree is not a list/)
	assert.equal(read(bad, '.openchamber/project.json'), '{"version": 1, "setupWorktree": "npm i"}')
})

test('the hook goes to the common hooks directory, so a worktree run installs it for every worktree', () => {
	const main = epicLikeRepo()
	const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-wt-')), 'wt')
	git(main, 'worktree', 'add', '-q', '-b', 'feature', wt)
	const r = add(wt)
	assert.equal(r.code, 0, r.out)
	assert.equal(read(main, '.git/hooks/pre-push'), HOOK)
	assert.equal(fs.existsSync(path.join(main, 'dev-env.json')), false, 'files go to the worktree that was passed')
})

test('an existing foreign pre-push hook or core.hooksPath is left alone, with exit 2 and what to add', () => {
	const dir = epicLikeRepo()
	fs.writeFileSync(path.join(dir, '.git/hooks/pre-push'), '#!/bin/sh\nnpm test\n', { mode: 0o755 })
	const r = add(dir)
	assert.equal(r.code, 2, r.out)
	assert.match(r.out, /NOT installed the pre-push hook: .* already exists and is not dev-env's/)
	assert.equal(read(dir, '.git/hooks/pre-push'), '#!/bin/sh\nnpm test\n')
	assert.ok(fs.existsSync(path.join(dir, 'dev-env.json')), 'everything else is still added')

	const husky = epicLikeRepo()
	git(husky, 'config', 'core.hooksPath', '.husky')
	const h = add(husky)
	assert.equal(h.code, 2)
	assert.match(h.out, /core\.hooksPath is "\.husky"/)
	assert.equal(fs.existsSync(path.join(husky, '.husky/pre-push')), false)
})

test('--update refreshes only the engine; without it a changed engine is kept and reported', () => {
	const dir = epicLikeRepo()
	assert.equal(add(dir).code, 0)
	const old = read(dir, 'dev-env.mjs').replace(/export const VERSION = '[^']+'/, "export const VERSION = '0.9.0'")
	fs.writeFileSync(path.join(dir, 'dev-env.mjs'), old)
	fs.writeFileSync(path.join(dir, 'dev-env.json'), '{"checks": []}\n')
	fs.rmSync(path.join(dir, '.git/hooks/pre-push'))

	const kept = add(dir)
	assert.match(kept.out, /kept dev-env\.mjs, which differs from the kit's \(engine 0\.9\.0; kit \d+\.\d+\.\d+\): run with --update/)
	assert.equal(read(dir, 'dev-env.mjs'), old)
	fs.rmSync(path.join(dir, '.git/hooks/pre-push'))

	const updated = add(dir, '--update')
	assert.equal(updated.code, 0, updated.out)
	assert.match(updated.out, /updated dev-env\.mjs \(engine 0\.9\.0 -> /)
	assert.equal(read(dir, 'dev-env.mjs'), read(ENGINE))
	assert.equal(read(dir, 'dev-env.json'), '{"checks": []}\n', 'config untouched')
	assert.equal(fs.existsSync(path.join(dir, '.git/hooks/pre-push')), false, 'hook untouched')
})

test('the pre-push hook blocks a push when ./dev-env build fails and lets it through when it passes', () => {
	const dir = epicLikeRepo()
	const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-bare-'))
	git(bare, 'init', '-q', '--bare')
	git(dir, 'remote', 'add', 'origin', bare)
	fs.writeFileSync(path.join(dir, '.git/hooks/pre-push'), HOOK, { mode: 0o755 })
	// A stand-in for the engine: the hook only needs ./dev-env and its exit code.
	fs.writeFileSync(path.join(dir, 'dev-env'), '#!/bin/sh\necho "build: FAIL, production build"\nexit 1\n', { mode: 0o755 })
	const push = () => spawnSync('git', ['-C', dir, 'push', '-q', 'origin', 'main'], { encoding: 'utf8' })
	const blocked = push()
	assert.notEqual(blocked.status, 0)
	assert.match(blocked.stdout + blocked.stderr, /build: FAIL, production build/)
	assert.match(blocked.stderr, /push is blocked/)
	assert.throws(() => git(bare, 'rev-parse', 'main'))
	fs.writeFileSync(path.join(dir, 'dev-env'), '#!/bin/sh\necho "build: PASS"\n', { mode: 0o755 })
	assert.equal(push().status, 0)
	assert.equal(git(bare, 'rev-parse', 'main'), git(dir, 'rev-parse', 'HEAD'))
	assert.ok(HOOK.includes(HOOK_MARKER))
})
