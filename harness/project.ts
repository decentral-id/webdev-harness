/**
 * Project detection utilities for the webdev workflow harness.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { exec as _exec, execSync } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(_exec);

// ── Types ──────────────────────────────────────────────────────────────────

export interface ProjectInfo {
  root: string;
  name: string;
  version: string;
  stack: StackInfo;
  git: GitInfo;
  packageManager: PackageManager;
  devCommand: string;
  buildCommand: string;
  testCommand: string;
  lintCommand: string;
  formatCommand: string;
  typecheckCommand: string;
  contextFiles: ContextFiles;
  hasJuno: boolean;
  scripts: Record<string, string>;
}

export interface StackInfo {
  framework: "sveltekit" | "svelte" | "nextjs" | "react" | "vue" | "tanstack" | "other";
  svelteVersion: number;
  language: string | null;  // primary language when framework is "other"
  hasTailwind: boolean;
  hasVitePlus: boolean;
  hasShadcn: boolean;
  hasBitsUI: boolean;
  hasJuno: boolean;
  deployment: "cloudflare" | "juno" | "vercel" | "netlify" | "node" | "static" | "auto" | null;
  deps: Record<string, string>;
  devDeps: Record<string, string>;
}

export interface GitInfo {
  branch: string;
  hasChanges: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
}

export interface ContextFiles {
  agentsMd: string | null;
  contextMd: string | null;
  todoMd: string | null;
  readmeMd: string | null;
}

type PackageManager = "pnpm" | "npm" | "yarn" | "bun";

// ── Detection ──────────────────────────────────────────────────────────────

export function findProjectRoot(cwd: string): string | null {
  const home = homedir();
  let dir = cwd;
  while (true) {
    // $HOME and filesystem root are never a project — walking into them is what
    // made a bare dir show the aggregated stack of every repo under home.
    if (dir === home || dirname(dir) === dir) return null;
    if (existsSync(join(dir, "package.json"))) return dir;
    if (existsSync(join(dir, ".git"))) return dir;
    dir = dirname(dir);
  }
}

function readJson(path: string): Record<string, any> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

// ── Cache ────────────────────────────────────────────────────────────────
// getProjectInfo is called on every turn, every tool call, and every command.
// Each rebuild does fs scans, reads context files, and spawns git twice
// (blocking execSync). Memoize by root with a short TTL so repeated calls
// within a turn collapse to one. Events that change state (commit, branch
// switch, session start) pass { force: true } to bypass the cache.

interface CacheEntry { info: ProjectInfo; ts: number; }
let infoCache: CacheEntry | null = null;
const INFO_TTL_MS = 3000;

export function clearProjectInfoCache(): void {
  infoCache = null;
}

/** Sync version — uses cached git info or falls back to blocking exec.
 *  Use this from event handlers where sync is acceptable (tool_call, input).
 *  For before_agent_start and commands, prefer getProjectInfoAsync. */
export function getProjectInfo(
  cwd: string,
  opts?: { force?: boolean },
): ProjectInfo | null {
  const root = findProjectRoot(cwd);
  if (!root) { infoCache = null; return null; }
  const now = Date.now();
  if (
    !opts?.force &&
    infoCache &&
    infoCache.info.root === root &&
    now - infoCache.ts < INFO_TTL_MS
  ) {
    return infoCache.info;
  }
  const info = buildProjectInfo(root, null);
  if (info) infoCache = { info, ts: now };
  else infoCache = null;
  return info;
}

/** Async version — uses non-blocking execAsync for git operations.
 *  Use this from before_agent_start, commands, and turn_end to avoid
 *  blocking the event loop. */
export async function getProjectInfoAsync(
  cwd: string,
  opts?: { force?: boolean },
): Promise<ProjectInfo | null> {
  const root = findProjectRoot(cwd);
  if (!root) { infoCache = null; return null; }
  const now = Date.now();
  if (
    !opts?.force &&
    infoCache &&
    infoCache.info.root === root &&
    now - infoCache.ts < INFO_TTL_MS
  ) {
    return infoCache.info;
  }
  const gitInfo = await getGitInfoAsync(root);
  const info = buildProjectInfo(root, gitInfo);
  if (info) infoCache = { info, ts: now };
  else infoCache = null;
  return info;
}

function buildProjectInfo(root: string, gitInfo: GitInfo | null): ProjectInfo | null {
  let pkg = readJson(join(root, "package.json"));

  // Monorepo fallback: no root package.json, scan subdirectories
  let allDeps: Record<string, string> = {};
  let deps: Record<string, string> = {};
  let devDeps: Record<string, string> = {};
  let subProjects: string[] = [];

  if (pkg) {
    allDeps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };
    deps = pkg.dependencies ?? {};
    devDeps = pkg.devDependencies ?? {};
  } else {
    // No root package.json. Only a genuine monorepo aggregates subproject deps —
    // otherwise a plain dir (or a .git-only parent) merges every repo beneath it
    // into one franken-stack. Require an explicit workspace marker.
    const isMonorepo =
      existsSync(join(root, "pnpm-workspace.yaml")) ||
      existsSync(join(root, "lerna.json")) ||
      existsSync(join(root, "turbo.json"));
    if (!isMonorepo) return null;
    // Scan subdirectories for package.json files (depth 2)
    subProjects = findSubProjects(root);
    if (subProjects.length > 0) {
      for (const sub of subProjects) {
        const subPkg = readJson(sub);
        if (subPkg) {
          Object.assign(allDeps, subPkg.devDependencies ?? {}, subPkg.dependencies ?? {});
          Object.assign(deps, subPkg.dependencies ?? {});
          Object.assign(devDeps, subPkg.devDependencies ?? {});
        }
      }
    }
  }

  // Framework detection
  const hasSvelteKit = "@sveltejs/kit" in allDeps;
  const hasSvelte = "svelte" in allDeps;
  const hasNextJs = "next" in allDeps;
  const hasReact = "react" in allDeps;
  const hasVue = "vue" in allDeps;
  const hasTanStack = Object.keys(allDeps).some((d) => d.startsWith("@tanstack/"));

  let framework: StackInfo["framework"] = "other";
  if (hasSvelteKit) framework = "sveltekit";
  else if (hasSvelte) framework = "svelte";
  else if (hasNextJs) framework = "nextjs";
  else if (hasReact) framework = "react";
  else if (hasVue) framework = "vue";
  else if (hasTanStack) framework = "tanstack";

  // Language detection (scan entire repo, not just root)
  const scanRoots = subProjects.length > 0 ? [root, ...subProjects.map((s) => join(s, ".."))] : [root];
  const language = framework === "other" ? detectPrimaryLanguage(scanRoots) : null;

  const svelteVersion = (() => {
    const raw = allDeps["svelte"] ?? "^5.0.0";
    const match = raw.match(/(\d+)/);
    return match ? parseInt(match[1], 10) : 5;
  })();

  // Tooling detection (check root + subproject directories)
  const checkDirs = [root, ...subProjects.map((s) => join(s, ".."))];
  const hasTailwind =
    "tailwindcss" in allDeps ||
    checkDirs.some((d) => existsSync(join(d, "tailwind.config.ts")) || existsSync(join(d, "tailwind.config.js")));
  // ponytail: key check + vp binary only — the old JSON.stringify(...).includes("vite+")
  // scan false-matched @vite-plus/plugin-* packages that aren't VitePlus itself.
  const hasVitePlus =
    "vite-plus" in allDeps ||
    checkDirs.some((d) => existsSync(join(d, "node_modules", ".bin", "vp")));
  const hasShadcn = checkDirs.some((d) => existsSync(join(d, "components.json")));
  const hasBitsUI = "bits-ui" in allDeps;
  const hasJuno =
    "@junobuild/core" in allDeps ||
    checkDirs.some((d) => existsSync(join(d, "juno.config.ts")) || existsSync(join(d, "juno.config.js")));

  // Deployment platform detection (from SvelteKit adapter or platform config files)
  const deployment = detectDeployment(root, allDeps, hasJuno);

  // Package manager
  const pm = detectPackageManager(root);

  // package.json scripts (empty in a script-less monorepo root)
  const scripts: Record<string, string> = pkg?.scripts ?? {};

  // Commands
  const devCommand = `${pm} run dev`; // rely on package.json scripts
  const buildCommand = `${pm} run build`;
  const testCommand = `${pm} run test`;
  const lintCommand = `${pm} run lint`;
  const formatCommand = `${pm} run format`;
  // Prefer an explicit script when the project defines one; fall back to the
  // framework-appropriate binary otherwise.
  const typecheckCommand =
    "typecheck" in scripts ? `${pm} run typecheck`
      : "check" in scripts ? `${pm} run check`
        : hasSvelteKit ? `${pm} run check`
          : hasSvelte ? `npx svelte-check --tsconfig ./tsconfig.json`
            : `npx tsc --noEmit`;

  // Context files
  const contextFiles: ContextFiles = {
    agentsMd: readFileIfExists(join(root, "AGENTS.md")),
    contextMd: readFileIfExists(join(root, "CONTEXT.md")),
    todoMd: readFileIfExists(join(root, "TODO.md")),
    readmeMd: readFileIfExists(join(root, "README.md")),
  };

  // Git info — use provided async result, or fall back to sync for getProjectInfo()
  const git = gitInfo ?? getGitInfoSync(root);

  return {
    root,
    name: pkg?.name ?? basename(root),
    version: pkg?.version ?? "0.0.0",
    stack: {
      framework,
      svelteVersion,
      language,
      hasTailwind,
      hasVitePlus,
      hasShadcn,
      hasBitsUI,
      hasJuno,
      deployment,
      deps,
      devDeps,
    },
    git,
    packageManager: pm,
    devCommand,
    buildCommand,
    testCommand,
    lintCommand,
    formatCommand,
    typecheckCommand,
    contextFiles,
    hasJuno,
    scripts,
  };
}

function readFileIfExists(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

/** Find package.json files in subdirectories (depth 2) for monorepo detection. */
function findSubProjects(root: string): string[] {
  const results: string[] = [];
  const skipDirs = new Set([".git", "node_modules", "dist", "build", ".svelte-kit", ".next", ".turbo"]);

  function scan(dir: string, depth: number) {
    if (depth > 2) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }

    for (const name of entries) {
      if (skipDirs.has(name) || name.startsWith(".")) continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }

      if (st.isDirectory()) {
        const pkgPath = join(full, "package.json");
        if (existsSync(pkgPath)) {
          results.push(pkgPath);
        } else {
          scan(full, depth + 1);
        }
      }
    }
  }

  scan(root, 0);
  return results;
}

/** Detect deployment platform from SvelteKit adapter or config files. */
function detectDeployment(
  root: string,
  allDeps: Record<string, string>,
  hasJuno: boolean,
): StackInfo["deployment"] {
  // Juno (highest priority — explicit platform)
  if (hasJuno) return "juno";

  // Cloudflare: adapter, wrangler config, or workers-types dep
  if (
    "@sveltejs/adapter-cloudflare" in allDeps ||
    "@sveltejs/adapter-cloudflare-workers" in allDeps ||
    existsSync(join(root, "wrangler.toml")) ||
    existsSync(join(root, "wrangler.json")) ||
    existsSync(join(root, "wrangler.jsonc")) ||
    "@cloudflare/workers-types" in allDeps ||
    "wrangler" in allDeps
  ) {
    return "cloudflare";
  }

  // Vercel
  if (
    "@sveltejs/adapter-vercel" in allDeps ||
    existsSync(join(root, "vercel.json")) ||
    existsSync(join(root, ".vercel"))
  ) {
    return "vercel";
  }

  // Netlify
  if (
    "@sveltejs/adapter-netlify" in allDeps ||
    existsSync(join(root, "netlify.toml"))
  ) {
    return "netlify";
  }

  // Check SvelteKit adapters from package.json
  for (const dep of Object.keys(allDeps)) {
    if (dep === "@sveltejs/adapter-static") return "static";
    if (dep === "@sveltejs/adapter-node") return "node";
    if (dep === "@sveltejs/adapter-auto") return "auto";
  }

  return null;
}

/** Scan project files to determine the primary programming language. */
function detectPrimaryLanguage(roots: string[]): string | null {
  const extCount: Record<string, number> = {};
  const skipDirs = new Set([".git", "node_modules", "dist", "build", ".svelte-kit", ".next", "target", ".turbo", ".cache", "vendor"]);

  function scan(dir: string, depth: number) {
    if (depth > 3) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }

    for (const name of entries) {
      if (skipDirs.has(name)) continue;
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }

      if (st.isDirectory()) {
        scan(full, depth + 1);
      } else if (st.isFile()) {
        const ext = name.split(".").pop()?.toLowerCase() ?? "";
        if (ext && ext.length <= 6) {
          extCount[ext] = (extCount[ext] ?? 0) + 1;
        }
      }
    }
  }

  for (const root of roots) scan(root, 0);

  if (Object.keys(extCount).length === 0) return null;

  // Map extension to language (only code extensions)
  const extToLang: Record<string, string> = {
    ts: "TypeScript", tsx: "TypeScript",
    js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
    svelte: "Svelte",
    vue: "Vue",
    rs: "Rust",
    go: "Go",
    py: "Python", pyi: "Python",
    c: "C", h: "C",
    cpp: "C++", hpp: "C++", cc: "C++", cxx: "C++",
    zig: "Zig",
    lua: "Lua",
    html: "HTML", htm: "HTML",
    css: "CSS", scss: "CSS", less: "CSS",
    json: "JSON", yaml: "YAML", yml: "YAML", toml: "TOML",
    md: "Markdown", mdx: "Markdown",
  };

  // Sum counts by language
  const langCount: Record<string, number> = {};
  for (const [ext, count] of Object.entries(extCount)) {
    const lang = extToLang[ext];
    if (lang) {
      langCount[lang] = (langCount[lang] ?? 0) + count;
    }
  }

  // Return the language with the most files
  let best: string | null = null;
  let bestCount = 0;
  for (const [lang, count] of Object.entries(langCount)) {
    if (count > bestCount) {
      best = lang;
      bestCount = count;
    }
  }

  return best;
}

function detectPackageManager(root: string): PackageManager {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "bun.lockb"))) return "bun";
  if (existsSync(join(root, "package-lock.json"))) return "npm";
  return "pnpm"; // default to pnpm since that's your preference
}

/** Parse git status --porcelain output into GitInfo counts. */
function parseGitStatus(branch: string, status: string): GitInfo {
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  for (const line of status.split("\n").filter(Boolean)) {
    const idx = line.substring(0, 2);

    if (idx[0] !== " " && idx[0] !== "?") stagedCount++;
    if (idx[1] !== " " && idx[1] !== "?") unstagedCount++;
    if (idx.startsWith("??")) untrackedCount++;
  }

  return {
    branch: branch || "unknown",
    hasChanges: status.trim().length > 0,
    stagedCount,
    unstagedCount,
    untrackedCount,
  };
}

/** Sync git info — used as fallback by getProjectInfo().
 *  Blocking execSync with 3s timeout per call. */
function getGitInfoSync(root: string): GitInfo {
  try {
    const branch = execSync("git branch --show-current", { cwd: root, encoding: "utf-8", timeout: 3000 }).trim();
    const status = execSync("git status --porcelain", { cwd: root, encoding: "utf-8", timeout: 3000 });
    return parseGitStatus(branch, status);
  } catch {
    return { branch: "unknown", hasChanges: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0 };
  }
}

/** Async git info — non-blocking, used by getProjectInfoAsync(). */
async function getGitInfoAsync(root: string): Promise<GitInfo> {
  try {
    const { stdout: branchOut } = await execAsync("git branch --show-current", { cwd: root, encoding: "utf-8", timeout: 3000 });
    const { stdout: statusOut } = await execAsync("git status --porcelain", { cwd: root, encoding: "utf-8", timeout: 3000 });
    return parseGitStatus(branchOut.trim(), statusOut);
  } catch {
    return { branch: "unknown", hasChanges: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 0 };
  }
}

// ── Formatting ─────────────────────────────────────────────────────────────

export function formatStackSummary(info: ProjectInfo): string {
  const parts: string[] = [];

  parts.push(`**Project:** ${info.name} v${info.version}`);
  parts.push(`**Root:** ${info.root}`);

  const tech: string[] = [];

  if (info.stack.framework === "sveltekit") {
    tech.push(`SvelteKit (Svelte ${info.stack.svelteVersion})`);
  } else if (info.stack.framework === "svelte") {
    tech.push(`Svelte ${info.stack.svelteVersion}`);
  } else if (info.stack.framework === "nextjs") {
    tech.push("Next.js");
  } else if (info.stack.framework === "react") {
    tech.push("React");
  } else if (info.stack.framework === "vue") {
    tech.push("Vue");
  } else if (info.stack.framework === "tanstack") {
    tech.push("TanStack");
  } else if (info.stack.language) {
    tech.push(info.stack.language);
  }

  if (info.stack.hasVitePlus) tech.push("Vite+");
  if (info.stack.hasTailwind) tech.push("Tailwind CSS");
  if (info.stack.hasShadcn) tech.push("shadcn-svelte");
  if (info.stack.hasBitsUI) tech.push("bits-ui");
  if (info.stack.deployment === "juno") tech.push("Juno");
  else if (info.stack.deployment === "cloudflare") tech.push("Cloudflare");
  else if (info.stack.deployment === "vercel") tech.push("Vercel");
  else if (info.stack.deployment === "netlify") tech.push("Netlify");
  else if (info.stack.hasJuno) tech.push("Juno"); // fallback

  parts.push(`**Stack:** ${tech.join(" + ")}`);
  parts.push(`**Package manager:** ${info.packageManager}`);
  parts.push(`**Git:** ${info.git.branch}${info.git.hasChanges ? ` (${info.git.stagedCount}S/${info.git.unstagedCount}U/${info.git.untrackedCount}??)` : " (clean)"}`);

  // Dev command
  parts.push(`**Commands:** \`${info.devCommand}\` | \`${info.typecheckCommand}\` | \`${info.lintCommand}\` | \`${info.buildCommand}\``);

  // Context files available
  const available: string[] = [];
  if (info.contextFiles.agentsMd) available.push("AGENTS.md");
  if (info.contextFiles.contextMd) available.push("CONTEXT.md");
  if (info.contextFiles.todoMd) available.push("TODO.md");
  if (available.length > 0) parts.push(`**Context files:** ${available.join(", ")}`);

  return parts.join("\n");
}

export function formatStackBadge(info: ProjectInfo): string {
  const parts: string[] = [];
  if (info.stack.framework === "sveltekit") parts.push("SK");
  else if (info.stack.framework === "svelte") parts.push("Sv");
  if (info.stack.hasVitePlus) parts.push("VP");
  if (info.stack.hasTailwind) parts.push("TW");
  if (info.stack.hasJuno) parts.push("Jn");
  return `${info.name} [${parts.join("·")}] ${info.git.branch}`;
}

function basename(path: string): string {
  return path.split("/").pop() || path;
}
