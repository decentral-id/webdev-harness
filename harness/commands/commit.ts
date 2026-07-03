import { getProjectInfoAsync } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** /commit — stage, generate a conventional commit message, and commit. */
export function registerCommit({ pi, state, refreshFooter }: CommandDeps): void {
  pi.registerCommand("commit", {
    description:
      "Smart commit: stage changes, generate conventional commit message, and commit",
    handler: async (args, ctx) => {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (!info) {
        ctx.ui.notify("No project found", "warning");
        return;
      }
      state.projectInfo = info;

      const { execSync } = await import("node:child_process");

      let status: string;
      try {
        status = execSync("git status --porcelain", {
          cwd: info.root, encoding: "utf-8", timeout: 5000,
        }).trim();
      } catch {
        ctx.ui.notify("Not a git repository", "error");
        return;
      }

      if (!status) {
        ctx.ui.notify(`${ICONS.checkPass} Nothing to commit — working tree clean.`, "info");
        return;
      }

      const noStage = args.includes("--no-stage");
      if (!noStage) {
        try {
          execSync("git add -A", { cwd: info.root, encoding: "utf-8", timeout: 10000 });
        } catch {
          ctx.ui.notify("Failed to stage changes", "error");
          return;
        }
      }

      let diffStat: string;
      let nameStatus: string;
      try {
        diffStat = execSync("git diff --cached --stat", {
          cwd: info.root, encoding: "utf-8", timeout: 5000,
        }).trim();
        nameStatus = execSync("git diff --cached --name-status", {
          cwd: info.root, encoding: "utf-8", timeout: 5000,
        }).trim();
      } catch {
        ctx.ui.notify("Failed to get diff", "error");
        return;
      }

      if (!diffStat) {
        ctx.ui.notify("Nothing staged. Use without --no-stage to auto-stage.", "info");
        return;
      }

      // Parse `name-status` lines ("A\tpath", "M\tpath", "R100\told\tnew") into a
      // clean file list plus the set of newly-added files (status starts with A).
      const diffFiles: string[] = [];
      const addedFiles = new Set<string>();
      for (const line of nameStatus.split("\n").filter(Boolean)) {
        const cols = line.split("\t");
        const st = cols[0];
        const path = cols[cols.length - 1]; // last col = current path (handles renames)
        if (!path) continue;
        diffFiles.push(path);
        if (st.startsWith("A")) addedFiles.add(path);
      }

      const commitMsg = generateCommitMessage(diffFiles, addedFiles);

      const preview = [
        "### Changes to commit",
        "```", diffStat, "```",
        "",
        `**Commit message:**`,
        `\`${commitMsg}\``,
      ].join("\n");

      const confirm = await ctx.ui.confirm("Confirm commit", preview);
      if (!confirm) {
        ctx.ui.notify("Commit cancelled.", "info");
        return;
      }

      // Pass the message as an argv element via pi.exec — no shell, so the
      // commit message can't inject shell syntax (backticks, $(), quotes).
      try {
        const commit = await pi.exec("git", ["commit", "-m", commitMsg], {
          cwd: info.root,
        });
        if (commit.code === 0) {
          ctx.ui.notify(`${ICONS.checkPass} Committed!\n${(commit.stdout || "").trim()}`, "info");
          state.projectInfo = await getProjectInfoAsync(info.root, { force: true });
          refreshFooter();
        } else {
          ctx.ui.notify(`Commit failed: ${(commit.stderr || commit.stdout || "").trim()}`, "error");
        }
      } catch (e: any) {
        ctx.ui.notify(`Commit failed: ${e?.message ?? e}`, "error");
      }
    },
  });
}

/**
 * Generate a conventional commit message from changed files and diff stats.
 * Determines type (feat/fix/refactor/etc.) and scope from file paths.
 */
export function generateCommitMessage(
  files: string[],
  addedFiles: Set<string> = new Set(),
): string {
  // Determine type from file changes
  let type = "chore";
  const newFiles = files.filter((f) => addedFiles.has(f));
  const newRoutes = files.filter((f) => f.includes("/routes/") && !f.includes("/components/"));
  const testFiles = files.filter((f) => /\.(test|spec)\.(ts|js|svelte)$/.test(f));
  const configFiles = files.filter((f) =>
    /\.(config|rc)\.(ts|js|mjs|json)$/.test(f) || f.includes("tailwind") || f.includes("vite")
  );
  const styleFiles = files.filter((f) => f.endsWith(".css") || f.endsWith(".scss"));
  const docFiles = files.filter((f) => f.endsWith(".md"));

  if (newRoutes.length > 0 || newFiles.length > 0) {
    type = "feat";
  } else if (testFiles.length === files.length) {
    type = "test";
  } else if (configFiles.length === files.length) {
    type = "chore";
  } else if (styleFiles.length === files.length) {
    type = "style";
  } else if (docFiles.length === files.length) {
    type = "docs";
  } else if (files.some((f) => f.includes("/components/ui/"))) {
    type = "feat";
  } else {
    // Check for mixed: if components + pages, it's a feature
    const componentFiles = files.filter((f) => f.endsWith(".svelte"));
    const logicFiles = files.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".spec.ts"));
    if (componentFiles.length > 0 && logicFiles.length > 0) {
      type = "feat";
    } else if (componentFiles.length > 0) {
      type = "feat";
    } else if (logicFiles.length > 0) {
      type = "refactor";
    }
  }

  // Determine scope from common path prefix
  let scope = "";
  const prefixes = files.map((f) => f.split("/")[0]);
  const uniquePrefixes = [...new Set(prefixes)];
  if (uniquePrefixes.length === 1 && uniquePrefixes[0] === "src") {
    // Drill deeper: src/routes/xxx or src/lib/components/xxx
    const secondParts = files.map((f) => f.split("/")[1] ?? "");
    const uniqueSecond = [...new Set(secondParts)];
    if (uniqueSecond.length === 1 && uniqueSecond[0] === "routes") {
      const thirdParts = files.map((f) => f.split("/")[2] ?? "");
      const uniqueThird = [...new Set(thirdParts)];
      scope = uniqueThird.length === 1 ? uniqueThird[0] : "";
    } else if (uniqueSecond.length === 1 && uniqueSecond[0] === "lib") {
      const thirdParts = files.map((f) => f.split("/")[2] ?? "");
      const uniqueThird = [...new Set(thirdParts)];
      if (uniqueThird.length === 1) {
        scope = uniqueThird[0];
        if (scope === "components") {
          const fourth = files.map((f) => f.split("/")[3] ?? "");
          const uniqueFourth = [...new Set(fourth)];
          scope = uniqueFourth.length === 1 ? uniqueFourth[0] : "components";
        }
      }
    }
  }

  // Build description from file count + types
  const descParts: string[] = [];
  const componentCount = files.filter((f) => f.endsWith(".svelte")).length;
  const tsCount = files.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).length;
  const testCount = files.filter((f) => /\.(test|spec)\.(ts|js)$/.test(f)).length;

  if (componentCount > 0) descParts.push(`${componentCount} component${componentCount > 1 ? "s" : ""}`);
  if (tsCount > 0) descParts.push(`${tsCount} module${tsCount > 1 ? "s" : ""}`);
  if (testCount > 0) descParts.push(`${testCount} test${testCount > 1 ? "s" : ""}`);

  const description = descParts.length > 0
    ? `update ${descParts.join(", ")}`
    : `update ${files.length} file${files.length > 1 ? "s" : ""}`;

  return scope
    ? `${type}(${scope}): ${description}`
    : `${type}: ${description}`;
}
