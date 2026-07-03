import { getProjectInfoAsync } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** /done — task status only: show git status, point at /check and /commit.
 *  Does NOT run checks itself (use /check for that). */
export function registerDone({ pi, state }: CommandDeps): void {
  pi.registerCommand("done", {
    description: "Show task status: git diff + next steps (does NOT run checks — use /check)",
    handler: async (_args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project found", "warning");
        return;
      }
      state.projectInfo = info;

      try {
        const { execSync } = await import("node:child_process");

        const diffStat = execSync("git diff --stat", {
          cwd: info.root,
          encoding: "utf-8",
          timeout: 5000,
        }).trim();

        const staged = execSync("git diff --cached --stat", {
          cwd: info.root,
          encoding: "utf-8",
          timeout: 5000,
        }).trim();

        let msg = "### Git Status\n\n";
        if (staged) msg += `**Staged:**\n\`\`\`\n${staged}\n\`\`\`\n\n`;
        if (diffStat) msg += `**Unstaged:**\n\`\`\`\n${diffStat}\n\`\`\``;
        if (!staged && !diffStat) msg += `${ICONS.checkPass} Working tree clean.`;

        msg += `\n\n### Next Steps\n`;
        msg += `- Run \`/check\`${
          info.stack.framework === "sveltekit" ? " or `/check test`" : ""
        } to verify quality\n`;
        msg += `- Use \`/commit\` or say "commit" to create a conventional commit\n`;

        if (info.stack.deployment === "juno") {
          msg += `- ${ICONS.juno} Deploy with Juno when ready\n`;
        } else if (info.stack.deployment === "cloudflare") {
          msg += `- ${ICONS.cloudflare} Deploy with Cloudflare when ready\n`;
        } else if (info.hasJuno) {
          msg += `- ${ICONS.juno} Deploy with Juno when ready\n`;
        }

        ctx.ui.notify(msg, "info");
      } catch {
        ctx.ui.notify("Could not read git status", "warning");
      }
    },
  });
}
