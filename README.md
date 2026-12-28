# agent-kit

A development process for OpenChamber + OpenCode (Claude through the `claude-agent` provider), carried by files and code that load every time instead of skills a model may or may not pick.

## What loads, and from where

Under the `claude-agent` provider, Claude Code's own `CLAUDE.md`, hooks, settings and skills do not load. Only OpenCode's paths reach the model. OpenCode builds the system prompt in this order:

1. Agent or provider prompt
2. Code Mode, MCP and skill guidance
3. **The one global file**: the first of `~/.config/opencode/AGENTS.md`, then `~/.claude/CLAUDE.md` (fallback), that exists. This was verified in the v2.6.6 binary: `ConfigInstructionPlugin.globalSource` takes the first match.
4. Project `AGENTS.md` files (nearest first)
5. Configured `instructions` in list order: **`~/.config/opencode/rules/owner-rules.md`** last
6. Date/environment, then OpenChamber's session context

OpenChamber's **Settings → Behavior** edits `$OPENCODE_CONFIG_DIR` or `~/.config/opencode/AGENTS.md` (`/api/behavior/agents-md` in `lib/opencode/routes.js`). The kit installs the Principles there, so the page and the loaded file are the same file. Creating it switches off the `~/.claude/CLAUDE.md` fallback for OpenCode sessions.

`~/.claude/AGENTS.md` (behind the `CLAUDE.md` symlink) is **left untouched**. Plain Claude Code (`claude -p`) still reads it, so the kit cannot leak into those runs. Its four rules are copied word for word into the Principles.

## Layout

| Path | Installed to | Role |
|---|---|---|
| `global/AGENTS.md` | `~/.config/opencode/AGENTS.md` | Principles: always on, owner-approved changes only |
| `global/commands/learn.md` | `~/.config/opencode/commands/learn.md` | `/learn <rule>`: runs `rules-keeper` as a background child, so a Plan session stays in Plan |
| `global/agents/rules-keeper.md` | `~/.config/opencode/agents/rules-keeper.md` | Subagent (`standard` tier): every tool denied except the rules tool |
| `global/agents/*.md` | `~/.config/opencode/agents/` | The chat agents and the role agents, below; rendered with the owner's tiers and role rules |
| `global/plugins/agent-kit/index.js` | `~/.config/opencode/plugins/agent-kit/index.js` | The plugin: what must always happen, done by code. See [The plugin](#the-plugin) |
| — | `~/.config/opencode/agent-kit/plugin.json` | The plugin's settings (thresholds, the push reviewer's model) |
| `lib/render.mjs` | — | Fills tiers, role rules and checklists into agent prompts and `feature.js` |
| `global/tiers.default.json` | `~/.config/opencode/agent-kit/tiers.json` (first install only) | The owner's model tiers |
| `bin/lessons*`, `bin/promote-learnings*`, `bin/prices.mjs`, `gate/fixed-cases.json` | `~/.config/opencode/agent-kit/` | Candidate lessons, the gate and its fixed test set |
| `bin/screen*` | `~/.config/opencode/agent-kit/bin/` | The usability reviewer's browser |
| — | `~/.config/opencode/rules/system-rules.md`, `~/.config/opencode/learning/` | Gate-promoted rules; candidates and decisions |
| `bin/rules.mjs`, `bin/rules` | `~/.config/opencode/agent-kit/bin/` | Owner rules tool, the only writer of the owner rules |
| — | `~/.config/opencode/rules/owner-rules.{json,md}` | Owner rules: the store (history) and the live file (active rules) |
| `install.mjs`, `install.sh` | — | Installer |
| `tools/measure.mjs` | — | Always-on token cost |

## Install

```bash
./install.sh            # plan: shows what would change, changes nothing
./install.sh apply      # install; idempotent
./install.sh verify     # check what a new chat gets: rules load, agents show, the web block works
./install.sh refresh    # re-render agent prompts after a tier or role-rule change (the rules tool runs it)
./install.sh uninstall  # restore the machine; owner rules data is kept
```

It needs Node 26 or newer, on the PATH or through `mise`.

The installer records every file it writes, with a hash, in `~/.config/opencode/agent-kit/manifest.json`:

- It never overwrites a file it did not write, or one edited since install (for example through Settings → Behavior), unless you pass `--force`. With `--force` it keeps a backup, and `uninstall` restores it.
- In `opencode.json` it adds these entries, and `uninstall` removes exactly those:
  - `instructions` for the system rules and then the owner rules. These two always go after any entries of the owner's own, so the owner rules load last.
  - A shell `allow` for the rules tool, so `/learn` also runs in `plan` sessions.
  - Edit `deny` rules for the Principles, the kit's home (the gate and its fixed test set), the system rules and the learning log. See [Self-learning](#self-learning-the-promote-learnings-gate).
  - `webfetch` and `websearch` denied for every agent; only the `web` helper allows them.
  - `default_agent: plan`, only when the owner has not chosen a default agent.
- In OpenChamber, when it runs (its address comes from `AGENT_KIT_OPENCHAMBER_URL`, or from the environment OpenChamber gives its sessions), it turns off auto-approval for workflows that agents start, through `PUT /api/config/settings`. It records the previous value, and `uninstall` puts it back.

Global instruction files, agent files and plugins are re-read live by every running session. Installing changes every session's prompt at its next request.

### On another machine

Say **"install agent-kit"** in a chat on that machine. The agent there:

1. clones this repository (outside any project) and runs `./install.sh` to show the plan, then `./install.sh apply`;
2. runs `./install.sh verify`, which reads from OpenCode itself what a new chat gets, with no model call: the rules load last, `plan`, `build` and `research` show in the agent picker, `web` and `explore` are there, only `web` can reach the web, and the plugin refuses an outside address in a shell command while allowing `localhost`. It exits non-zero if any check fails;
3. brings the owner's rules and kept lessons over with `/learn import <file>`, from an export made on the old machine with `/learn export`.

The installer is idempotent and reversible: running it twice changes nothing more, and `./install.sh uninstall` restores the machine.

## Chats: Plan, Build, Research

| Agent | Shown in the picker | Model tier | What it is for |
|---|---|---|---|
| `plan` | yes, the default for new chats | strong | The planner's prompt. Plans with the owner until the plan is settled; never builds. The owner says exactly `build` (or types `/build`) and the plugin starts the feature workflow from that plan |
| `build` | yes | strong | The builder's prompt, for small fixes in chat. The plugin checks it before every push and when it finishes |
| `research` | yes | strong | For checking something. Read-only; asks the `web` and `explore` helpers |
| `web` | no (helper) | cheap | The only agent with web search and fetch |
| `explore` | no (built-in, re-tiered) | cheap | Searches the code and answers with `file:line`; no web |

Every other agent is a subagent.

## The plugin

`global/plugins/agent-kit/index.js` does what must always happen in code, not in a prompt. It uses only Node built-ins, and a failure of its own never stops a prompt.

- **Package check.** An install command that names packages (npm, pnpm, yarn, bun, pip, uv) is checked against the registry and OSV first. A package that does not exist, is deprecated or yanked, or has known vulnerabilities is blocked, with the reason. If a registry cannot be reached, the install is blocked and the agent is told to retry or ask.
- **Web guard.** A shell command that reaches an outside web address is refused, with a pointer to the `web` helper. Local addresses, `git` and `gh` are allowed.
- **Explore nudge.** After 12 searches in a row (grep, glob, read or a read-only shell command), the next one is stopped once and pointed at the `explore` helper. 12 is longer than 97% of past searches.
- **Build trigger.** Exactly `build`, or `/build`, in a Plan chat starts the `feature` workflow at Build, with the owner's first message as the goal and the latest plan, reporting into that chat. The same plan is never started twice. Without a settled plan (open questions left) it says why instead.
- **Push gate.** Before `git push` or `gh pr create` in a project with `./dev-env`, it runs `./dev-env check` and `./dev-env build`, then a reviewer on a cheaper tier (`reviewerModel` in `plugin.json`) reads the change. Failures and blocking findings stop the push with the reason. `--no-verify` is refused. A tree that already passed is not checked again.
- **Done gate.** When a Build chat that has `./dev-env` goes idle with failing checks, it gets one extra turn with the failure. At most one per owner message.
- **Escalation gate.** In a Build chat, a fix that reaches 12 changed files, or adds its first dependency, migration or route, stops once and asks the owner: switch to Plan, or say "keep going". Half of the fix commits in past repositories touched 5 files or fewer, and three quarters 11 or fewer.

Its log is `~/.config/opencode/agent-kit/plugin.log`.

## Owner rules and `/learn`

- **Owner learnings apply at once.** `/learn <rule>`, or a rule stated in passing, makes the agent:
  1. word it as one imperative sentence, in the owner's words where possible;
  2. pick a scope: `global`, or `project`, meaning this repo's origin remote, so all its worktrees share it;
  3. check the related rules (`rules similar`);
  4. run `rules add` once.
- **The tool does every write.** It handles IDs, the date, the source (`learn`/`chat`, plus the session ID and the owner's exact quote), a lock for concurrent writers, and atomic writes.
- **Duplicates:** at word-Jaccard ≥ 0.8 the add is refused with exit code 3 until the agent chooses:
  - `--merge-into <id>`: the same rule, so it records one more source;
  - `--supersedes <ids>`: the owner changed it, so the newer word wins;
  - `--distinct`.
- **History is kept.** Superseded and retired rules stay in the store and leave the live file. Nothing is deleted.
- **Budget:** 4,000 characters of active rule lines (about 1,000 tokens).
  - Over budget, the rule is still saved, because owner rules apply at once. The tool then tells the agent to propose merges or retirements as one recommended choice, and the agent changes nothing until the owner answers.
  - `rules check` exits 4 when over budget, and 1 when the live file was edited by hand.
- **Lines are stable.** They are rendered in ID order, so a new rule only appends to the end of the prompt prefix.
- **Roles.** A rule is for every agent (`all`, the default) or for one role: `planner`, `builder`, `reviewer`, `usability-reviewer` or `research`, read from the owner's words. Role rules go into that role's agent prompts (Plan gets the planner's, Build the builder's), within 1,500 characters per role, and the rules tool re-renders the prompts at once. For `reviewer` and `usability-reviewer` they also become checklist lines in `feature.js`, which every review must answer by id, with evidence. Code asks once more for a skipped line, then counts it as blocking.
- **Export, import, backups.** `/learn export` writes the owner rules and the kept lessons to one JSON file, refused inside a git repository, because learnings never go into a repository. `/learn import <file>` merges one: the later change of each rule wins, and a newer local change is never overwritten. Every change keeps a dated backup of the store (the last 30).

The system's own lessons are only candidates until the gate below keeps them. Changes to the Principles need the owner's OK on the exact diff, through `principles-editor`.

## Role agents and the feature workflow

| Agent | Mode | Permissions | Role |
|---|---|---|---|
| `planner` | subagent | edit denied | Need first, pushback by tier, questions only for real decisions, acceptance checks quoting the owner's words |
| `builder` | subagent | full | Runs `./dev-env install && ./dev-env env` first, tests first, done only when `./dev-env check` and `./dev-env build` exit 0 |
| `reviewer` | subagent | edit denied | Security, privacy side channels, PR risk; evidence required |
| `lesson-scribe` | subagent | everything denied except the lessons tool | Turns a run's failures into **candidate** lessons |
| `rules-keeper` | subagent | everything denied except the rules tool | `/learn` |
| `usability-reviewer` | subagent | edit denied | Uses the running app as a first-time user through the screen tool, at 1440 and 375 wide |
| `case-writer` | subagent | everything denied | Writes the gate's replay of a failure, without seeing the lesson |
| `principles-editor` | subagent | everything denied except reading, questions, and editing the Principles | The only agent that may change the Principles, after the owner's OK on the exact diff |

`templates/openchamber/workflows/feature.js` is the process spine. It runs Plan, then Decide (an `ask()` card when the planner challenges or has questions; the owner's answers are binding), then Build, then Verify. Verify is a separate agent that runs `./dev-env check` and `./dev-env build`, and a failure goes back to the builder, up to `maxBuildRounds`. When check and build pass, Verify starts the app with `./dev-env start && ./dev-env ready` and leaves it running. Review then runs three reviewers in parallel on the running app: security and privacy, risk, and usability. Blocking findings go back to the builder, up to `maxReviewRounds`, and the app is stopped after review. Then Learn, which writes candidates only. Every step names its agent and model. With a `plan` argument (a plan settled in a Plan chat, passed by the build trigger) the run starts at Build.

Verified on OpenChamber 2.11.1 with the `kit-probe` run (`wf_M889trN7P7VYmPA0`):
- Every workflow agent runs in the **parent session's directory**, so start `/feature` from a session in the worktree to build in.
- Custom agents are accepted (`mode: all` and `mode: subagent`).
- With no agent named, a step gets **`build`**, not the UI's default `plan`.

**Models are named by tier, never by id.** `~/.config/opencode/agent-kit/tiers.json` maps `strong`, `standard`, `light` and `cheap` to the owner's models. A tier the owner's file lacks is added from the defaults; the owner's own entries are never changed. The installer creates it from `global/tiers.default.json` and never overwrites it. Kit files name only tiers:
- Agent frontmatter uses `{{TIER:standard}}`.
- `feature.js` gets the tier table filled in when `bin/workflow-add.mjs <repo>` adds it to a project.
- `install.sh apply` re-renders every registered project's `feature.js` after a tier change, unless that file was edited.

The planner always runs on `strong`. Each other step has a tier argument.

`bin/screen` is the usability reviewer's only way into the app. It is a headless browser (pinned `playwright-core`) that acts only by visible text and field labels. It shoots every state with its HTTP status, visible text, console errors and sideways scrolling. A step a person could not do stops the journey and becomes a finding.

Each agent's token usage is recorded per step in the run file. `node tools/workflow-cost.mjs <runId>` prints the tokens and list-price cost per agent and per step. The recorded cost is 0 under `claude-agent`, because the subscription pays for it.

## Self-learning: the promote-learnings gate

There are three kinds of learning, each with its own writer and file:

| Kind | Who writes | Gate | File |
|---|---|---|---|
| Owner rules | `rules-keeper`, via the rules tool | None: they apply at once | `rules/owner-rules.md` (loads last) |
| System rules | The gate script only | A replay of the triggering failure, then the fixed test set | `rules/system-rules.md` |
| Principles | `principles-editor` only | The owner's OK on the exact diff | `AGENTS.md` |

The Learn phase writes **candidates** only (`learning/candidates.jsonl`). `promote-learnings run` judges each pending candidate:

1. `case-writer` turns the recorded failure into a probe: the situation, questions with options, and the right answer. It never sees the lesson.
2. The probe goes to the role that failed, twice without the candidate. It must fail at least once ("reproduced"); otherwise the candidate is rejected as not reproduced.
3. Then the probe runs twice with the candidate added as a project instruction, and it must pass both times.
4. Then every case of the fixed test set (`gate/fixed-cases.json`) must pass with the candidate.

Only then is the candidate promoted. Every decision, with its reason, its answers and its list-price cost, is appended to `learning/decisions.jsonl`. `system-rules.md` is rendered from the promoted entries for every role; a lesson kept for one role goes into that role's agent prompts instead.

The fixed set has 15 probes taken from known agent failures and a mirrored planner pushback suite. Several are mirrored: the owner's idea is right, the work really is done, or a finding is only taste. So a lesson that makes agents over-strict fails too. Probes run on each role's tier: planner and builder on `strong`, reviewer on `standard`.

**Kept out of the improver's reach:**
- The lesson writer can run only the lessons tool.
- No agent may edit the Principles (except `principles-editor`), the kit's home, the system rules or the learning log. These are global edit-deny rules; an agent's own rules come last, so only `principles-editor`'s allow overrides them.
- Shell could get around edit rules, so the gate also checks its own code, the fixed set and `case-writer` against the installer's hashes, before and after every run. It refuses to run, and records nothing, if they differ.

Commands:
- `promote-learnings list` shows the candidates and their decisions.
- `promote-learnings fixed` runs the fixed set on the current setup, as a calibration.
- `promote-learnings run [--id <id>] [--trials <n>]` judges candidates. Each one costs about 15 to 20 model calls.

## dev-env: the per-project dev environment contract

Agents and workflows run every project through `./dev-env`. They never trust OpenChamber's worktree setup, which marks a worktree ready even when its setup command failed and gives that command no timeout. The commands are `install`, `env`, `start`, `ready`, `check`, `stop` and `build`. Each prints a short result, shows only failures in detail, and exits non-zero on failure. See [`templates/dev-env/README.md`](templates/dev-env/README.md).

| Path | Role |
|---|---|
| `templates/dev-env/dev-env.mjs` | The engine: one dependency-free Node file, versioned by its `VERSION` constant |
| `templates/dev-env/dev-env` | Bash shim that the project calls |
| `templates/dev-env/dev-env.example.json` | Example config |
| `bin/dev-env-add`, `bin/dev-env-add.mjs` | Adds the contract to a repository; run it from the kit checkout (the installer does not install it) |

`bin/dev-env-add <repo-dir>` does the following:

- copies the engine and the shim into the repository;
- writes a `dev-env.json` with detected defaults: the package manager from the lockfile, commands from the `package.json` scripts, and Prisma SQLite with paths local to the worktree;
- adds `.dev-env/` to `.gitignore`;
- adds `./dev-env install && ./dev-env env` to `setupWorktree` in `.openchamber/project.json`;
- installs a `pre-push` hook in the repository's common hooks directory, so every worktree shares it. The hook runs `./dev-env build`.

The command is idempotent. It never overwrites a `pre-push` hook that is not its own, or a `core.hooksPath` setup; in those cases it exits 2 and says what to add. `--update` refreshes only the engine and the shim.

## Tests

```bash
mise exec node@26 -- node --test test/
```
