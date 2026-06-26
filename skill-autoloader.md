# Skill Auto-Loader v2

Auto-detects what you're working on and tells the LLM to load relevant skills before editing code.

## Quick start

Drop `skill-autoloader.ts` in `~/.pi/agent/extensions/` — it loads automatically.

## How it works

```
You type a prompt      ──►  before_agent_start   ──►  system prompt gets:
"add a svelte form"         detects: svelte,            [Skill Auto-Loader] Load these skills:
                            svelte-bestpractices        ~/.../svelte-code-writer/SKILL.md
                                                        ~/.../svelte-core-bestpractices/SKILL.md

Agent reads/writes       ──►  tool_call event      ──►  steer message (debounced):
a .svelte or .test.ts        detects: vitest             [Auto-Loader] Load: ~/.../vitest/SKILL.md

Agent edits .svelte      ──►  tool_result           ──►  turn_end:
file                        tracks changes              [Svelte Auto-Fixer] Run autofixer on the file
```

## Commands

| Command | Action |
|---------|--------|
| `/skill-autoloader on` | Enable auto-loading |
| `/skill-autoloader off` | Disable auto-loading |
| `/skill-autoloader skip <name>` | Never auto-load a specific skill |
| `/skill-autoloader unskip <name>` | Restore a suppressed skill |
| `/skills` | Show loaded ✓, available ○, and suppressed ✕ skills |

## What triggers each skill

| Skill | Triggers |
|-------|----------|
| **svelte-code-writer** | `.svelte` files, `svelte` in prompt, `$state`/`$derived`/`$effect` runes, `svelte.config.*`, `@sveltejs/kit` dep |
| **svelte-core-bestpractices** | `.svelte` files, Svelte runes, event handlers, reactivity keywords |
| **vite** | `vite.config.*`, `vite`/`vite+`/`rollup`/`ssr` in prompt, `vite`/`vite-plus` dep |
| **vitest** | `.test.ts`/`.spec.ts` files, `vitest.config.*`, test/mock/coverage keywords |
| **pnpm** | `pnpm-lock.yaml`, workspace/catalog/patch/override keywords |
| **security-review** | `auth.ts`/`login.ts`/`middleware.ts` files, security/vulnerability/XSS keywords, `better-auth` dep |
| **seo-audit** | `sitemap.xml`/`robots.txt`/`seo.ts` files, SEO/ranking/meta tags keywords |
| **copywriting** | Headline/CTA/landing page/value proposition keywords |
| **git-commit** | Commit/stage/unstage/conventional commit keywords |
| **improve-codebase-architecture** | Architecture/refactor/coupling/design pattern keywords |
| **chrome-devtools** | Debug/browser/console/performance/hydration keywords |

## Priority system

Skills are ordered by priority (higher = suggested first):
- **10** — Svelte (your primary framework)
- **8** — Vite, Tailwind awareness
- **7** — Git
- **6** — Vitest
- **5** — pnpm, Chrome DevTools
- **3-4** — Security, SEO, Copywriting
- **2** — Architecture

## Key behaviors

- **Debounced**: steer messages fire once per file+skill combo per session
- **Word-boundary matching**: single keywords use `\b` boundaries to avoid false matches
- **Autofixer gates**: only triggers on substantial Svelte edits (skips empty/single-char changes)
- **Robust await detection**: strips strings, template literals, regex literals, and comments before checking for top-level `await`
- **Persistent state**: toggle and per-skill suppressions survive session reloads
- **Compact status**: footer shows `ON ✓2 ○3` (2 loaded, 3 available) instead of listing every skill name
