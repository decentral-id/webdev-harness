import { getProjectInfoAsync, formatStackSummary } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** /workflow — project overview: stack, git status, scripts, commands. */
export function registerWorkflow({ pi, state }: CommandDeps): void {
  pi.registerCommand("workflow", {
    description: "Show project overview: stack, git status, context files, commands",
    handler: async (_args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project detected (no package.json found)", "warning");
        return;
      }
      state.projectInfo = info;

      const summary = formatStackSummary(info);

      let gitLog = "";
      try {
        const { execSync } = await import("node:child_process");
        gitLog = execSync("git log --oneline -5", {
          cwd: info.root,
          encoding: "utf-8",
          timeout: 3000,
        }).trim();
      } catch {
        gitLog = "(git log unavailable)";
      }

      const lastCheck = state.lastCheckResult
        ? state.lastCheckResult.allPassed
          ? `\nLast check: ${ICONS.checkPass} All passed`
          : `\nLast check: ${ICONS.checkFail} ${state.lastCheckResult.failed}/${state.lastCheckResult.total} failed`
        : "";

      const message = [
        summary,
        "",
        "### Available Commands",
        `  ${ICONS.checkPass} \`/check\` — Run quality pipeline (typecheck + lint + format)`,
        `  ${ICONS.checkPass} \`/check test\` — Include tests`,
        `  ◆ \`/scaffold <Name>\` — Create a new Svelte 5 component`,
        `  ${ICONS.git} \`/commit\` — Smart commit: stage + generate message + commit`,
        `  ${ICONS.git} \`/review\` — Code review: checks + diff + PR summary`,
        `  ${ICONS.git} \`/diff [path]\` — Show staged + unstaged diff`,
        `  ${ICONS.git} \`/done\` — Show task status (does NOT run checks)`,
        `  ${ICONS.gateOn} \`/workflow off\` — Disable quality gate`,
        `  ${ICONS.gateOff} \`/workflow on\` — Re-enable quality gate`,
        "",
        ...(() => {
          const keys = Object.keys(info.scripts);
          if (keys.length === 0) return [];
          return [
            `### Scripts (\`${info.packageManager} run <name>\`)`,
            ...keys.map((k) => `  \`${k}\` — ${info.scripts[k]}`),
            "",
          ];
        })(),
        "### Available Tools (LLM can call)",
        "  `get_project_context` — Load project stack summary",
        "  `scaffold_svelte_component` — Create new Svelte component",
        "  `explain_type_errors` — Parse TS errors into plain English",
        "  `organize_imports` — Find/fix unused imports via project linter",
        "",
        `### Recent Commits (${ICONS.git} ${info.git.branch})`,
        "```",
        gitLog,
        "```",
        lastCheck,
        "",
        state.qualityGateEnabled
          ? `${ICONS.gateOn} Quality gate: **enabled**`
          : `${ICONS.gateOff} Quality gate: **disabled**`,
      ].join("\n");

      ctx.ui.notify(message, "info");
    },
  });
}
