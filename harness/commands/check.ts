import { getProjectInfoAsync } from "../project";
import { runChecks } from "../tools";
import { EVT_CHECK_RESULT } from "../events";
import { ICONS, type CommandDeps } from "../state";

/** /check — run typecheck, lint, format, and optionally tests. */
export function registerCheck({ pi, state, refreshFooter }: CommandDeps): void {
  pi.registerCommand("check", {
    description: "Run quality checks: typecheck, lint, format, and optionally tests",
    getArgumentCompletions: (prefix: string) => {
      const opts = ["test", "--test"];
      const items = opts.map((v) => ({ value: v, label: v }));
      const filtered = items.filter((i) => i.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project found", "warning");
        return;
      }
      state.projectInfo = info;

      const includeTests = args.trim() === "test" || args.includes("--test");

      const checkList = ["typecheck", "lint", "format"];
      if (includeTests) checkList.push("test");

      const checks = await runChecks(info, checkList);

      const allPassed = checks.every((c) => c.passed);
      const failedCount = checks.filter((c) => !c.passed).length;

      // Update footer state
      state.lastCheckResult = {
        allPassed,
        total: checks.length,
        failed: failedCount,
      };

      // Persist the full output as a session entry so the model can re-read it
      // on demand — survives context pruning regardless of the prune strategy.
      pi.appendEntry("webdev-harness:check-output", {
        allPassed,
        ranAt: new Date().toISOString(),
        checks: checks.map((c) => ({
          check: c.check,
          passed: c.passed,
          durationMs: c.duration,
          output: c.output,
        })),
      });

      // Emit via event bus for other extensions (skill-autoloader, etc.)
      pi.events.emit(EVT_CHECK_RESULT, {
        allPassed,
        total: checks.length,
        failed: failedCount,
      });

      // Update status line (triggers footer re-render)
      if (allPassed) {
        ctx.ui.setStatus("check-result", `${ICONS.checkPass} ${checks.length}/${checks.length}`);
      } else {
        ctx.ui.setStatus("check-result", `${ICONS.checkFail} ${failedCount}/${checks.length}`);
      }
      refreshFooter();

      const lines = checks.map((c) => {
        const icon = c.passed ? ICONS.checkPass : ICONS.checkFail;
        return `${icon} **${c.check}** (${(c.duration / 1000).toFixed(1)}s)`;
      });

      ctx.ui.notify(lines.join("\n"), allPassed ? "info" : "error");
    },
  });
}
