# WebDev Workflow Harness

A Pi extension that orchestrates your development workflow. Auto-detects project type, provides quality tools, guards dangerous operations, and shows a themed status footer.

## Quick start

Drop the `webdev-harness/` directory in `~/.pi/agent/extensions/` — it loads automatically.

## Structure

```
webdev-harness/
├── index.ts      — Entry point: events, footer, commands, danger guards
├── project.ts    — Project detection: stack, git, package manager, monorepo
├── tools.ts      — LLM-callable tools (7 tools)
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
| `check_tailwind_classes` | Validate Tailwind classes against project config. Scans files or accepts class lists |
| `run_dev_server` | Start/check/restart the dev server. Auto-detects ports |
| `explain_type_errors` | Parse TypeScript compiler errors into plain English. Maps 30+ TS error codes to actionable explanations |
| `organize_imports` | Scan for unused imports, missing imports, duplicate imports. Optional auto-fix |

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

`run_quality_pipeline` / `/check` runs these in order:

1. **typecheck** — project-specific command (SvelteKit: `svelte-check`, TS: `tsc --noEmit`)
2. **lint** — `pnpm run lint` (or npm/yarn)
3. **format** — `pnpm run format --check` or `prettier --check`
4. **test** (opt-in) — `pnpm run test`

Results update the footer and are cached for display.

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

## Post-task Gate

After the agent edits `.ts`/`.svelte`/`.css` files:
- Shows changed files in a widget
- Sends a steer message suggesting `run_quality_pipeline`
- Can be disabled with `/workflow off`

## Integration

Designed to complement **skill-autoloader** — the harness loads project context files, while skill-autoloader loads skill files. The footer integrates skill-autoloader's compact status.