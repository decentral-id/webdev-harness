import { getProjectInfoAsync } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** /scaffold — create a new Svelte 5 component. */
export function registerScaffold({ pi, state }: CommandDeps): void {
  pi.registerCommand("scaffold", {
    description: "Create a new Svelte 5 component. Usage: /scaffold <Name> [path]",
    getArgumentCompletions: (prefix: string) => {
      const info = state.projectInfo;
      if (!info) return null;
      try {
        const { existsSync, readdirSync } = require("node:fs");
        const { join } = require("node:path");
        const defaultPath = info.stack.framework === "sveltekit" ? "src/lib/components" : "src/components";
        const dir = join(info.root, defaultPath);
        if (!existsSync(dir)) return null;
        const files = readdirSync(dir).filter((f: string) => f.endsWith(".svelte"));
        const items = files.map((f: string) => ({
          value: f.replace(".svelte", ""),
          label: f.replace(".svelte", ""),
        }));
        const filtered = items.filter((i: any) => i.value.toLowerCase().startsWith(prefix.toLowerCase()));
        return filtered.length > 0 ? filtered : null;
      } catch {
        return null;
      }
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/);
      const name = parts[0];
      const customPath = parts.slice(1).join(" ");

      if (!name) {
        ctx.ui.notify(
          `Usage: /scaffold <ComponentName> [path]\nExample: /scaffold UserCard src/lib/components`,
          "warning",
        );
        return;
      }

      if (name[0] !== name[0]?.toUpperCase()) {
        ctx.ui.notify(
          "Component name should be PascalCase (e.g., 'UserCard', not 'userCard')",
          "warning",
        );
        return;
      }

      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      const root = info?.root ?? ctx.cwd;
      const defaultPath =
        info?.stack.framework === "sveltekit"
          ? "src/lib/components"
          : "src/components";
      const targetPath = customPath || defaultPath;

      const { writeFileSync, mkdirSync, existsSync } = await import("node:fs");
      const { join } = await import("node:path");

      const fullDir = join(root, targetPath);
      const fullPath = join(fullDir, `${name}.svelte`);

      if (existsSync(fullPath)) {
        ctx.ui.notify(
          `Component already exists: ${targetPath}/${name}.svelte`,
          "error",
        );
        return;
      }

      mkdirSync(fullDir, { recursive: true });

      const template = `<script lang="ts">

</script>

<div class="rounded-lg border bg-card p-4">
  <h3 class="text-lg font-semibold">${name}</h3>
</div>
`;

      writeFileSync(fullPath, template, "utf-8");

      const relPath = join(targetPath, `${name}.svelte`);
      ctx.ui.notify(`${ICONS.checkPass} Created ${relPath}`, "info");

      const ok = await ctx.ui.confirm(
        "Component created",
        `${relPath}\n\nOpen in editor?`,
      );
      if (ok) {
        pi.sendUserMessage(
          `Let's work on \`${relPath}\`. Read it first to see the boilerplate I created.`,
        );
      }
    },
  });
}
