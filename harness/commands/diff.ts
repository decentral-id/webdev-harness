import { getProjectInfoAsync } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** /diff — show staged + unstaged diff, optionally filtered to a path.
 *  Usage: /diff            (whole tree)
 *         /diff src/routes (only that path) */
export function registerDiff({ pi, state }: CommandDeps): void {
  pi.registerCommand("diff", {
    description: "Show staged + unstaged diff. Usage: /diff [path]",
    handler: async (args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project found", "warning");
        return;
      }
      state.projectInfo = info;

      const filter = args.trim();

      // pi.exec = argv, no shell — the path filter can't inject shell syntax.
      const run = async (base: string[]): Promise<string> => {
        const argv = filter ? [...base, "--", filter] : base;
        try {
          const r = await pi.exec("git", argv, { cwd: info.root });
          return (r.stdout || "").trim();
        } catch {
          return "";
        }
      };

      const [stagedStat, staged, unstagedStat, unstaged] = await Promise.all([
        run(["diff", "--cached", "--stat"]),
        run(["diff", "--cached"]),
        run(["diff", "--stat"]),
        run(["diff"]),
      ]);

      // Cap each patch so a huge diff doesn't flood the notification.
      const cap = (s: string, n = 200): string => {
        const lines = s.split("\n");
        return lines.length > n
          ? `${lines.slice(0, n).join("\n")}\n… (${lines.length - n} more lines — run \`git diff\` for the rest)`
          : s;
      };

      const parts: string[] = [filter ? `### Diff — \`${filter}\`` : "### Diff"];

      if (staged) {
        parts.push(`\n**Staged**`, "```", stagedStat, "```", "```diff", cap(staged), "```");
      }
      if (unstaged) {
        parts.push(`\n**Unstaged**`, "```", unstagedStat, "```", "```diff", cap(unstaged), "```");
      }
      if (!staged && !unstaged) {
        parts.push(`\n${ICONS.checkPass} No changes${filter ? ` under \`${filter}\`` : ""}.`);
      }

      ctx.ui.notify(parts.join("\n"), "info");
    },
  });
}
