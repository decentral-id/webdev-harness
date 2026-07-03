/**
 * LLM-callable tools for the webdev workflow harness.
 */
import type { ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { exec as _exec } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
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

// ── Shared quality-check runner ────────────────────────────────────────────
// Used by /check, /review commands so the check logic lives in exactly one
// place. Async (promisified exec) so a 120s check never blocks the event loop.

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
      return `${info.packageManager} run format --check`;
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

// ── Tool: get_project_context ──────────────────────────────────────────────
// Stack summary only — context files (AGENTS.md, CONTEXT.md, TODO.md)
// are loaded by Pi at startup or available on demand via `read`.

export function getProjectContextTool() {
  return {
    name: "get_project_context",
    label: "Get Project Context",
    description:
      "Load the project's AGENTS.md, CONTEXT.md, TODO.md, and README.md files, plus a stack summary. Use this at the start of any task to understand the project's conventions, architecture, and current status.",
    promptSnippet: "Load project context files (AGENTS.md, CONTEXT.md, TODO.md, README.md)",
    promptGuidelines: [
      "Use get_project_context at the start of any task to understand the project's conventions, architecture, and current status.",
    ],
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

// ── Tool: scaffold_svelte_component ────────────────────────────────────────

export function scaffoldSvelteComponentTool() {
  return {
    name: "scaffold_svelte_component",
    label: "Scaffold Svelte Component",
    description:
      "Create a new Svelte 5 component with proper TypeScript, Tailwind, and Svelte runes. Creates the file at the specified path.",
    promptSnippet: "Create a new Svelte 5 component with TypeScript + Tailwind runes",
    promptGuidelines: [
      "Use scaffold_svelte_component when the user asks to create a new Svelte component, page, or layout.",
    ],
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
          templateContent = `<script lang="ts">
  let { children }: { children: import("svelte").Snippet } = $props();
</script>

<div${useTailwind ? ' class="min-h-screen"' : ""}>
  <main${useTailwind ? ' class="mx-auto max-w-5xl px-4 py-6"' : ""}>
    {@render children?.()}
  </main>
</div>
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
    promptSnippet: "Parse TypeScript errors into plain English explanations",
    promptGuidelines: [
      "Use explain_type_errors when TypeScript or svelte-check errors are hard to understand — pass the raw error output to get actionable explanations.",
    ],
    parameters: Type.Object({
      errors: Type.String({
        description: "Raw TypeScript error output (from tsc, svelte-check, or /check)",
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

      const byFile = new Map<string, typeof explanations>();
      for (const e of explanations) {
        const existing = byFile.get(e.file) ?? [];
        existing.push(e);
        byFile.set(e.file, existing);
      }

      const sections: string[] = [];
      sections.push(`Found ${explanations.length} TypeScript error(s) in ${byFile.size} file(s):\n`);

      for (const [file, errs] of byFile) {
        sections.push(`### ${file} (${errs.length} error${errs.length > 1 ? "s" : ""})\n`);
        for (const e of errs) {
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

// ── Tool: organize_imports ────────────────────────────────────────────────
// Delegates to the project's lint command (from package.json scripts).
// No heuristic — the project's linter handles all edge cases.

export function organizeImportsTool() {
  return {
    name: "organize_imports",
    label: "Organize Imports",
    description:
      "Scan TypeScript/Svelte files for import issues using the project's configured linter. " +
      "Can optionally run auto-fix.",
    promptSnippet: "Find and optionally fix unused/duplicate imports via project linter",
    promptGuidelines: [
      "Use organize_imports after editing TypeScript or Svelte files to detect and optionally auto-fix unused or duplicate imports.",
    ],
    parameters: Type.Object({
      files: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Specific files to check. If omitted, scans all recently changed .ts/.svelte files.",
        })
      ),
      fix: Type.Optional(
        Type.Boolean({
          description:
            "If true, automatically fix issues. Default: false (report only).",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any, _signal: AbortSignal | undefined, onUpdate: any, ctx: ExtensionContext): Promise<ToolResult> {
      const { existsSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { getProjectInfo } = await import("./project");

      const info = getProjectInfo(ctx.cwd);
      if (!info) {
        return {
          content: [{ type: "text" as const, text: "No project found." }],
          details: {},
        };
      }

      const root = info.root;

      // Determine which files to check
      let files: string[] = [];
      if (params.files?.length) {
        files = params.files.map((f: string) => join(root, f));
      } else {
        try {
          const changed = (await import("node:child_process")).execSync(
            "git diff --name-only HEAD -- '*.ts' '*.svelte' '*.js'",
            { cwd: root, encoding: "utf-8", timeout: 5000 }
          ).trim();
          if (changed) {
            files = changed.split("\n").map((f) => join(root, f));
          }
        } catch {
          return {
            content: [{ type: "text" as const, text: "No files specified and could not detect git changes. Provide `files` parameter." }],
            details: {},
          };
        }
      }

      // Filter to existing .ts/.svelte/.js files
      files = files.filter((f) => {
        const ext = f.endsWith(".ts") || f.endsWith(".svelte") || f.endsWith(".js");
        return ext && existsSync(f);
      });

      if (files.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No relevant files found to check." }],
          details: {},
        };
      }

      onUpdate?.({
        content: [{ type: "text", text: `Running linter on ${files.length} file(s)...` }],
      });

      // Build the lint command for these specific files
      const rels = files.map((f) => f.replace(root, "").replace(/^\//, ""));
      const lintCmd = `${info.packageManager} run lint ${rels.map((r) => `"${r}"`).join(" ")}`;

      const resultParts: string[] = [];
      let lintOutput = "";
      let lintPassed = true;

      try {
        const { stdout, stderr } = await execAsync(lintCmd, {
          cwd: root,
          encoding: "utf-8",
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024,
        });
        lintOutput = (stdout || "").trim();
        if (stderr) lintOutput += "\n" + stderr.trim();
      } catch (e: any) {
        lintPassed = false;
        lintOutput = ((e.stdout?.toString() ?? "") + "\n" + (e.stderr?.toString() ?? "")).trim();
      }

      resultParts.push(`Checked ${files.length} file(s) via \`${info.packageManager} run lint\`.`);
      resultParts.push(lintPassed ? "\n✅ No issues found." : "\n⚠️ Issues found:");

      if (lintOutput) {
        resultParts.push("\n```\n" + lintOutput.slice(-5000) + "\n```");
      }

      if (params.fix && !lintPassed) {
        onUpdate?.({ content: [{ type: "text", text: "Running fix..." }] });
        try {
          await execAsync(`${info.packageManager} run lint -- --fix`, {
            cwd: root,
            encoding: "utf-8",
            timeout: 30_000,
          });
          resultParts.push("\n✅ Ran auto-fix.");
        } catch (e: any) {
          const out = ((e.stdout?.toString() ?? "") + (e.stderr?.toString() ?? "")).slice(-2000);
          if (out) resultParts.push("\nRemaining issues:\n```\n" + out + "\n```");
        }
      }

      return {
        content: [{ type: "text" as const, text: resultParts.join("\n") }],
        details: { fileCount: files.length, passed: lintPassed, output: lintOutput },
      };
    },
  };
}

export function registerAllTools(pi: ExtensionAPI) {
  pi.registerTool(getProjectContextTool());
  pi.registerTool(scaffoldSvelteComponentTool());
  pi.registerTool(explainTypeErrorsTool());
  pi.registerTool(organizeImportsTool());
}
