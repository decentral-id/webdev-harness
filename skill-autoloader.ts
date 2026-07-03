/**
 * Skill Auto-Loader Extension — v2
 *
 * Detects what the user is working on (project type, file types, task keywords)
 * and automatically injects instructions telling the model to load relevant
 * skills before editing or analyzing code.
 *
 * v2 improvements:
 *   - Broader file-based triggers (.test.ts, vite.config.ts, auth.ts, etc.)
 *   - Tailwind, TypeScript, shadcn-svelte awareness
 *   - /skills command to inspect loaded + available skills
 *   - Per-skill suppression (/skill-autoloader skip <name>)
 *   - Debounced steer messages (once per file per session)
 *   - Smarter autofixer (only for substantial .svelte edits)
 *   - MCP tool awareness (chrome-devtools)
 *   - Tighter keyword matching with word boundaries
 *   - Token-efficient injection format
 *   - Fixed path references
 *   - Robust top-level await detection
 *   - Live status bar updates
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { EVT_SKILLS_CHANGED } from "./harness/events";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface SkillTrigger {
  skill: string;
  description: string;
  /** File extensions or basenames that trigger this skill */
  filePatterns?: string[];
  /** Prompt keywords/phrases (matched as whole words where possible) */
  promptKeywords?: string[];
  /** Project files that, if present, always activate this skill */
  projectFiles?: string[];
  /** package.json dependency keys */
  dependencies?: string[];
  /** Priority: higher = suggested first (default 0) */
  priority?: number;
}

interface ResolvedSkill {
  skill: string;
  description: string;
  dir: string;
  priority: number;
}

interface AutoloaderState {
  enabled: boolean;
  suppressed: string[];
}

// ═══════════════════════════════════════════════════════════════════════════
// Skill Trigger Database
// ═══════════════════════════════════════════════════════════════════════════

/** Non-Node source extensions → display language. detectPrimaryLanguage in
 *  project.ts already surfaces these in the footer; here they steer to AGENTS.md
 *  since there's no bundled skill to load for them. */
const NON_NODE_LANGS: Record<string, string> = {
  rs: "Rust",
  go: "Go",
  py: "Python", pyi: "Python",
  zig: "Zig",
  lua: "Lua",
  c: "C", h: "C",
  cpp: "C++", hpp: "C++", cc: "C++", cxx: "C++",
};

const SKILL_TRIGGERS: SkillTrigger[] = [
  // ── Svelte (highest priority — your primary framework) ──────────────
  {
    skill: "svelte-code-writer",
    description: "Svelte 5 documentation lookup and code analysis",
    priority: 10,
    filePatterns: [".svelte", "svelte.config.js", "svelte.config.ts", "+page.svelte", "+layout.svelte", "+error.svelte", "+server.ts", "+page.ts", "+layout.ts"],
    promptKeywords: ["svelte", "sveltekit", "svelte component", "svelte module", ".svelte", "$state", "$derived", "$effect", "$props", "$bindable", "rune"],
    projectFiles: ["svelte.config.js", "svelte.config.ts"],
    dependencies: ["svelte", "@sveltejs/kit"],
  },
  {
    skill: "svelte-core-bestpractices",
    description: "Svelte 5 best practices: reactivity, event handling, styling",
    priority: 10,
    filePatterns: [".svelte", "+page.svelte", "+layout.svelte"],
    promptKeywords: ["svelte", ".svelte", "sveltekit", "$state", "$derived", "$effect", "$props", "event handler", "reactive", "snippet", "bind:"],
    projectFiles: ["svelte.config.js", "svelte.config.ts"],
    dependencies: ["svelte"],
  },

  // ── Vite / Vite+ ────────────────────────────────────────────────────
  {
    skill: "vite",
    description: "Vite build tool configuration, plugins, SSR, and Vite 8 Rolldown",
    priority: 8,
    filePatterns: ["vite.config.ts", "vite.config.js", "vite.config.mts"],
    promptKeywords: ["vite", "bundle", "build tool", "plugin", "rollup", "ssr", "rolldown", "vp build", "vp dev", "vite+"],
    projectFiles: ["vite.config.ts", "vite.config.js", "vite.config.mts"],
    dependencies: ["vite", "vite-plus"],
  },

  // ── Vitest ──────────────────────────────────────────────────────────
  {
    skill: "vitest",
    description: "Vitest testing framework: mocking, coverage, fixtures",
    priority: 6,
    filePatterns: [".test.ts", ".test.js", ".spec.ts", ".spec.js", "vitest.config.ts", "vitest.config.js", "vitest.workspace.ts", "vitest.setup.ts"],
    promptKeywords: ["test", "vitest", "spec", "unit test", "mock", "coverage", "fixture", "integration test", "e2e", "snapshot"],
    projectFiles: ["vitest.config.ts", "vitest.config.js", "vitest.workspace.ts"],
    dependencies: ["vitest"],
  },

  // ── pnpm ────────────────────────────────────────────────────────────
  {
    skill: "pnpm",
    description: "pnpm package manager: workspaces, catalogs, patches, overrides",
    priority: 5,
    filePatterns: ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", "pnpmfile.js"],
    promptKeywords: ["pnpm", "workspace", "catalog", "pnpm patch", "pnpm override", "pnpm add", "pnpm install"],
    projectFiles: ["pnpm-lock.yaml", "pnpm-workspace.yaml"],
  },

  // ── Security ────────────────────────────────────────────────────────
  {
    skill: "security-review",
    description: "AI-powered security scanner: injection, auth, secrets, crypto",
    priority: 4,
    filePatterns: ["auth.ts", "auth.js", "login.ts", "session.ts", "middleware.ts", "guard.ts", "crypto.ts", "password.ts", "token.ts"],
    promptKeywords: [
      "security", "vulnerability", "sql injection", "xss", "command injection",
      "api key", "hardcoded secret", "insecure", "audit security", "access control",
      "auth bypass", "cryptography", "csrf", "exploit", "penetration", "secure",
      "sanitize", "escape", "rate limit", "permission",
    ],
    dependencies: ["jsonwebtoken", "bcrypt", "passport", "next-auth", "better-auth", "lucia-auth"],
  },

  // ── SEO ─────────────────────────────────────────────────────────────
  {
    skill: "seo-audit",
    description: "Technical SEO audit: meta tags, Core Web Vitals, indexing",
    priority: 3,
    filePatterns: ["sitemap.xml", "robots.txt", "sitemap.ts", "seo.ts", "meta.ts"],
    promptKeywords: [
      "seo", "ranking", "meta tags", "search engine", "google", "page speed",
      "core web vitals", "crawl", "indexing", "organic", "traffic", "sitemap",
      "structured data", "schema", "json-ld", "alt text", "title tag",
      "meta description", "canonical", "hreflang", "open graph",
    ],
  },

  // ── Copywriting ─────────────────────────────────────────────────────
  {
    skill: "copywriting",
    description: "Marketing copy, headlines, CTAs, value propositions",
    priority: 3,
    promptKeywords: [
      "copy", "headline", "marketing", "cta", "landing page", "value proposition",
      "tagline", "pricing page", "about page", "hero section", "above the fold",
      "call to action", "subheadline", "microcopy",
    ],
  },

  // ── Git ─────────────────────────────────────────────────────────────
  {
    skill: "git-commit",
    description: "Conventional commits with intelligent staging and message generation",
    priority: 7,
    promptKeywords: ["commit", "/commit", "stage", "unstage", "conventional commit", "git log", "git diff", "git add"],
  },

  // ── Architecture ────────────────────────────────────────────────────
  {
    skill: "improve-codebase-architecture",
    description: "Deep module design, refactoring, coupling analysis",
    priority: 2,
    promptKeywords: [
      "architecture", "refactor", "deep module", "coupling", "design pattern",
      "software design", "code structure", "abstraction", "technical debt",
      "code smell", "solid", "separation of concerns", "modular",
    ],
  },

  // ── Chrome DevTools ─────────────────────────────────────────────────
  {
    skill: "chrome-devtools",
    description: "Browser debugging: console, network, performance, DOM inspection",
    priority: 5,
    filePatterns: [".html", ".htm"],
    promptKeywords: [
      "debug", "browser", "chrome", "devtools", "console", "network request",
      "performance", "dom", "inspect element", "javascript error", "layout",
      "breakpoint", "console.log", "page doesn't work", "not rendering",
      "blank page", "white screen", "flicker", "hydration",
    ],
  },

  // ── NEW: Tailwind CSS awareness ─────────────────────────────────────
  {
    skill: "svelte-code-writer", // reuse existing skill for TW context
    description: "Tailwind CSS utility classes and configuration",
    priority: 8,
    filePatterns: ["tailwind.config.ts", "tailwind.config.js", "postcss.config.js", "postcss.config.mjs"],
    promptKeywords: [
      "tailwind", "tailwindcss", "tw-", "utility class", "css class",
      "responsive", "dark mode", "dark:", "hover:", "focus:",
      "@apply", "@layer", "theme extend",
    ],
    projectFiles: ["tailwind.config.ts", "tailwind.config.js"],
    dependencies: ["tailwindcss"],
  },
];

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

function findProjectRoot(cwd: string): string {
  let dir = cwd;
  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) return cwd;
    dir = parent;
  }
}

// package.json is read several times per turn (before_agent_start +
// updateStatusBar + showSkillsStatus all call detectRelevantSkills). Memoize
// the parse with a short TTL so repeated calls within a turn collapse to one
// read. ponytail: TTL, not mtime-watched — a 3s stale window is fine for a
// file that changes maybe once a session.
const pkgCache = new Map<string, { pkg: Record<string, any> | null; ts: number }>();
const PKG_TTL_MS = 3000;

function getPackageJson(cwd: string): Record<string, any> | null {
  const root = findProjectRoot(cwd);
  const path = join(root, "package.json");
  const now = Date.now();
  const hit = pkgCache.get(path);
  if (hit && now - hit.ts < PKG_TTL_MS) return hit.pkg;

  let pkg: Record<string, any> | null = null;
  if (existsSync(path)) {
    try { pkg = JSON.parse(readFileSync(path, "utf-8")); } catch { pkg = null; }
  }
  pkgCache.set(path, { pkg, ts: now });
  return pkg;
}

function getSvelteVersion(cwd: string): number {
  const pkg = getPackageJson(cwd);
  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const raw = allDeps["svelte"] ?? "^5.0.0";
  const match = raw.match(/(\d+)/);
  return match ? parseInt(match[1], 10) : 5;
}

function resolveSkillDir(skill: string): string | null {
  const home = process.env.HOME ?? "~";
  const dirs = [
    join(home, ".pi/agent/skills", skill),
    join(home, ".agents/skills", skill),
  ];
  for (const d of dirs) {
    if (existsSync(join(d, "SKILL.md"))) return d;
  }
  return null;
}

function skillPath(dir: string): string {
  const home = process.env.HOME ?? "~/";
  return dir.startsWith(home) ? dir.replace(home, "~/") : dir;
}

/**
 * Check if a .svelte file uses top-level await (for async autofixer flag).
 *
 * Extract <script> block(s), strip string/comment noise, then scan a single
 * await|brace token stream — `await` seen at brace-depth 0 is top-level.
 *
 * ponytail: brace-depth heuristic, not a real parser. Misses await inside a
 * paren-only arrow body `() => await x` (rare in a script tag); upgrade to an
 * AST walk only if the autofixer's async flag proves wrong in practice.
 */
function hasTopLevelAwait(filePath: string): boolean {
  try {
    const content = readFileSync(filePath, "utf-8");
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;

    while ((match = scriptRegex.exec(content)) !== null) {
      const sanitized = match[1]
        .replace(/`[^`]*`/g, "")                   // template literals
        .replace(/'[^'\\]*(?:\\.[^'\\]*)*'/g, "")  // single-quoted strings
        .replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, "")  // double-quoted strings
        .replace(/\/\/[^\n]*/g, "")                // single-line comments
        .replace(/\/\*[\s\S]*?\*\//g, "");         // multi-line comments

      let depth = 0;
      const tok = /\bawait\b|[{}]/g;
      let m: RegExpExecArray | null;
      while ((m = tok.exec(sanitized)) !== null) {
        if (m[0] === "{") depth++;
        else if (m[0] === "}") depth = Math.max(0, depth - 1);
        else if (depth === 0) return true; // await at top level
      }
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * Match a keyword as a whole-word boundary when possible.
 * For multi-word phrases, uses substring matching (more reliable for phrases).
 */
function matchKeyword(text: string, keyword: string): boolean {
  const lower = text.toLowerCase();
  const kw = keyword.toLowerCase();

  // Multi-word phrases: use substring
  if (kw.includes(" ")) {
    return lower.includes(kw);
  }

  // Single word: use word boundary
  const regex = new RegExp(`\\b${escapeRegex(kw)}\\b`, "i");
  return regex.test(text);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ═══════════════════════════════════════════════════════════════════════════
// Detection Logic
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Detect relevant skills from prompt + project context.
 * If `prompt` is empty, only project-level triggers fire (session_start use).
 */
function detectRelevantSkills(
  prompt: string,
  cwd: string,
  suppressed: Set<string>,
): SkillTrigger[] {
  const matched = new Map<string, SkillTrigger>();
  const pkg = getPackageJson(cwd);
  const root = findProjectRoot(cwd);
  const allDeps: Record<string, string> = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };

  for (const trigger of SKILL_TRIGGERS) {
    if (suppressed.has(trigger.skill)) continue;

    // 1. Prompt keyword matching (most specific, highest signal)
    if (trigger.promptKeywords && prompt.length > 0) {
      const hasKeyword = trigger.promptKeywords.some((kw) => matchKeyword(prompt, kw));
      if (hasKeyword) {
        matched.set(trigger.skill, trigger);
        continue;
      }
    }

    // 2. Project file presence (always active for the project)
    if (trigger.projectFiles) {
      const hasFile = trigger.projectFiles.some((f) => existsSync(join(root, f)));
      if (hasFile) {
        matched.set(trigger.skill, trigger);
        continue;
      }
    }

    // 3. Dependency in package.json
    if (trigger.dependencies && allDeps) {
      const hasDep = trigger.dependencies.some((d) => d in allDeps);
      if (hasDep) {
        matched.set(trigger.skill, trigger);
        continue;
      }
    }
  }

  // Sort by priority descending
  return [...matched.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

/**
 * Detect skills based on a file being accessed (read/write/edit).
 */
function detectSkillsForFile(
  filePath: string,
  suppressed: Set<string>,
): SkillTrigger[] {
  const matched = new Map<string, SkillTrigger>();
  const base = basename(filePath);

  for (const trigger of SKILL_TRIGGERS) {
    if (suppressed.has(trigger.skill)) continue;
    if (!trigger.filePatterns) continue;

    const hasPattern = trigger.filePatterns.some((pat) => {
      if (pat.startsWith(".")) {
        // Extension match
        return filePath.endsWith(pat);
      }
      // Full filename match
      return base === pat;
    });

    if (hasPattern) {
      matched.set(trigger.skill, trigger);
    }
  }

  return [...matched.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

// ═══════════════════════════════════════════════════════════════════════════
// Extension Entry Point
// ═══════════════════════════════════════════════════════════════════════════

export default function (pi: ExtensionAPI) {
  // ── Persistent state ─────────────────────────────────────────────────
  const loadedSkills = new Set<string>();           // skills already injected this session
  const steerDebounce = new Set<string>();          // files we've already sent steer for
  const touchedSvelteFiles = new Set<string>();     // .svelte files changed this turn
  let enabled = true;                                // master toggle
  const suppressed = new Set<string>();              // per-skill suppression

  // ── Restore state on session start ───────────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    // Reset per-session state
    loadedSkills.clear();
    steerDebounce.clear();
    touchedSvelteFiles.clear();

    // Restore persistent state from session entries
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "skill-autoloader-state") {
        const state = entry.data as AutoloaderState | undefined;
        if (state) {
          enabled = state.enabled ?? true;
          suppressed.clear();
          for (const s of state.suppressed ?? []) suppressed.add(s);
        }
      }
    }

    updateStatusBar(ctx);
  });

  // ── Persistence helper ──────────────────────────────────────────────

  function persistState() {
    pi.appendEntry("skill-autoloader-state", {
      enabled,
      suppressed: [...suppressed],
    } satisfies AutoloaderState);
  }

  // ── Status bar helper ───────────────────────────────────────────────

  function updateStatusBar(ctx: { ui: { setStatus: (k: string, v: string) => void } }) {
    if (!enabled) {
      ctx.ui.setStatus("auto-skills", "OFF");
      pi.events.emit(EVT_SKILLS_CHANGED, "OFF");
      return;
    }

    // Compact: show count + loaded indicator
    const allActive = detectRelevantSkills("", (ctx as any).cwd ?? process.cwd(), suppressed);
    const loaded = allActive.filter((s) => loadedSkills.has(s.skill));
    const total = allActive.length;

    let statusStr: string;
    if (total === 0) {
      statusStr = "ON";
    } else if (loaded.length === 0) {
      statusStr = `ON ○${total}`;
    } else {
      // Show loaded count + remaining: "ON ✓3 ○2"
      const remaining = total - loaded.length;
      const parts: string[] = [];
      if (loaded.length > 0) parts.push(`✓${loaded.length}`);
      if (remaining > 0) parts.push(`○${remaining}`);
      statusStr = `ON ${parts.join(" ")}`;
    }
    ctx.ui.setStatus("auto-skills", statusStr);
    pi.events.emit(EVT_SKILLS_CHANGED, statusStr);

    return allActive;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Resource Discovery — contribute skill paths dynamically
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("resources_discover", async (_event, ctx) => {
    const skillPaths: string[] = [];

    // Detect project stack and contribute additional skill directories
    const pkg = getPackageJson(ctx.cwd);
    const allDeps: Record<string, string> = {
      ...(pkg?.dependencies ?? {}),
      ...(pkg?.devDependencies ?? {}),
    };

    // If the project has Tailwind, ensure the svelte-code-writer skill
    // (which includes Tailwind awareness) is discoverable even if the
    // symlink isn't set up in the global skills dir.
    if ("tailwindcss" in allDeps || "@tailwindcss/vite" in allDeps) {
      const home = process.env.HOME ?? "~";
      const tailwindSkillDir = join(home, ".agents/skills/svelte-code-writer");
      if (existsSync(join(tailwindSkillDir, "SKILL.md"))) {
        skillPaths.push(tailwindSkillDir);
      }
    }

    // If the project uses better-auth, contribute the security-review skill
    if ("better-auth" in allDeps || "lucia-auth" in allDeps) {
      const home = process.env.HOME ?? "~";
      const securitySkillDir = join(home, ".agents/skills/security-review");
      if (existsSync(join(securitySkillDir, "SKILL.md"))) {
        skillPaths.push(securitySkillDir);
      }
    }

    if (skillPaths.length > 0) {
      return { skillPaths };
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Command: /skill-autoloader — Master control
  // ═══════════════════════════════════════════════════════════════════════

  pi.registerCommand("skill-autoloader", {
    description:
      "Control skill auto-loader. Subcommands: on|off|skip <skill>|unskip <skill>|status|skills",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/);
      const sub = parts[0]?.toLowerCase() ?? "";
      const arg = parts.slice(1).join(" ");

      switch (sub) {
        case "on": {
          enabled = true;
          persistState();
          updateStatusBar(ctx);
          ctx.ui.notify("Skill Auto-Loader: ON", "info");
          return;
        }

        case "off": {
          enabled = false;
          persistState();
          ctx.ui.setStatus("auto-skills", "OFF");
          ctx.ui.notify("Skill Auto-Loader: OFF", "info");
          return;
        }

        case "skip": {
          if (!arg) {
            ctx.ui.notify("Usage: /skill-autoloader skip <skill-name>", "warning");
            return;
          }
          // Find matching skill
          const trigger = SKILL_TRIGGERS.find(
            (t) => t.skill.toLowerCase() === arg.toLowerCase(),
          );
          if (!trigger) {
            const available = SKILL_TRIGGERS.map((t) => t.skill).join(", ");
            ctx.ui.notify(`Unknown skill: "${arg}"\nAvailable: ${available}`, "error");
            return;
          }
          suppressed.add(trigger.skill);
          persistState();
          updateStatusBar(ctx);
          ctx.ui.notify(`Suppressed: ${trigger.skill} (will not auto-load)`, "info");
          return;
        }

        case "unskip": {
          if (!arg) {
            ctx.ui.notify("Usage: /skill-autoloader unskip <skill-name>", "warning");
            return;
          }
          const trigger = SKILL_TRIGGERS.find(
            (t) => t.skill.toLowerCase() === arg.toLowerCase(),
          );
          if (!trigger) {
            ctx.ui.notify(`Unknown skill: "${arg}"`, "error");
            return;
          }
          suppressed.delete(trigger.skill);
          persistState();
          updateStatusBar(ctx);
          ctx.ui.notify(`Unsuppressed: ${trigger.skill}`, "info");
          return;
        }

        case "status":
        case "skills": {
          await showSkillsStatus(ctx);
          return;
        }

        default: {
          // Toggle if no subcommand
          enabled = !enabled;
          persistState();
          updateStatusBar(ctx);
          ctx.ui.notify(`Skill Auto-Loader: ${enabled ? "ON" : "OFF"}`, "info");
          return;
        }
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Command: /skills — Show skill status
  // ═══════════════════════════════════════════════════════════════════════

  pi.registerCommand("skills", {
    description: "Show loaded, available, and suppressed skills",
    handler: async (_args, ctx) => {
      await showSkillsStatus(ctx);
    },
  });

  async function showSkillsStatus(ctx: any) {
    const allActive = detectRelevantSkills("", ctx.cwd ?? process.cwd(), suppressed);

    const loadedList = allActive
      .filter((s) => loadedSkills.has(s.skill))
      .map((s) => `  ✓ **${s.skill}** — ${s.description}`)
      .join("\n");

    const availableList = allActive
      .filter((s) => !loadedSkills.has(s.skill))
      .map((s) => `  ○ **${s.skill}** — ${s.description}`)
      .join("\n");

    const suppressedList = [...suppressed]
      .map((s) => `  ✕ **${s}**`)
      .join("\n");

    const msg = [
      "### Skill Auto-Loader Status",
      `State: **${enabled ? "ON" : "OFF"}**`,
      "",
      loadedList ? `**Loaded (✓):**\n${loadedList}` : "**Loaded:** (none)",
      "",
      availableList ? `**Available (○):**\n${availableList}` : "**Available:** (none)",
      "",
      suppressedList ? `**Suppressed (✕):**\n${suppressedList}\n\nUse \`/skill-autoloader unskip <name>\` to restore.` : "",
      "",
      "Commands:",
      "  /skill-autoloader on|off — Toggle auto-loader",
      "  /skill-autoloader skip <name> — Never auto-load a skill",
      "  /skill-autoloader unskip <name> — Restore a suppressed skill",
      "  /skills — Show this status",
    ].filter(Boolean).join("\n");

    ctx.ui.notify(msg, "info");
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Phase 1: before_agent_start — Inject skill loading instructions
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("before_agent_start", async (event, ctx) => {
    if (!enabled) return;
    const prompt = event.prompt ?? "";

    // Detect skills relevant to this prompt + project
    const relevant = detectRelevantSkills(prompt, ctx.cwd, suppressed);
    if (relevant.length === 0) return;

    // Filter to skills not yet loaded this session
    const newSkills = relevant.filter((s) => !loadedSkills.has(s.skill));
    if (newSkills.length === 0) return;

    // Mark as loaded
    newSkills.forEach((s) => loadedSkills.add(s.skill));

    // Resolve actual paths
    const resolved: ResolvedSkill[] = [];
    for (const s of newSkills) {
      const dir = resolveSkillDir(s.skill);
      if (dir) {
        resolved.push({
          skill: s.skill,
          description: s.description,
          dir,
          priority: s.priority ?? 0,
        });
      }
    }
    if (resolved.length === 0) return;

    // Update status bar
    updateStatusBar(ctx);

    // Compact injection format (token-efficient)
    const pathList = resolved
      .map((s) => `  ${skillPath(s.dir)}/SKILL.md  ← ${s.skill}: ${s.description}`)
      .join("\n");

    const injection = [
      "[Skill Auto-Loader] Load these skills with the `read` tool:",
      pathList,
      "",
    ].join("\n");

    return {
      systemPrompt: event.systemPrompt + "\n\n" + injection,
    };
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Phase 2: tool_call — React to files being accessed
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("tool_call", async (event, ctx) => {
    if (!enabled) return;

    // Only care about file-accessing tools
    const fileTools = ["read", "write", "edit"];
    if (!fileTools.includes(event.toolName)) return;

    const targetFile: string | undefined = (event.input as any)?.path;
    if (!targetFile) return;

    // Non-Node languages have no bundled skill here. Steer to the project's
    // AGENTS.md once per language per session so the footer's "Rust"/"Go" badge
    // isn't a dead end. ponytail: only when AGENTS.md exists — no point pointing
    // at a missing file.
    const ext = targetFile.split(".").pop()?.toLowerCase() ?? "";
    const lang = NON_NODE_LANGS[ext];
    if (lang) {
      const key = `agents:${lang}`;
      if (!steerDebounce.has(key)) {
        const agentsMd = join(findProjectRoot(ctx.cwd), "AGENTS.md");
        if (existsSync(agentsMd)) {
          steerDebounce.add(key);
          pi.sendMessage(
            {
              customType: "skill-autoloader",
              content: `[Auto-Loader] Working in ${lang} — no bundled skill for it. Read \`${agentsMd}\` for this project's ${lang} conventions.`,
              display: false,
            },
            { deliverAs: "steer" },
          );
        }
      }
    }

    // Detect skills for this file
    const fileSkills = detectSkillsForFile(targetFile, suppressed);
    const newSkills = fileSkills.filter((s) => !loadedSkills.has(s.skill));

    if (newSkills.length === 0) return;

    // Debounce: only send steer message once per file per session
    const fileKey = `${targetFile}:${newSkills.map((s) => s.skill).join(",")}`;
    if (steerDebounce.has(fileKey)) return;
    steerDebounce.add(fileKey);

    // Mark as loaded
    newSkills.forEach((s) => loadedSkills.add(s.skill));
    updateStatusBar(ctx);

    // Resolve paths
    const resolved: ResolvedSkill[] = [];
    for (const s of newSkills) {
      const dir = resolveSkillDir(s.skill);
      if (dir) {
        resolved.push({ skill: s.skill, description: s.description, dir, priority: s.priority ?? 0 });
      }
    }
    if (resolved.length === 0) return;

    const pathList = resolved
      .map((s) => `${skillPath(s.dir)}/SKILL.md`)
      .join(", ");

    pi.sendMessage(
      {
        customType: "skill-autoloader",
        content: [
          `[Auto-Loader] You're reading/editing \`${basename(targetFile)}\`. `,
          `Load: ${pathList}`,
        ].join(""),
        display: false,
      },
      { deliverAs: "steer" },
    );
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Phase 3: tool_result — Track .svelte file changes
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("tool_result", async (event, _ctx) => {
    if (!enabled) return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    if (event.isError) return;

    const targetFile: string | undefined = (event.input as any)?.path;
    if (!targetFile || !targetFile.endsWith(".svelte")) return;
    if (!existsSync(targetFile)) return;

    // Queue for the turn_end autofixer. No size gate — the autofixer is cheap
    // and debounced per file-set, so every real .svelte write is worth checking.
    touchedSvelteFiles.add(targetFile);
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Phase 4: turn_end — Auto-fix Svelte files
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("turn_end", async (_event, ctx) => {
    if (!enabled) return;
    if (touchedSvelteFiles.size === 0) return;

    const files = [...touchedSvelteFiles];
    touchedSvelteFiles.clear();

    // Verify this is a Svelte project
    const pkg = getPackageJson(ctx.cwd);
    const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
    if (!("svelte" in allDeps)) return;

    const svelteVersion = getSvelteVersion(ctx.cwd);

    // Build instructions
    const fileInstructions = files
      .map((f) => {
        const name = basename(f);
        const isAsync = hasTopLevelAwait(f);
        const asyncFlag = isAsync ? `, "async": true` : "";
        return [
          `  - File: **${f}**`,
          `    Run: \`svelte_svelte-autofixer\` with`,
          `    \`code\`: "${f}", \`desired_svelte_version\`: ${svelteVersion}, \`filename\`: "${name}"${asyncFlag}`,
        ].join("\n");
      })
      .join("\n\n");

    const msg = [
      "[Svelte Auto-Fixer] You modified ",
      files.length === 1 ? "a .svelte file" : `${files.length} .svelte files`,
      ". Run the Svelte autofixer on ",
      files.length === 1 ? "it" : "each",
      " to check for issues, then fix any problems it reports:",
      "",
      fileInstructions,
      "",
      "After running all autofixers, review the suggestions and fix any issues found.",
    ].join("");

    // Debounce autofixer: don't send if we recently sent one
    const autofixerKey = `autofixer:${files.sort().join(",")}`;
    if (steerDebounce.has(autofixerKey)) return;
    steerDebounce.add(autofixerKey);

    pi.sendMessage(
      {
        customType: "svelte-autofixer",
        content: msg,
        display: false,
      },
      { deliverAs: "steer" },
    );
  });
}