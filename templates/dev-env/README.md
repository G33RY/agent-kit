# dev-env

A per-project dev environment contract. Agents, workflows and the pre-push hook call `./dev-env`. They never rely on OpenChamber's worktree setup alone, because OpenChamber marks a worktree ready even when its setup command failed, and it gives that command no timeout.

| File | Role |
|---|---|
| `dev-env` | Bash shim: `exec node dev-env.mjs "$@"` with the Node on PATH |
| `dev-env.mjs` | The engine: one dependency-free Node file. Its `VERSION` constant is the engine version |
| `dev-env.json` | The project's config (below) |
| `.dev-env/` | This worktree's state (gitignored): env, sentinels, logs, PID files, SQLite database |

Add it to a repository with the kit's `bin/dev-env-add <repo-dir>`. Refresh the engine with `bin/dev-env-add <repo-dir> --update`.

## Commands

Each command prints one short result line and shows details only for failures. It exits non-zero on failure: `1` when something failed, `2` for a bad `dev-env.json` or bad usage. Every external step runs in its own process group under a timeout, and the whole group is killed when the timeout runs out.

| Command | What it does |
|---|---|
| `install` | Installs dependencies from the lockfile. npm uses `npm ci --prefer-offline --no-audit --no-fund` and npm's shared cache. pnpm uses `pnpm install --frozen-lockfile --prefer-offline --config.enable-global-virtual-store=true`, which links packages from pnpm's global virtual store. It never switches the package manager and never changes the lockfile; a lockfile changed by the install is a failure. A stale or mismatched lockfile fails, and so does any non-zero exit. After that it runs `install.generate` (for example `prisma generate`). The sentinel `.dev-env/install.json` records hashes of the lockfile, `package.json`, the Node major version and the generate inputs. When nothing changed, the run is a no-op. |
| `env` | Gives the worktree a port block, then writes its env and sets up its database (details below). Running it again is a no-op. |
| `start` | Starts `dev.run` detached, in its own process group, with the worktree env. Output goes to `.dev-env/server.log`, and the PID, PGID and process start time go to `.dev-env/server.pid`. It refuses to start a second server while one is running. |
| `ready` | Polls `ready.routes` until each answers 2xx/3xx, with `expect` text if one is set. It fails at once on a 5xx, when the server process exits, or when an error line appears in the log. It prints only the cause lines. The total wait is `ready.timeoutSec`. |
| `check` | Runs every entry in `checks`, each under its own timeout, and then prints failures and a one-line summary with exit codes. A check that could not start fails. With no checks configured, `check` fails, because a check that did not run is not a pass. |
| `stop` | Stops the recorded process group: SIGTERM, then SIGKILL after `stop.timeoutSec`. It does nothing to a PID that a different process has reused since. |
| `build` | The gate. Runs `install` and `env` (no-ops when current), then `build.run`. It starts `prod.run` on the block's second port, runs `ready` against it, then runs the same checks as `check`, and stops the production server whatever happened. Anything red fails. |

## Ports and databases

- **The port registry.** It lives in `~/.local/state/dev-env/ports.json` (or `$XDG_STATE_HOME/dev-env`, or `$DEV_ENV_STATE_DIR`), behind a `flock(1)` lock, keyed by the worktree's absolute path.
- **A worktree's port block.** Slot *n* owns ports `26000 + 10n` to `26000 + 10n + 9`. That is 676 slots, all below Linux's ephemeral range, which starts at 32768. A new slot is taken only when a bind probe finds all ten of its ports free.
- **Reclaiming slots.** The slots of removed worktrees are taken back. A worktree keeps its slot unless a foreign process holds one of the slot's ports.
- **Placeholders.** Use these in `env.vars`, `prod.env`, `dev.env`, `*.url`, `database.file` and the database commands:
  - `{{PORT}}` (also `{{PORT_0}}`)
  - `{{PORT_1}}` to `{{PORT_9}}`
  - `{{DIR}}`, the worktree's absolute path
  - `{{SLOT}}`
- **Where `env.vars` are written.** They go into two places:
  - `.dev-env/env`, as `KEY='value'` lines that you can source;
  - a managed block at the end of `env.file` (default `.env`), between `# >>> dev-env managed block` markers.
- **The rest of `env.file`.** Everything outside the managed block is kept. When the file is missing, it is first copied from `env.seedFrom` (for example `.env.example`). dotenv takes the last definition of a key, so the block wins over earlier lines. The commands that dev-env runs also get these vars in their environment directly.
- **One database per worktree.**
  - **SQLite.** Point `database.file` and the URLs at `.dev-env/`.
  - **When each step runs.** `database.create` and `database.seed` run only for a new database. `database.migrate` runs for a new database, when `database.inputs` change, and after a dependency reinstall, because that wipes generated clients.
  - **Unfinished setup.** If a SQLite file under `.dev-env/` has no sentinel, its setup never finished, so it is recreated.
- **Postgres** (config only; not yet proven on a project). Give each worktree its own database, made from a template:

  ```json
  "env": { "vars": { "DATABASE_URL": "postgresql://app:app@localhost:5432/wt_{{SLOT}}" } },
  "database": {
    "kind": "postgres",
    "create": ["psql \"postgresql://app:app@localhost:5432/postgres\" -c 'DROP DATABASE IF EXISTS wt_{{SLOT}}' -c 'CREATE DATABASE wt_{{SLOT}} TEMPLATE app_template'"],
    "migrate": ["npx prisma migrate deploy"]
  }
  ```

## Fixed ports inside the app

The port block helps only if every port the app opens comes from it. A tool with a fixed default port collides across worktrees. With the default error patterns, `ready` catches the collision at once. Known case: Vite in middleware mode (Express or React Router custom servers, such as the Epic Stack) opens its HMR websocket on 24678. Pass `server: { middlewareMode: true, hmr: process.env.HMR_PORT ? { port: Number(process.env.HMR_PORT) } : undefined }` and add `"HMR_PORT": "{{PORT_2}}"` to `env.vars`. `dev-env-add` prints a note when it sees `middlewareMode`.

## dev-env.json

Commands run with `/bin/sh -c` in the project root, and their output goes to `.dev-env/logs/`. A command entry is either a string or `{ "name", "run", "timeoutSec" }`. Unknown keys are refused, so a typo cannot silently disable a check. Keys that start with `$` or `//` are comments.

| Key | Default | Meaning |
|---|---|---|
| `packageManager` | from the lockfile | `npm` or `pnpm` |
| `install.timeoutSec` | 900 | |
| `install.generate` | `[]` | Steps after the install, e.g. `npx prisma generate` |
| `install.generateInputs` | `[]` | Files or directories whose change reruns `generate` |
| `env.file` | `.env` | Gets the managed block |
| `env.seedFrom` | none | Copied to `env.file` when that file is missing |
| `env.vars` | `{}` | Templates for the worktree env |
| `database` | none | `kind` (`sqlite`/`postgres`), `file` (SQLite), `inputs`, `create`, `migrate`, `seed`, `timeoutSec` (600) |
| `dev` | none | `run`, `url` (`http://localhost:{{PORT}}`), `env` |
| `build` | none | `run`, `timeoutSec` (900) |
| `prod` | none | `run`, `url` (`http://localhost:{{PORT_1}}`), `env` (set `PORT` to `{{PORT_1}}`) |
| `ready.routes` | `["/"]` | Paths or `{ "path", "expect" }` |
| `ready.timeoutSec` | 120 | Total wait |
| `ready.requestTimeoutSec` | 15 | Per request |
| `ready.errorPatterns` | `[]` | Extra regular expressions for fatal log lines |
| `ready.useDefaultErrorPatterns` | `true` | The defaults: `EADDRINUSE`, `Cannot find module`, `Cannot find package`, `Server-only module referenced by client`, lines that start with `Error:`/`TypeError:` and so on, `UnhandledPromiseRejection`, and `Port N is not available/in use` (an app that silently moves off its assigned port) |
| `checks` | `[]` | `{ "name", "run", "timeoutSec" (900) }` |
| `stop.timeoutSec` | 15 | SIGTERM grace before SIGKILL |

See `dev-env.example.json`.

## Requirements

- Linux with `flock(1)` (util-linux) and `/bin/sh`.
- Node 20 or newer on PATH. The shim uses whatever `node` is on PATH, so pin the project's Node with its usual version file. The install sentinel records the Node major version, and a different one triggers a reinstall.
