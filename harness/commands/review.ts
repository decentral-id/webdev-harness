import { getProjectInfoAsync, type ProjectInfo } from "../project";
import { runChecks } from "../tools";
import { EVT_CHECK_RESULT } from "../events";
import { ICONS, type CommandDeps } from "../state";

/** /review — run checks, show diff, generate a PR-style summary. */
export function registerReview({ pi, state, refreshFooter }: CommandDeps): void {
  pi.registerCommand("review", {
    description: "Code review: run checks, show diff, generate PR-style summary",
    handler: async (args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project found", "warning");
        return;
      }
      state.projectInfo = info;

      const { execSync } = await import("node:child_process");
      const skipChecks = args.includes("--no-check");

      if (!skipChecks) {
        ctx.ui.setStatus("check-result", "Running...");
        const checks = await runChecks(info, ["typecheck", "lint", "format"]);

        const allPassed = checks.every(c => c.passed);
        const failed = checks.filter(c => !c.passed).length;
        state.lastCheckResult = { allPassed, total: checks.length, failed };
        pi.events.emit(EVT_CHECK_RESULT, { allPassed, total: checks.length, failed });
        ctx.ui.setStatus("check-result", allPassed ? `${ICONS.checkPass} ${checks.length}/${checks.length}` : `${ICONS.checkFail} ${failed}/${checks.length}`);
        refreshFooter();

        const lines = checks.map(c => `${c.passed ? ICONS.checkPass : ICONS.checkFail} **${c.check}** (${(c.duration/1000).toFixed(1)}s)`);
        ctx.ui.notify(`### Quality Checks\n${lines.join("\n")}`, allPassed ? "info" : "error");

        if (!allPassed) {
          const ok = await ctx.ui.confirm("Checks failed", "Continue with review anyway?");
          if (!ok) return;
        }
      }

      let diffStat = "", diffFiles = "", diffContent = "";
      try {
        diffStat = execSync("git diff --stat", { cwd: info.root, encoding: "utf-8", timeout: 5000 }).trim();
        diffFiles = execSync("git diff --name-only", { cwd: info.root, encoding: "utf-8", timeout: 5000 }).trim();
        diffContent = execSync("git diff", { cwd: info.root, encoding: "utf-8", timeout: 10000, maxBuffer: 10*1024*1024 }).trim();
      } catch { /* diff may be empty */ }

      const files = diffFiles ? diffFiles.split("\n").filter(Boolean) : [];
      const summary = generateReviewSummary(files, diffContent, info);

      const header = skipChecks ? "### Code Review (checks skipped)\n"
        : `### Code Review${state.lastCheckResult?.allPassed ? ` ${ICONS.checkPass}` : ` ${ICONS.checkFail}`}\n`;

      const review = [
        header,
        `**Branch:** ${ICONS.git} ${info.git.branch}`,
        `**Files changed:** ${files.length}`,
        "", summary, "",
        "### Changed files",
        "```", diffStat || "(no changes)", "```",
      ].join("\n");

      ctx.ui.notify(review, "info");
    },
  });
}

/**
 * Generate a PR-style review summary from changed files and diff content.
 */
function generateReviewSummary(
  files: string[],
  diffContent: string,
  info: ProjectInfo,
): string {
  if (files.length === 0) return "No changes detected.";

  // Categorize files
  const categories: Record<string, string[]> = {
    "Routes / Pages": [],
    "Components": [],
    "Logic / Modules": [],
    "Styles": [],
    "Config / Tooling": [],
    "Tests": [],
    "Documentation": [],
    "Other": [],
  };

  for (const f of files) {
    if (f.includes("/routes/")) categories["Routes / Pages"].push(f);
    else if (f.endsWith(".svelte")) categories["Components"].push(f);
    else if (f.endsWith(".test.ts") || f.endsWith(".spec.ts")) categories["Tests"].push(f);
    else if (f.endsWith(".css") || f.endsWith(".scss")) categories["Styles"].push(f);
    else if (f.endsWith(".md")) categories["Documentation"].push(f);
    else if (/\.(config|rc)\.(ts|js|mjs|json)$/.test(f) || f.includes("tailwind") || f.includes("vite"))
      categories["Config / Tooling"].push(f);
    else if (f.endsWith(".ts") || f.endsWith(".js")) categories["Logic / Modules"].push(f);
    else categories["Other"].push(f);
  }

  // Count additions/deletions from diff
  let additions = 0, deletions = 0;
  for (const line of diffContent.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }

  const parts: string[] = [];
  parts.push(`**Summary:** ${additions} additions, ${deletions} deletions across ${files.length} file(s).`);
  parts.push("");

  for (const [category, catFiles] of Object.entries(categories)) {
    if (catFiles.length === 0) continue;
    const rels = catFiles.map((f) => {
      const rel = f.replace(info.root, "").replace(/^\//, "");
      return `  - \`${rel}\``;
    });
    parts.push(`**${category}** (${catFiles.length}):`);
    parts.push(...rels);
    parts.push("");
  }

  if (additions > 0 || deletions > 0) {
    parts.push(`**Risk level:** ${additions > 200 || deletions > 100 ? "⚠️ Medium" : "✅ Low"}`);
    if (files.some((f) => f.includes(".env") || f.includes("config") || f.includes("auth"))) {
      parts.push("**⚠️  Note:** Changes touch config/auth files — review carefully.");
    }
    if (files.some((f) => /\.(test|spec)\.(ts|js)$/.test(f))) {
      parts.push("**🧪 Tests:** Test files were modified — ensure they still pass.");
    }
  }

  return parts.join("\n");
}
