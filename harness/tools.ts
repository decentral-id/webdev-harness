/**
 * LLM-callable tools for the webdev workflow harness.
 */
import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { exec as _exec, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { connect } from "node:net";
import { join, dirname } from "node:path";
import { getProjectInfo, formatStackSummary, type ProjectInfo } from "./project";

const execAsync = promisify(_exec);

// Shared tool-result shape. Annotating each execute() with this keeps TS from
// inferring `details` from the first (often empty) early-return branch.
type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  terminate?: boolean;
};

// ── Footer event bridge ────────────────────────────────────────────────────
// Tools receive `ctx`, not `pi`, so they can't touch footer state directly.
// They emit on the pi event bus; index.ts listens and updates the footer.
export const EV_DEV_SERVER = "webdev-harness:dev-server";
export const EV_CHECK_RESULT = "webdev-harness:check-result";

function emitEvent(pi: ExtensionAPI, name: string, payload: unknown): void {
  try {
    (pi as any).events?.emit?.(name, payload);
  } catch {
    /* event bus unavailable — footer just won't update */
  }
}

// ── Shared quality-check runner ────────────────────────────────────────────
// Used by run_quality_pipeline (tool) and the /check, /review commands so the
// check logic lives in exactly one place. Async (promisified exec) so a 120s
// check never blocks the event loop / freezes the TUI.

export interface CheckResult {
  check: string;
  passed: boolean;
  output: string;
  duration: number;
}

/** Resolve the shell command for a given check, or null if unknown. */
export function checkCommand(info: ProjectInfo, check: string): string | null {
  switch (check) {
    case "typecheck":
      return info.typecheckCommand;
    case "lint":
      return info.lintCommand;
    case "format":
      return `${info.packageManager} run format --check 2>/dev/null || prettier --check "src/**/*.{ts,svelte,js}"`;
    case "test":
      return info.testCommand;
    default:
      return null;
  }
}

/** Run the given checks sequentially without blocking the event loop. */
export async function runChecks(
  info: ProjectInfo,
  checks: string[],
  onProgress?: (check: string) => void,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of checks) {
    const command = checkCommand(info, check);
    if (!command) continue;
    onProgress?.(check);
    const start = Date.now();
    try {
      const { stdout } = await execAsync(command, {
        cwd: info.root,
        encoding: "utf-8",
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      results.push({
        check,
        passed: true,
        output: (stdout || "").slice(-3000) || "(no output)",
        duration: Date.now() - start,
      });
    } catch (e: any) {
      const stderr = e.stderr?.toString() ?? "";
      const stdout = e.stdout?.toString() ?? "";
      results.push({
        check,
        passed: false,
        output: (stderr + stdout).slice(-5000) || e.message || "Unknown error",
        duration: Date.now() - start,
      });
    }
  }
  return results;
}

// ── Dev-server helpers ─────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** TCP-probe a localhost port. Non-blocking; works where lsof/ss are absent (WSL). */
function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(400);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

/** Return the first common dev-server port that accepts a connection. */
async function findRunningPort(
  ports: number[],
): Promise<{ running: boolean; url: string; port: number }> {
  for (const port of ports) {
    if (await probePort(port)) {
      return { running: true, url: `http://localhost:${port}`, port };
    }
  }
  return { running: false, url: "", port: 0 };
}

// ── Tailwind config resolution (v3 JS config + v4 CSS @theme) ──────────────

// shadcn-svelte ships these as CSS-variable color tokens (bg-card, text-primary…).
const SHADCN_TOKENS = [
  "background", "foreground", "card", "card-foreground",
  "popover", "popover-foreground", "primary", "primary-foreground",
  "secondary", "secondary-foreground", "muted", "muted-foreground",
  "accent", "accent-foreground", "destructive", "destructive-foreground",
  "border", "input", "ring",
];

interface TailwindConfig {
  version: 3 | 4 | null;
  source: string; // file the config came from, "" if none
  themeColors: Set<string>; // color token names known to be valid
  plugins: string[];
}

/**
 * Resolve Tailwind config from either a v3 JS/TS config file or a v4 CSS file
 * (`@import "tailwindcss"` + `@theme { --color-* }` + `@plugin`). Tailwind v4
 * has no config.ts, so the old config.ts-only path missed it entirely.
 */
function readTailwindConfig(root: string, hasShadcn: boolean): TailwindConfig {
  const themeColors = new Set<string>();
  const plugins: string[] = [];

  if (hasShadcn) {
    plugins.push("shadcn");
    for (const t of SHADCN_TOKENS) themeColors.add(t);
  }

  // v3: JS/TS config file.
  const v3Names = [
    "tailwind.config.ts", "tailwind.config.js",
    "tailwind.config.mjs", "tailwind.config.cjs",
  ];
  for (const name of v3Names) {
    const p = join(root, name);
    if (!existsSync(p)) continue;
    try {
      const c = readFileSync(p, "utf-8");
      const themeMatch = c.match(/theme\s*:\s*\{[^}]*(?:{[^}]*}[^}]*)*\}/s);
      if (themeMatch) {
        for (const m of themeMatch[0].matchAll(/['"]([\w-]+)['"]\s*:/g)) {
          if (!["extend", "colors", "screens", "fontFamily"].includes(m[1])) {
            themeColors.add(m[1]);
          }
        }
      }
      if (c.includes("@tailwindcss/typography")) plugins.push("typography");
      if (c.includes("@tailwindcss/forms")) plugins.push("forms");
      if (c.includes("daisyui")) plugins.push("daisyui");
    } catch {
      /* ignore parse errors */
    }
    return { version: 3, source: name, themeColors, plugins };
  }

  // v4: CSS-first config. Find a CSS entry that pulls in Tailwind or has @theme.
  const cssCandidates = [
    "src/app.css", "src/app.pcss", "src/app.postcss",
    "src/styles/app.css", "src/lib/styles/app.css",
    "app.css", "src/index.css", "src/main.css",
  ];
  for (const rel of cssCandidates) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    let c: string;
    try { c = readFileSync(p, "utf-8"); } catch { continue; }
    if (!/@import\s+["']tailwindcss["']|@theme\b/.test(c)) continue;
    // @theme { --color-<name>: ... }
    for (const m of c.matchAll(/--color-([\w-]+)\s*:/g)) themeColors.add(m[1]);
    // @plugin "name"
    for (const m of c.matchAll(/@plugin\s+["']([^"']+)["']/g)) {
      plugins.push(m[1].replace(/^@tailwindcss\//, "").replace(/^tailwindcss-/, ""));
    }
    return { version: 4, source: rel, themeColors, plugins };
  }

  return { version: hasShadcn ? 4 : null, source: "", themeColors, plugins };
}

// ── Tool: get_project_context ──────────────────────────────────────────────

export function getProjectContextTool() {
  return {
    name: "get_project_context",
    label: "Get Project Context",
    description:
      "Read the project's AGENTS.md, CONTEXT.md, TODO.md, and README.md files, plus a stack summary. Use this at the start of any task to understand the project's conventions, architecture, and current status.",
    parameters: Type.Object({}),
    async execute(_toolCallId: string, _params: any, _signal: AbortSignal | undefined, _onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const info = getProjectInfo(ctx.cwd);
      if (!info) {
        return {
          content: [{ type: "text" as const, text: "No project found (no package.json)." }],
          details: {},
        };
      }

      const sections: string[] = [];
      sections.push(formatStackSummary(info));

      if (info.contextFiles.agentsMd) {
        sections.push("\n---\n## AGENTS.md\n" + info.contextFiles.agentsMd);
      }
      if (info.contextFiles.contextMd) {
        sections.push("\n---\n## CONTEXT.md\n" + info.contextFiles.contextMd);
      }
      if (info.contextFiles.todoMd) {
        sections.push("\n---\n## TODO.md\n" + info.contextFiles.todoMd);
      }

      return {
        content: [{ type: "text" as const, text: sections.join("\n") }],
        details: { info },
      };
    },
  };
}

// ── Tool: run_quality_pipeline ─────────────────────────────────────────────

export function runQualityPipelineTool(pi: ExtensionAPI) {
  return {
    name: "run_quality_pipeline",
    label: "Run Quality Pipeline",
    description:
      "Run the project's quality checks: type checking, linting, formatting check, and optionally tests. Run this after making code changes to verify everything passes.",
    parameters: Type.Object({
      checks: Type.Optional(
        Type.Array(Type.Union([
          Type.Literal("typecheck"),
          Type.Literal("lint"),
          Type.Literal("format"),
          Type.Literal("test"),
        ]), {
          description: "Which checks to run. Defaults to all except test.",
        })
      ),
      includeTests: Type.Optional(
        Type.Boolean({
          description: "Also run the test suite. Default: false.",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const info = getProjectInfo(ctx.cwd);
      if (!info) {
        return {
          content: [{ type: "text" as const, text: "No project found." }],
          details: {},
        };
      }

      const checks: string[] = params.checks ?? ["typecheck", "lint", "format"];
      const includeTests = params.includeTests ?? false;

      const allChecks = [...checks];
      if (includeTests && !allChecks.includes("test")) allChecks.push("test");

      onUpdate?.({ content: [{ type: "text", text: "Running quality checks..." }] });

      const results = await runChecks(info, allChecks, (c) =>
        onUpdate?.({ content: [{ type: "text", text: `Running ${c}...` }] }),
      );

      const allPassed = results.every((r) => r.passed);
      emitEvent(pi, EV_CHECK_RESULT, {
        allPassed,
        total: results.length,
        failed: results.filter((r) => !r.passed).length,
      });
      const summary = results
        .map((r) => {
          const icon = r.passed ? "✅" : "❌";
          const ms = `${(r.duration / 1000).toFixed(1)}s`;
          return `${icon} **${r.check}** (${ms})`;
        })
        .join("\n");

      const details = results
        .filter((r) => !r.passed)
        .map((r) => `### ${r.check} output:\n\`\`\`\n${r.output}\n\`\`\``)
        .join("\n\n");

      return {
        content: [
          {
            type: "text" as const,
            text: `${allPassed ? "✅ All checks passed!" : "❌ Some checks failed."}\n\n${summary}${details ? "\n\n" + details : ""}`,
          },
        ],
        details: { allPassed, results },
      };
    },
  };
}

// ── Tool: scaffold_svelte_component ────────────────────────────────────────

export function scaffoldSvelteComponentTool() {
  return {
    name: "scaffold_svelte_component",
    label: "Scaffold Svelte Component",
    description:
      "Create a new Svelte 5 component with proper TypeScript, Tailwind, and Svelte runes. Creates the file at the specified path.",
    parameters: Type.Object({
      name: Type.String({ description: "Component name in PascalCase (e.g., 'UserCard', 'NavBar')" }),
      path: Type.String({
        description: "Directory path relative to project root (e.g., 'src/lib/components')",
      }),
      type: Type.Optional(
        Type.Union([
          Type.Literal("component"),
          Type.Literal("page"),
          Type.Literal("layout"),
        ], {
          description: "Component type. Default: 'component'.",
        })
      ),
      props: Type.Optional(
        Type.Array(
          Type.Object({
            name: Type.String(),
            type: Type.String({ description: "TypeScript type (e.g., 'string', 'number', 'User')" }),
            optional: Type.Optional(Type.Boolean()),
            default: Type.Optional(Type.String()),
          }),
          { description: "Props/interface for the component." }
        )
      ),
      hasTailwind: Type.Optional(
        Type.Boolean({ description: "Include Tailwind classes in the template. Default: auto-detect." })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, _onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const info = getProjectInfo(ctx.cwd);
      const useTailwind = params.hasTailwind ?? info?.stack.hasTailwind ?? true;
      const componentType = params.type ?? "component";

      const fullPath = join(info?.root ?? ctx.cwd, params.path, `${params.name}.svelte`);
      const dir = dirname(fullPath);

      if (existsSync(fullPath)) {
        return {
          content: [{ type: "text" as const, text: `Component already exists at: ${fullPath}` }],
          details: {},
        };
      }

      mkdirSync(dir, { recursive: true });

      // Generate props interface
      let propsBlock = "";
      if (params.props?.length > 0) {
        const propLines = params.props.map((p: any) => {
          const opt = p.optional ? "?" : "";
          const def = p.default ? ` = ${p.default}` : "";
          return `  ${p.name}${opt}: ${p.type}${def};`;
        });
        propsBlock = `\ninterface Props {\n${propLines.join("\n")}\n}\n\nlet { ${params.props.map((p: any) => `${p.name}${p.optional ? " = undefined" : ""}`).join(", ")} }: Props = $props();`;
      }

      // Generate the component
      const scriptContent = `<script lang="ts">${propsBlock}
</script>

`;

      let templateContent: string;
      switch (componentType) {
        case "page":
          templateContent = `<svelte:head>
  <title>${params.name}</title>
</svelte:head>

<div${useTailwind ? ' class="mx-auto max-w-4xl px-4 py-8"' : ""}>
  <h1${useTailwind ? ' class="text-2xl font-bold"' : ""}>${params.name}</h1>
</div>
`;
          break;
        case "layout":
          templateContent = `<div${useTailwind ? ' class="min-h-screen"' : ""}>
  <main${useTailwind ? ' class="mx-auto max-w-5xl px-4 py-6"' : ""}>
    {@render children?.()}
  </main>
</div>

<script lang="ts">
  let { children }: { children: import("svelte").Snippet } = $props();
</script>
`;
          break;
        default:
          templateContent = `<div${useTailwind ? ' class="rounded-lg border bg-card p-4"' : ""}>
  <h3${useTailwind ? ' class="text-lg font-semibold"' : ""}>${params.name}</h3>
</div>
`;
      }

      // For layout components, the script is after the template
      let fileContent: string;
      if (componentType === "layout") {
        fileContent = templateContent;
      } else {
        fileContent = scriptContent + templateContent;
      }

      writeFileSync(fullPath, fileContent, "utf-8");

      const relPath = fullPath.replace(info?.root ?? ctx.cwd, "").replace(/^\//, "");

      return {
        content: [
          {
            type: "text" as const,
            text: `Created ${componentType} component: **${relPath}**\n\n\`\`\`svelte\n${fileContent}\`\`\``,
          },
        ],
        details: { path: fullPath, relPath, type: componentType },
      };
    },
  };
}

// ── Tool: check_tailwind_classes ───────────────────────────────────────────

export function checkTailwindClassesTool() {
  return {
    name: "check_tailwind_classes",
    label: "Check Tailwind Classes",
    description:
      "Check if Tailwind CSS classes are valid in the current project. Provide a list of classes to validate, or pass a file path to check all classes in a .svelte file.",
    parameters: Type.Object({
      classes: Type.Optional(
        Type.Array(Type.String(), {
          description: "List of Tailwind class names to check (e.g., ['bg-red-500', 'flex', 'grid-cols-3'])",
        })
      ),
      file: Type.Optional(
        Type.String({
          description: "Path to a .svelte or .tsx file to scan for Tailwind classes.",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, _onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const info = getProjectInfo(ctx.cwd);
      if (!info?.stack.hasTailwind) {
        return {
          content: [{ type: "text" as const, text: "This project doesn't use Tailwind CSS." }],
          details: {},
        };
      }

      let classesToCheck: string[] = [];

      if (params.file) {
        const filePath = join(info.root, params.file);
        if (!existsSync(filePath)) {
          return {
            content: [{ type: "text" as const, text: `File not found: ${params.file}` }],
            details: {},
          };
        }
        const content = readFileSync(filePath, "utf-8");
        // Extract class strings from Svelte/HTML/JSX
        const classMatches = content.matchAll(/class(?:Name)?=["'{]([^"'}]+)["'}]/g);
        for (const match of classMatches) {
          classesToCheck.push(...match[1].split(/\s+/).filter(Boolean));
        }
        // Also catch Tailwind arbitrary values
        const arbitraryMatches = content.matchAll(/class(?:Name)?=["'{]([^"'}]*\[[^\]]+\][^"']*)["'}]/g);
        for (const match of arbitraryMatches) {
          classesToCheck.push(...match[1].split(/\s+/).filter(Boolean));
        }
      }

      if (params.classes) {
        classesToCheck.push(...params.classes);
      }

      // Deduplicate
      classesToCheck = [...new Set(classesToCheck)];

      if (classesToCheck.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No classes to check. Provide `classes` or `file`." }],
          details: {},
        };
      }

      // Resolve theme tokens + plugins from v3 config OR v4 CSS @theme.
      const tw = readTailwindConfig(info.root, info.stack.hasShadcn);
      const plugins = tw.plugins;

      const problematic: Array<{ class: string; reason: string }> = [];

      for (const cls of classesToCheck) {
        // Skip empty, modifiers, and arbitrary values
        if (!cls || cls === "class" || cls === "className") continue;
        if (cls.startsWith("dark:") || cls.startsWith("sm:") || cls.startsWith("md:") ||
            cls.startsWith("lg:") || cls.startsWith("xl:") || cls.startsWith("2xl:") ||
            cls.startsWith("hover:") || cls.startsWith("focus:") || cls.startsWith("active:") ||
            cls.startsWith("group-") || cls.startsWith("peer-") ||
            cls.startsWith("has-[") || cls.startsWith("data-[")) continue;

        // Arbitrary values are always valid
        if (cls.includes("[") && cls.includes("]")) continue;

        // Check for common mistakes
        const lower = cls.toLowerCase();

        // Typo checks.
        if (lower === "flex-box") { problematic.push({ class: cls, reason: "Did you mean 'flex'?" }); continue; }
        if (lower === "text-centre") { problematic.push({ class: cls, reason: "Did you mean 'text-center'?" }); continue; }
        if (lower === "bg-transaprent") { problematic.push({ class: cls, reason: "Did you mean 'bg-transparent'?" }); continue; }

        // Design-token color utilities (bg-/text-/border-/ring-… <token>).
        // A token that looks like a shadcn/design-system variable but isn't
        // defined in the config or @theme resolves to no CSS — flag only those.
        const m = lower.match(
          /^(?:bg|text|border|ring|fill|stroke|from|to|via|outline|divide|placeholder|caret|accent|decoration|shadow)-([\w-]+?)(?:\/\d+)?$/,
        );
        if (m) {
          const token = m[1];
          if (SHADCN_TOKENS.includes(token) && !tw.themeColors.has(token)) {
            problematic.push({
              class: cls,
              reason: `'${token}' looks like a design-system color token but isn't defined in ${tw.source || "your Tailwind config or @theme"}. Ensure the CSS variable exists.`,
            });
          }
        }
      }

      const resultParts: string[] = [];
      const versionLabel = tw.version ? `Tailwind v${tw.version}` : "Tailwind";
      const srcLabel = tw.source ? ` (config: ${tw.source})` : "";
      resultParts.push(`Checked ${classesToCheck.length} unique classes against ${versionLabel}${srcLabel}.`);

      if (problematic.length > 0) {
        resultParts.push(`\n### Potential issues (${problematic.length}):`);
        for (const p of problematic) {
          resultParts.push(`- \`${p.class}\`: ${p.reason}`);
        }
      } else {
        resultParts.push("\n✅ No problems detected.");
      }

      if (tw.themeColors.size > 0) {
        resultParts.push(`\n**Known theme color tokens:** ${[...tw.themeColors].sort().join(", ")}`);
      }
      if (plugins.length > 0) {
        resultParts.push(`**Detected plugins:** ${plugins.join(", ")}`);
      }

      return {
        content: [{ type: "text" as const, text: resultParts.join("\n") }],
        details: {
          totalChecked: classesToCheck.length,
          problematic,
          tailwindVersion: tw.version,
          configSource: tw.source,
          themeColors: [...tw.themeColors],
          plugins,
        },
      };
    },
  };
}

// ── Tool: run_dev_server ───────────────────────────────────────────────────

export function runDevServerTool(pi: ExtensionAPI) {
  return {
    name: "run_dev_server",
    label: "Run Dev Server",
    description:
      "Start or check the status of the project's development server. Returns the URL where the app is running.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("check"),
        Type.Literal("start"),
        Type.Literal("restart"),
      ], {
        description: "Check status, start the dev server, or restart it.",
      }),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const info = getProjectInfo(ctx.cwd);
      if (!info) {
        return {
          content: [{ type: "text" as const, text: "No project found." }],
          details: {},
        };
      }

      const ports = [5173, 5174, 5175, 3000, 3001, 4173];
      const pidFile = join(info.root, ".pi", "webdev-harness", "dev-server.pid");
      const logFile = join(info.root, ".pi", "webdev-harness", "dev-server.log");

      const status = await findRunningPort(ports);
      emitEvent(pi, EV_DEV_SERVER, { running: status.running, port: status.port });

      if (params.action === "check") {
        return status.running
          ? { content: [{ type: "text" as const, text: `Dev server is running at ${status.url}` }], details: status }
          : { content: [{ type: "text" as const, text: "Dev server is not running." }], details: status };
      }

      if (params.action === "start" && status.running) {
        return {
          content: [{ type: "text" as const, text: `Dev server is already running at ${status.url}` }],
          details: status,
        };
      }

      // restart: terminate the previously-spawned server (whole process group).
      if (params.action === "restart") {
        try {
          const pid = parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
          if (pid) process.kill(-pid, "SIGTERM");
          await delay(500);
        } catch {
          /* no prior pid, or already dead */
        }
      }

      onUpdate?.({ content: [{ type: "text", text: `Starting dev server: ${info.devCommand}` }] });

      // Background the server: detached + unref so it outlives this tool call.
      // stdout/stderr go to a log file we can tail; the port poll confirms it came up.
      const [cmd, ...cmdArgs] = info.devCommand.split(/\s+/);
      mkdirSync(dirname(logFile), { recursive: true });
      const out = openSync(logFile, "a");
      let child;
      try {
        child = spawn(cmd, cmdArgs, {
          cwd: info.root,
          detached: true,
          stdio: ["ignore", out, out],
        });
      } catch (e: any) {
        closeSync(out);
        return {
          content: [{ type: "text" as const, text: `Failed to start dev server (\`${cmd}\`): ${e?.message ?? e}` }],
          details: { error: String(e) },
        };
      }
      child.unref();
      closeSync(out); // child holds its own dup of the fd
      if (child.pid) {
        try { writeFileSync(pidFile, String(child.pid), "utf-8"); } catch {}
      }

      // Poll for the server to accept connections (up to ~12s).
      let up = { running: false, url: "", port: 0 };
      for (let i = 0; i < 24; i++) {
        await delay(500);
        up = await findRunningPort(ports);
        if (up.running) break;
      }

      emitEvent(pi, EV_DEV_SERVER, { running: up.running, port: up.port });

      if (up.running) {
        return {
          content: [{ type: "text" as const, text: `Dev server started at ${up.url} (pid ${child.pid}, logs: .pi/webdev-harness/dev-server.log)` }],
          details: { ...up, pid: child.pid, logFile },
        };
      }

      // No port yet — surface the log tail to help diagnose a crash/slow boot.
      let logTail = "";
      try { logTail = readFileSync(logFile, "utf-8").slice(-2000); } catch {}
      return {
        content: [{ type: "text" as const, text: `Dev server launched (pid ${child.pid}) but no port detected within ~12s. Recent log:\n\`\`\`\n${logTail || "(no output)"}\n\`\`\`` }],
        details: { pid: child.pid, logFile, started: true, detected: false },
      };
    },
  };
}

// ── Tool: explain_type_errors ───────────────────────────────────────────────

/**
 * Map TypeScript error codes to human-readable explanations.
 * Covers the most common errors encountered in SvelteKit projects.
 */
const TS_ERROR_EXPLANATIONS: Record<number, string> = {
  // ── Type mismatches ────────────────────────────────────────────────
  2322: "Type mismatch — you're assigning a value of one type to a variable/prop/parameter that expects a different type.",
  2345: "Wrong argument type — the function expects a different type than what you're passing.",
  2554: "Wrong number of arguments — the function expects more or fewer arguments than you're providing.",
  2559: "No overload matches — none of the function's overloaded signatures accept your arguments.",

  // ── Missing / unknown ──────────────────────────────────────────────
  2339: "Property doesn't exist — you're accessing a property that isn't defined on this type.",
  2551: "Property doesn't exist (did you mean X?) — similar name exists, possible typo.",
  2304: "Name not found — the variable/function/type you're referencing doesn't exist in scope.",
  2307: "Module not found — the import path doesn't resolve to an existing module.",

  // ── Null / undefined ───────────────────────────────────────────────
  18046: "Possibly undefined — you're using a value that might be undefined. Add a guard (`if`) or use `!` (non-null assertion) if you're sure.",
  18047: "Possibly null — the value could be null. Add a null check.",
  18048: "Possibly undefined — variable may not have been assigned before use.",
  2532: "Possibly undefined — you're indexing/dereferencing something that might be undefined.",

  // ── Structural mismatches ──────────────────────────────────────────
  2740: "Missing properties — the object is missing required fields that the target type expects.",
  2741: "Missing properties — the returned/assigned object is incomplete. Add the missing fields or make them optional.",
  2739: "Missing properties — the object literal is missing fields from the expected type.",
  2326: "Excess properties — the object has extra fields not in the target type. Remove them or use a type assertion.",
  2353: "Excess properties — object literal has properties that don't exist on the target type.",

  // ── Readonly / const ───────────────────────────────────────────────
  2540: "Read-only violation — you're trying to modify a property that is marked `readonly`.",
  2324: "Incompatible with readonly — a mutable array/object can't go where a readonly one is expected.",

  // ── Function return / assignment ───────────────────────────────────
  2355: "Function declared to return a type but returns nothing — add a `return` statement or change the return type to `void`.",
  2329: "Recursive type reference — the type refers to itself in a way TS can't resolve. Break the cycle with an interface.",

  // ── Generics / inference ───────────────────────────────────────────
  2312: "Interface/type can't be both — two declarations conflict. Check for duplicate definitions.",
  2300: "Duplicate identifier — the same name is declared twice in the same scope.",
  2323: "Circular constraint — a generic parameter references itself. Restructure the types.",

  // ── Modules / imports ──────────────────────────────────────────────
  2305: "Module has no default export — use a named import instead: `import { X } from '...'`.",
  2306: "File is not a module — add `export {}` or an export statement to make TS treat it as a module.",
  2334: "Namespace import can't be called — `import * as X` creates a namespace, not a function.",
  2497: "Cannot import type as value — you're using a type-only import at runtime. Use `import type` for type-only imports.",

  // ── Reactivity / Svelte-specific ───────────────────────────────────
  6133: "Unused variable — a variable/import is declared but never used. Remove it or use it.",
  6196: "Unused import — remove it or prefix with `_` to suppress.",
  6192: "Unused import — this import is never used as a value. Use `import type` instead.",
  6198: "Destructured property is not used — remove it from the destructure.",

  // ── Config / strict ────────────────────────────────────────────────
  7006: "Implicit `any` — a parameter's type couldn't be inferred. Add an explicit type annotation.",
  7010: "Implicit `any` return type — add a return type annotation to the function.",
  7019: "Rest parameter has implicit `any` — add a type to the rest parameter.",
  7030: "Not all code paths return a value — the function might exit without returning. Add a `return` to every branch.",
  7034: "Variable implicitly has 'any' type — add an explicit type annotation.",

  // ── Generics / constraints ─────────────────────────────────────────
  2344: "Type doesn't satisfy constraint — the generic type argument doesn't meet the `extends` constraint.",

  // ── Promise / async ────────────────────────────────────────────────
  1062: "Promise-returning function is not awaited — add `await` or handle the promise.",
  1308: "Await can only be used in async functions — make the containing function `async`.",

  // ── Deprecation ────────────────────────────────────────────────────
  6385: "Deprecated API — you're using an API marked as `@deprecated`. Follow the suggested replacement.",
  6387: "Deprecated signature — the function overload you're using is deprecated. Use another overload.",
};

/** Fallback explanation when an error code isn't in our map. */
function genericExplanation(code: number, message: string): string {
  // Try to extract the key phrase from the TS error message
  if (message.includes("is not assignable to")) {
    return "Type mismatch — check that the types on both sides of the assignment/argument match.";
  }
  if (message.includes("does not exist on type")) {
    return "Property or method doesn't exist — you may have a typo, or the type is missing that member.";
  }
  if (message.includes("Cannot find")) {
    return "Name or module not found — check spelling, verify the import path, or install the missing dependency.";
  }
  if (message.includes("possibly")) {
    return "Null/undefined safety — TypeScript detected a value could be null or undefined. Add a guard or assertion.";
  }
  return `TypeScript error TS${code}: see https://typescript.tv/errors/#TS${code} for details.`;
}

export function explainTypeErrorsTool() {
  return {
    name: "explain_type_errors",
    label: "Explain Type Errors",
    description:
      "Parse TypeScript compiler errors and explain them in plain, actionable language. " +
      "Pass the raw output from `tsc --noEmit` or `svelte-check` to get human-readable explanations for each error.",
    parameters: Type.Object({
      errors: Type.String({
        description: "Raw TypeScript error output (from tsc, svelte-check, or run_quality_pipeline)",
      }),
      file: Type.Optional(
        Type.String({
          description: "Optional: filter explanations to errors in a specific file",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, _onUpdate: any, _ctx: ExtensionContext): Promise<ToolResult> {
      const errors = params.errors;
      const fileFilter = params.file;

      if (!errors || typeof errors !== "string") {
        return {
          content: [{ type: "text" as const, text: "No error output provided." }],
          details: {},
        };
      }

      // Parse TS error lines: "file.ts(line,col): error TS1234: message"
      const pattern = /^(.+?)\((\d+),(\d+)\):\s+error\s+TS(\d+):\s+(.+)$/gm;
      const explanations: Array<{
        file: string;
        line: number;
        col: number;
        code: number;
        message: string;
        explanation: string;
      }> = [];

      let match: RegExpExecArray | null;
      while ((match = pattern.exec(errors)) !== null) {
        const [, file, lineStr, colStr, codeStr, message] = match;
        const code = parseInt(codeStr, 10);
        const line = parseInt(lineStr, 10);
        const col = parseInt(colStr, 10);

        if (fileFilter && !file.includes(fileFilter)) continue;

        const explanation =
          TS_ERROR_EXPLANATIONS[code] ?? genericExplanation(code, message);

        explanations.push({ file, line, col, code, message, explanation });
      }

      if (explanations.length === 0) {
        // No parseable TS errors found — might be other output
        return {
          content: [
            {
              type: "text" as const,
              text: "No parseable TypeScript errors found in the output. " +
                "Make sure you're passing raw `tsc --noEmit` or `svelte-check` error output.",
            },
          ],
          details: {},
        };
      }

      // Build output grouped by file
      const byFile = new Map<string, typeof explanations>();
      for (const e of explanations) {
        const existing = byFile.get(e.file) ?? [];
        existing.push(e);
        byFile.set(e.file, existing);
      }

      const sections: string[] = [];
      sections.push(`Found ${explanations.length} TypeScript error(s) in ${byFile.size} file(s):\n`);

      for (const [file, errors] of byFile) {
        sections.push(`### ${file} (${errors.length} error${errors.length > 1 ? "s" : ""})\n`);
        for (const e of errors) {
          sections.push(
            `- **Line ${e.line}** — TS${e.code}: ${e.message}\n` +
              `  ${e.explanation}\n`
          );
        }
      }

      return {
        content: [{ type: "text" as const, text: sections.join("\n") }],
        details: { count: explanations.length, files: byFile.size, explanations },
      };
    },
  };
}

// ── Tool: organize_imports ──────────────────────────────────────────────────

export function organizeImportsTool() {
  return {
    name: "organize_imports",
    label: "Organize Imports",
    description:
      "Scan TypeScript/Svelte files for import issues: unused imports, missing imports, duplicate imports, and import ordering. " +
      "Can optionally fix unused imports automatically.",
    parameters: Type.Object({
      files: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Specific files to check. If omitted, scans all recently changed .ts/.svelte files in the project.",
        })
      ),
      fix: Type.Optional(
        Type.Boolean({
          description:
            "If true, automatically remove unused imports. Default: false (report only).",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const { existsSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { execSync } = await import("node:child_process");
      const { getProjectInfo } = await import("./project");

      const info = getProjectInfo(ctx.cwd);
      const root = info?.root ?? ctx.cwd;

      // Determine which files to check
      let files: string[] = [];
      if (params.files?.length) {
        files = params.files.map((f: string) => join(root, f));
      } else {
        // Find recently changed .ts/.svelte files via git
        try {
          const changed = execSync(
            "git diff --name-only HEAD -- '*.ts' '*.svelte' '*.js'",
            { cwd: root, encoding: "utf-8", timeout: 5000 }
          ).trim();
          if (changed) {
            files = changed.split("\n").map((f) => join(root, f));
          }
        } catch {
          return {
            content: [
              {
                type: "text" as const,
                text: "No files specified and could not detect git changes. Provide `files` parameter.",
              },
            ],
            details: {},
          };
        }
      }

      // Filter to existing files
      files = files.filter((f) => {
        const ext = f.endsWith(".ts") || f.endsWith(".svelte") || f.endsWith(".js");
        return ext && existsSync(f);
      });

      if (files.length === 0) {
        return {
          content: [
            { type: "text" as const, text: "No relevant files found to check." },
          ],
          details: {},
        };
      }

      onUpdate?.({
        content: [
          { type: "text", text: `Scanning ${files.length} file(s) for import issues...` },
        ],
      });

      const issues: Array<{
        file: string;
        type: "unused" | "duplicate" | "import-type" | "missing-module";
        line: number;
        importName: string;
        suggestion: string;
      }> = [];

      const fixed: string[] = [];

      for (const file of files) {
        if (!existsSync(file)) continue;
        const content = readFileSync(file, "utf-8");
        const lines = content.split("\n");

        // Extract all import statements
        const imports: Array<{
          line: number;
          text: string;
          names: string[];
          source: string;
          isType: boolean;
        }> = [];

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();

          // import { X, Y } from 'module'
          let m = line.match(
            /^import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/
          );
          if (m) {
            const names = m[2]
              .split(",")
              .map((n) => n.trim())
              .filter((n) => n && !n.startsWith("//"));
            imports.push({
              line: i + 1,
              text: line,
              names,
              source: m[3],
              isType: !!m[1],
            });
            continue;
          }

          // import Name from 'module'
          m = line.match(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/);
          if (m) {
            imports.push({
              line: i + 1,
              text: line,
              names: [m[1]],
              source: m[2],
              isType: false,
            });
            continue;
          }

          // import * as Name from 'module'
          m = line.match(/^import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]/);
          if (m) {
            imports.push({
              line: i + 1,
              text: line,
              names: [m[1]],
              source: m[2],
              isType: false,
            });
          }
        }

        // Build set of all identifiers used in the file (excluding import lines)
        const bodyContent = lines.join("\n");

        for (const imp of imports) {
          for (const name of imp.names) {
            // Clean the name (remove `as Alias`)
            const cleanName = name.split(/\s+as\s+/)[0].trim();
            if (!cleanName) continue;

            // Count occurrences outside import statements
            const importLinesText = imports.map((i) => i.text).join("\n");
            const nonImportContent = bodyContent
              .split("\n")
              .filter((l) => !importLinesText.includes(l.trim()))
              .join("\n");

            const regex = new RegExp(`\\b${escapeRegex(cleanName)}\\b`, "g");
            const usageMatches = nonImportContent.match(regex);
            const usageCount = usageMatches ? usageMatches.length : 0;

            if (usageCount === 0) {
              // Check if it's used in type position (Svelte `$props()` destructure, etc.)
              const typePatterns = [
                new RegExp(`:\\s*${escapeRegex(cleanName)}\\b`),
                new RegExp(`<${escapeRegex(cleanName)}\\b`),
                new RegExp(`as\\s+${escapeRegex(cleanName)}\\b`),
                new RegExp(`\\$${escapeRegex(cleanName)}`),
              ];
              const usedAsType = typePatterns.some((p) =>
                p.test(nonImportContent)
              );

              if (!usedAsType) {
                issues.push({
                  file,
                  type: "unused",
                  line: imp.line,
                  importName: cleanName,
                  suggestion: `Remove unused import: \`${cleanName}\``,
                });
              }
            }
          }
        }
      }

      // Build result
      const resultParts: string[] = [];
      resultParts.push(`Scanned ${files.length} file(s). Found ${issues.length} possibly-unused import(s) (heuristic — verify before removing).\n`);

      if (issues.length === 0) {
        resultParts.push("No import issues found.");
      } else {
        const byFile = new Map<string, typeof issues>();
        for (const issue of issues) {
          const existing = byFile.get(issue.file) ?? [];
          existing.push(issue);
          byFile.set(issue.file, existing);
        }

        for (const [file, fileIssues] of byFile) {
          const rel = file.replace(root, "").replace(/^\//, "");
          resultParts.push(`### ${rel} (${fileIssues.length})\n`);
          for (const issue of fileIssues) {
            resultParts.push(`- Line ${issue.line}: ${issue.suggestion}`);
          }
          resultParts.push("");
        }

        if (params.fix) {
          // Delegate to the project's eslint. It removes unused imports
          // correctly — including a single unused name from a multi-import
          // line and .svelte files — which a line-delete heuristic cannot do
          // safely (it would drop sibling names that are still used).
          const eslintBin = join(root, "node_modules", ".bin", "eslint");
          if (!existsSync(eslintBin)) {
            resultParts.push(
              "\n⚠️ Auto-fix skipped: no local eslint (node_modules/.bin/eslint). " +
                "Reporting only — removing imports by line is unsafe. Use your " +
                "editor's “Organize Imports” command instead.",
            );
          } else {
            const rels = files.map((f) => f.replace(root, "").replace(/^\//, ""));
            onUpdate?.({ content: [{ type: "text", text: "Running eslint --fix..." }] });
            try {
              await execAsync(
                `"${eslintBin}" --fix ${rels.map((r) => `"${r}"`).join(" ")}`,
                { cwd: root, encoding: "utf-8", timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
              );
            } catch (e: any) {
              // eslint exits non-zero when unfixable problems remain; its --fix
              // edits are still written. Surface the remaining output, don't fail.
              const out = ((e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "")).slice(-2000);
              if (out) resultParts.push(`\neslint reported remaining issues:\n\`\`\`\n${out}\n\`\`\``);
            }
            fixed.push(...rels);
            resultParts.push(`\n✅ Ran eslint --fix on ${rels.length} file(s).`);
          }
        } else if (issues.length > 0) {
          resultParts.push("\nRun with `fix: true` to auto-fix via the project's eslint (if installed).");
        }
      }

      return {
        content: [{ type: "text" as const, text: resultParts.join("\n") }],
        details: { fileCount: files.length, issueCount: issues.length, fixed },
      };
    },
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function registerAllTools(pi: ExtensionAPI) {
  pi.registerTool(getProjectContextTool());
  pi.registerTool(runQualityPipelineTool(pi));
  pi.registerTool(scaffoldSvelteComponentTool());
  pi.registerTool(checkTailwindClassesTool());
  pi.registerTool(runDevServerTool(pi));
  pi.registerTool(explainTypeErrorsTool());
  pi.registerTool(organizeImportsTool());
}