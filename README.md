# WebDev Workflow Harness

A Pi **package** bundling two extensions that orchestrate your development
workflow: the **harness** (project detection, quality tools, danger guards,
themed footer) and the **skill auto-loader** (loads relevant skill files based
on what you're working on).

## Quick start

It's a local Pi package. Add its path to `packages` in `~/.pi/agent/settings.json`:

```json
{ "packages": ["/home/you/.pi/packages/webdev-harness"] }
```

Pi reads `package.json` → `pi.extensions` and loads both extensions
automatically. No build step — Pi runs the TypeScript directly.

## Structure

```
webdev-harness/              — Pi package + git repo (single, self-contained)
├── package.json             — pi manifest: extensions = ["./harness", "./skill-autoloader.ts"]
├── harness/
│   ├── index.ts             — Entry: events, footer, commands, danger guards
│   ├── tools.ts             — LLM-callable tools (7 tools)
│   └── project.ts           — Project detection: stack, git, package manager, monorepo
├── skill-autoloader.ts      — Second extension: context-aware skill loading
├── skill-autoloader.md      — Auto-loader docs
└── README.md
```

## Footer

```
otofeeds · SvelteKit 5 Tailwind shadcn bits-ui · ⎇ main ✦ · 🛡 · ✓3 · ON ✓5    ↑21k ↓120 sonnet-4 2%/1M
└─────────────── project ───────────────────┘ └── status ──┘ └───── model/tokens ─────┘
```

| Segment | Meaning |
|---------|---------|
| `otofeeds` | Project name (accent) |
| `SvelteKit 5 Tailwind shadcn bits-ui` | Stack — auto-detected from package.json + filesystem |
| `⎇ main ✦` | Git branch + dirty marker (warning) |
| `🛡` | Quality gate enabled |
| `✓3` / `✗2/3` | Last quality check result (success/error) |
| `ON ✓5` | Skill autoloader: 5 loaded |
| `↑21k ↓120` | Total input/output tokens |
| `sonnet-4` | Short model name |
| `2%/1M` | Context window usage (color-coded: dim ≤60%, muted 61-80%, warning >80%) |

## Project Detection

Auto-detects from `package.json` + filesystem:

**Frameworks:**
- SvelteKit / Svelte (with version)
- Next.js
- React
- Vue
- TanStack

**Tooling:**
- Vite+ (vp binary or vite-plus dep)
- Tailwind CSS (tailwindcss dep or tailwind.config.*)
- shadcn-svelte (components.json)
- bits-ui

**Deployment:**
- Juno (@junobuild/core, juno.config.*)
- Cloudflare (adapter-cloudflare, wrangler.toml, @cloudflare/workers-types)
- Vercel (adapter-vercel, vercel.json)
- Netlify (adapter-netlify, netlify.toml)

**Language fallback:**
When no framework is detected, scans the repository for the primary programming language: TypeScript, JavaScript, Rust, Go, Python, C, C++, Zig, Lua, HTML, CSS, JSON, YAML, Markdown.

**Monorepo support:**
If no root `package.json` exists, scans subdirectories (depth 2) for package.json files and merges all dependencies. Works with monorepos like `backend/` (Go) + `frontend/` (SvelteKit).

## Commands

| Command | Action |
|---------|--------|
| `/workflow` | Full project overview: stack, git log, available tools, quality gate status |
| `/workflow on` / `off` | Enable/disable automatic quality gate suggestions |
| `/check` | Run typecheck + lint + format |
| `/check test` | Run typecheck + lint + format + tests |
| `/scaffold <Name>` | Create `src/lib/components/Name.svelte` with Svelte 5 + Tailwind boilerplate |
| `/scaffold <Name> <path>` | Create component at custom path |
| `/commit` | Smart commit: auto-stage → generate conventional message → confirm → commit |
| `/commit --no-stage` | Commit only what's already staged |
| `/review` | Code review: checks + git diff + PR-style categorized summary |
| `/review --no-check` | Skip checks, just diff + summary |
| `/done` | Post-task quality gate: git status + next steps + deployment hints |
| `?status` | Quick project badge in notification |
| `?todo` | Load TODO.md into the conversation |

## LLM Tools

| Tool | What it does |
|------|-------------|
| `get_project_context` | Load AGENTS.md + CONTEXT.md + TODO.md + stack summary |
| `run_quality_pipeline` | Run typecheck, lint, format, tests. Returns pass/fail per check |
| `scaffold_svelte_component` | Create Svelte 5 component with TypeScript + Tailwind. Supports page, layout, and component types with props |
| `check_tailwind_classes` | Validate Tailwind classes. Reads **both** v3 (`tailwind.config.*`) and v4 (CSS `@theme` / `@plugin`) config; flags only design tokens that aren't actually defined |
| `run_dev_server` | Start/check/restart the dev server. Backgrounds the server (detached spawn), logs to `.pi/webdev-harness/dev-server.log`, probes ports over TCP |
| `explain_type_errors` | Parse TypeScript compiler errors into plain English. Maps 30+ TS error codes to actionable explanations |
| `organize_imports` | Report possibly-unused imports (heuristic). `fix: true` delegates to the project's `eslint --fix` — never deletes import lines itself |

## Smart Commit (`/commit`)

Flow: detect changes → `git add -A` → analyze diff → generate conventional commit → confirm → commit.

**Message generation** determines type + scope from file paths:

| Change pattern | Type | Example |
|---------------|------|---------|
| New files in `routes/` | `feat` | `feat(checkout): update 2 components, 1 module` |
| Only test files | `test` | `test(components): update 3 tests` |
| Config files only | `chore` | `chore: update vite.config.ts` |
| `.svelte` + `.ts` | `feat` | `feat(about): update 4 components` |
| `.ts` only, no new files | `refactor` | `refactor(lib): update 2 modules` |
| CSS only | `style` | `style: update app.css` |

Scope is auto-detected from the common path prefix (e.g., `src/routes/checkout/` → `checkout`).

## Code Review (`/review`)

Generates a categorized PR-style review:

- **Summary:** additions/deletions count, risk level
- **File categories:** Routes, Components, Logic, Styles, Config, Tests, Documentation
- **Warnings:** flags config/auth changes, test modifications
- **Risk level:** Low (≤200 additions, ≤100 deletions) or Medium

## TypeScript Error Humanizer

Maps 30+ common TS error codes to plain English. Example:

| Code | Raw | → Human |
|------|-----|---------|
| TS2322 | "not assignable to type" | "Type mismatch — you're assigning a value of one type to a variable that expects a different type." |
| TS2339 | "does not exist on type" | "Property doesn't exist — you're accessing a property that isn't defined on this type." |
| TS18046 | "possibly undefined" | "Possibly undefined — add a guard (`if`) or use `!` if you're sure." |
| TS2741 | "missing properties" | "Missing properties — the returned object is incomplete. Add the missing fields." |

Unknown codes get a generic explanation based on the error message pattern, plus a link to `typescript.tv/errors/`.

## Quality Pipeline

`run_quality_pipeline`, `/check`, and `/review` share **one** async runner
(`runChecks` in `tools.ts`) so the logic lives in a single place. Checks run via
a promisified `exec` — a 120s check no longer blocks the event loop or freezes
the TUI.

Order:

1. **typecheck** — project-specific command (SvelteKit: `svelte-check`, TS: `tsc --noEmit`)
2. **lint** — `pnpm run lint` (or npm/yarn/bun)
3. **format** — `pnpm run format --check`, falling back to `prettier --check`.
   Unformatted code now **fails** the check (the previous `|| echo` fallback that
   silently reported success was removed).
4. **test** (opt-in) — `pnpm run test`

When the **tool** runs, results are pushed to the footer over the internal event
bus (`webdev-harness:check-result`), so the `✓3` / `✗1/3` badge updates whether a
check came from a slash command or an LLM tool call.

## Danger Guards

Blocks these operations with a confirmation dialog:

| Operation | Reason |
|-----------|--------|
| `rm -rf` | Destructive deletion |
| `git push --force` / `-f` | Overwrites remote history |
| `git reset --hard` | Discards uncommitted changes |
| `git clean -fd` | Deletes untracked files |
| `sudo <anything>` | Requires explicit permission |
| `chmod 777` | Security risk |
| Writes to `.env*`, `juno.config.*` | Protected files (secrets/config) |
| `sudo npm/pnpm install` | Permission issues |

> **Note:** these guards are convenience speed-bumps, not a security boundary.
> Detection is regex-based and intentionally simple — variants like `rm -fr`,
> `rm -r -f`, chained commands, or env-prefixed invocations can slip through.
> Treat them as "are you sure?" prompts, not sandboxing.

## Post-task Gate

After the agent edits `.ts`/`.svelte`/`.css` files:
- Shows changed files in a widget
- Sends a steer message suggesting `run_quality_pipeline`
- Can be disabled with `/workflow off`

## Context Injection

On each project-related prompt the harness conditionally appends context to the
system prompt:

- **AGENTS.md** — *not* injected. Pi already auto-loads `AGENTS.md` at startup
  (global `~/.pi/agent/` + parent dirs + cwd). Re-injecting it would duplicate the
  whole file in context every turn.
- **CONTEXT.md** — injected for architecture/structure prompts (or long prompts).
- **TODO.md** — injected for planning/roadmap prompts.

`get_project_context` still loads all of these on demand.

## Performance

- `getProjectInfo` is memoized by project root with a 3s TTL, so the many
  per-turn / per-tool / per-command calls collapse to one fs+git scan. State-
  changing events (session start, branch switch, commit) bypass the cache with
  `{ force: true }` to stay fresh.
- The quality pipeline runs async (see above), so checks never block the TUI.

## Skill Auto-Loader

The package's second extension (`skill-autoloader.ts`). Detects what you're
working on — prompt keywords, file types, `package.json` deps — and injects
instructions telling the model to read the relevant `SKILL.md` before editing.
Each skill is injected at most once per session (token-aware). See
[`skill-autoloader.md`](./skill-autoloader.md) for the trigger table and the
`/skills` / `/skill-autoloader` commands.

The two extensions cooperate: the harness loads project **context** files, the
auto-loader loads **skill** files, and the harness footer renders the
auto-loader's compact `ON ✓5` status. They share a TTL-cached `package.json`
read so the per-turn fs work stays at one scan each.

## Development

```bash
pnpm install        # @earendil-works/pi-coding-agent, pi-tui, typebox, typescript
pnpm typecheck      # tsc --noEmit (strict)
```

`tsconfig.json` is `strict` with `noUnusedLocals`/`noUnusedParameters`. The
extension is loaded directly as TypeScript by Pi — there is no build step.