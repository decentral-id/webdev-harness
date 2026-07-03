import { getProjectInfoAsync } from "../project";
import { ICONS, type CommandDeps } from "../state";

/** Infer the component kind from its name so /scaffold Layout gets a layout. */
function inferType(name: string): "component" | "page" | "layout" {
  if (/^\+?layout$/i.test(name) || /Layout$/.test(name)) return "layout";
  if (/^\+?page$/i.test(name) || /Page$/.test(name)) return "page";
  return "component";
}

/** Build idiomatic Svelte source. Svelte 5 gets runes ($props, {@render}); an
 *  older project falls back to the plain script block. */
function buildComponentSource(name: string, svelteVersion: number): string {
  const type = inferType(name);

  if (svelteVersion >= 5) {
    if (type === "layout") {
      return `<script lang="ts">
  let { children }: { children: import("svelte").Snippet } = $props();
</script>

<div class="min-h-screen">
  <main class="mx-auto max-w-5xl px-4 py-6">
    {@render children?.()}
  </main>
</div>
`;
    }
    if (type === "page") {
      return `<svelte:head>
  <title>${name}</title>
</svelte:head>

<div class="mx-auto max-w-4xl px-4 py-8">
  <h1 class="text-2xl font-bold">${name}</h1>
</div>
`;
    }
    return `<script lang="ts">
  interface Props {
    // add props here
  }

  let {}: Props = $props();
</script>

<div class="rounded-lg border bg-card p-4">
  <h3 class="text-lg font-semibold">${name}</h3>
</div>
`;
  }

  // Svelte 4 fallback — no runes.
  return `<script lang="ts">

</script>

<div class="rounded-lg border bg-card p-4">
  <h3 class="text-lg font-semibold">${name}</h3>
</div>
`;
}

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

      writeFileSync(fullPath, buildComponentSource(name, info?.stack.svelteVersion ?? 5), "utf-8");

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
