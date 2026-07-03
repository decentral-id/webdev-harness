/**
 * WebDev Workflow Harness for Pi
 *
 * Orchestrates your Svelte + TypeScript + Tailwind + VitePlus workflow:
 * - Project context auto-loading (AGENTS.md, CONTEXT.md, TODO.md)
 * - Quality pipeline (typecheck, lint, format, test)
 * - Component scaffolding (/scaffold)
 * - Danger guards (block destructive commands)
 * - Post-task quality gate (suggest checks + commit after changes)
 * - Themed status line (widget below editor) with project stack, git branch, checks
 * - Defaults footer left intact — we don't replace it, so other extensions / config
 *   can set their own footer without us stepping on it.
 * - VitePlus auto-detection (vp vs vite commands)
 *
 * Complements: skill-autoloader, svelte-code-writer, vite, vitest skills
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { registerAllTools } from "./tools";
import { getProjectInfoAsync, type ProjectInfo } from "./project";
import { EVT_SKILLS_CHANGED } from "./events";
import { ICONS, type FooterState } from "./state";
import { registerCommands } from "./commands";

// ═══════════════════════════════════════════════════════════════════════════
// Footer Builder
// ═══════════════════════════════════════════════════════════════════════════

function buildStackBadges(info: ProjectInfo): string {
  const badges: string[] = [];

  // Framework or language
  if (info.stack.framework === "sveltekit") {
    badges.push(`SvelteKit ${info.stack.svelteVersion}`);
  } else if (info.stack.framework === "svelte") {
    badges.push(`Svelte ${info.stack.svelteVersion}`);
  } else if (info.stack.framework === "nextjs") {
    badges.push("Next.js");
  } else if (info.stack.framework === "react") {
    badges.push("React");
  } else if (info.stack.framework === "vue") {
    badges.push("Vue");
  } else if (info.stack.framework === "tanstack") {
    badges.push("TanStack");
  } else if (info.stack.language) {
    badges.push(info.stack.language);
  }

  if (info.stack.hasVitePlus) badges.push("Vite+");
  if (info.stack.hasTailwind) badges.push("Tailwind");
  if (info.stack.hasShadcn) badges.push("shadcn");
  if (info.stack.hasBitsUI) badges.push("bits-ui");

  if (info.stack.deployment === "juno") badges.push("Juno");
  else if (info.stack.deployment === "cloudflare") badges.push("Cloudflare");
  else if (info.stack.deployment === "vercel") badges.push("Vercel");
  else if (info.stack.deployment === "netlify") badges.push("Netlify");

  return badges.join(" ");
}

// ═══════════════════════════════════════════════════════════════════════════
// Extension Entry Point
// ═══════════════════════════════════════════════════════════════════════════

export default function (pi: ExtensionAPI) {
  // ── State ──────────────────────────────────────────────────────────────
  const state: FooterState = {
    projectInfo: null,
    qualityGateEnabled: true,
    lastCheckResult: null,
    skillsStatus: "",
    turnsSinceCheck: 0,
  };

  const filesChangedThisTurn = new Set<string>();
  let tuiRef: any = null; // captured by widget factory for refreshFooter() to trigger re-render

  // ── Register Tools ─────────────────────────────────────────────────────
  registerAllTools(pi);

  // ── Listen for skill-autoloader status updates via event bus ──────
  pi.events.on(EVT_SKILLS_CHANGED, (data: unknown) => {
    state.skillsStatus = typeof data === "string" ? data : "";
    refreshFooter();
  });

  // ── Preserve quality gate state across compaction ───────────────
  // @ts-expect-error — session_before_compact is a valid event but TS types may lag
  pi.on("session_before_compact", async (_event, _ctx) => {
    if (state.lastCheckResult) {
      pi.appendEntry("webdev-harness-check-state", {
        lastCheckResult: state.lastCheckResult,
      });
    }
    // Custom compaction instructions: preserve project context
    const info = state.projectInfo;
    if (info) {
      const summary = [
        `Project: ${info.name} v${info.version} (${info.root})`,
        `Stack: ${info.stack.framework ?? info.stack.language}, Tailwind: ${info.stack.hasTailwind}, Deployment: ${info.stack.deployment ?? "none"}`,
        `Git: ${info.git.branch}${info.git.hasChanges ? " (dirty)" : ""}`,
        `PackageManager: ${info.packageManager}`,
        state.lastCheckResult
          ? `Last check: ${state.lastCheckResult.allPassed ? "passed" : `${state.lastCheckResult.failed}/${state.lastCheckResult.total} failed`}`
          : "",
      ].filter(Boolean).join("\n");
      return { compaction: { summary: `[Project Context]\n${summary}` } };
    }
  });


  // ═══════════════════════════════════════════════════════════════════════
  // Session Events
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("session_start", async (_event, ctx) => {
    state.projectInfo = await getProjectInfoAsync(ctx.cwd, { force: true });

    // Restore quality gate preference from session
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "webdev-harness-state") {
        state.qualityGateEnabled = (entry.data as any)?.qualityGateEnabled ?? true;
      }
      // Restore last check result after compaction
      if (entry.type === "custom" && entry.customType === "webdev-harness-check-state") {
        const saved = (entry.data as any)?.lastCheckResult;
        if (saved) state.lastCheckResult = saved;
      }
    }

    // Install themed footer
    if (ctx.mode === "tui") {
      installFooter(ctx);
    }

    ctx.ui.setWidget("webdev-harness", []);
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    state.projectInfo = null;
    state.lastCheckResult = null;
    filesChangedThisTurn.clear();
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Footer Installation
  // ═══════════════════════════════════════════════════════════════════════

  // ── Status Line Installation ────────────────────────────────────────────
  //
  // We register a widget below the editor (Pattern 5: "Widgets Above/Below Editor")
  // instead of `ctx.ui.setFooter()`. setFooter() replaces the entire footer — last
  // writer wins — so it clobbers any other extension's footer or the user's. A
  // widget slot is dedicated: it renders on its own line, leaving the system
  // footer (and any other extension widgets) alone.

  function installFooter(ctx: any) {
    ctx.ui.setWidget(
      "webdev-harness-status",
      (tui: any, theme: any) => {
        // Cache so repeated renders at the same width are free; invalidate() clears
        // it on theme changes, refreshFooter() doesn't need to (state reads fresh).
        let cachedWidth: number | undefined;
        let cachedLine: string | undefined;
        tuiRef = tui; // for `refreshFooter()` outside the factory

        return {
          render(width: number): string[] {
            if (cachedLine && cachedWidth === width) return [cachedLine];

            const sep = ` ${ICONS.separator} `;
            const leftSegs: string[] = [];

            // ── Project name + stack + git branch ─────────────────────────
            const info = state.projectInfo;
            if (info) {
              leftSegs.push(theme.fg("accent", info.name));
              const badges = buildStackBadges(info);
              if (badges) leftSegs.push(theme.fg("dim", badges));
              if (info.git.branch && info.git.branch !== "unknown") {
                let dirty = "";
                if (info.git.hasChanges) {
                  const g = info.git;
                  const counts = [
                    g.stagedCount ? `${g.stagedCount}S` : "",
                    g.unstagedCount ? `${g.unstagedCount}U` : "",
                    g.untrackedCount ? `${g.untrackedCount}??` : "",
                  ].filter(Boolean).join("/");
                  dirty = ` ${theme.fg("warning", ICONS.gitDirty)}${counts ? ` ${counts}` : ""}`;
                }
                leftSegs.push(theme.fg("dim", `${ICONS.git} ${info.git.branch}${dirty}`));
              }
            }

            // ── Quality gate / last check ────────────────────────────────────
            if (state.qualityGateEnabled) {
              leftSegs.push(theme.fg("success", ICONS.gateOn));
            }
            if (state.lastCheckResult) {
              const r = state.lastCheckResult;
              if (r.allPassed) {
                leftSegs.push(theme.fg("success", `${ICONS.checkPass}${r.total}`));
              } else {
                leftSegs.push(theme.fg("error", `${ICONS.checkFail}${r.failed}/${r.total}`));
              }
            }

            // ── Skills status (pushed in via EVT_SKILLS_CHANGED) ─────────────
            if (state.skillsStatus) {
              leftSegs.push(theme.fg("dim", state.skillsStatus));
            }

            const line = truncateToWidth(leftSegs.join(sep), width);

            cachedWidth = width;
            cachedLine = line;
            return [line];
          },
          invalidate() {
            cachedWidth = undefined;
            cachedLine = undefined;
          },
        };
      },
      { placement: "belowEditor" },
    );
  }

  /** Trigger a manual footer re-render after state changes. */
  function refreshFooter() {
    tuiRef?.requestRender();
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Agent Events
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("before_agent_start", async (_event, ctx) => {
    filesChangedThisTurn.clear();

    // Refresh project info (async — non-blocking)
    state.projectInfo = await getProjectInfoAsync(ctx.cwd);
  });

  // ── Prune stale large tool outputs to save context budget ─────────
  // The `context` event fires before each LLM call with a deep copy
  // of messages. We trim tool results that are too old and too large,
  // keeping the last 500 chars so the model remembers they happened.
  //
  // Exception: typecheck / lint / format / test / git-diff output is kept in
  // full so the user can still ask "what did it say?" many turns later — that
  // silent data loss was the worst failure mode of the old blanket prune.
  // @ts-expect-error — context is a valid event but TS types may lag
  pi.on("context", async (event, _ctx) => {
    const TURN_CUTOFF = 3; // prune results older than N turns
    const MAX_TOOL_CHARS = 2000; // keep at most this many chars per tool result
    const turnCount = event.messages.length;

    // A tool_result is worth keeping in full when the tool_use that produced
    // it ran a check/diff command. Collect those ids in a first pass.
    const KEEP_CMD = /\b(tsc|svelte-check|eslint|biome|prettier|vitest|jest)\b|\brun\s+(check|typecheck|lint|format|test)\b|\bgit\s+diff\b/;
    // Fallback for when the originating tool_use isn't in view (already pruned,
    // or a command shape we didn't match): recognise check/diff output itself.
    // ponytail: content signatures, misses exotic reporters — widen if needed.
    const KEEP_TEXT = /error TS\d+|diff --git|svelte-check|\d+ problems?\b/;

    const keepIds = new Set<string>();
    for (const msg of event.messages) {
      const content = (msg as any).content as Array<Record<string, any>>;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type !== "tool_use") continue;
        const cmd = String(block.input?.command ?? "");
        if (block.id && KEEP_CMD.test(cmd)) keepIds.add(block.id);
      }
    }

    const pruned = event.messages.map((msg, i) => {
      const turnsBehind = turnCount - i;
      if (turnsBehind <= TURN_CUTOFF) return msg; // recent — keep as-is
      if (msg.role !== "assistant") return msg; // only prune assistant tool-calling messages

      // Assistant messages can contain tool_use blocks. Prune the text of
      // large tool result entries in the content array.
      const content = msg.content as Array<Record<string, any>>;
      if (!Array.isArray(content)) return msg;

      let changed = false;
      const newContent = content.map((block: Record<string, any>) => {
        if (block.type !== "tool_result" || !block.content) return block;
        const inner = Array.isArray(block.content) ? block.content : [];
        const textParts = inner.filter((p: any) => p.type === "text").map((p: any) => p.text as string);
        const joined = textParts.join("\n");
        if (joined.length <= MAX_TOOL_CHARS) return block; // small — keep

        // Keep check/diff output in full regardless of age or size.
        if (keepIds.has(block.tool_use_id) || KEEP_TEXT.test(joined)) return block;

        // Truncate: keep first 200 + last 300 chars + marker
        const head = joined.slice(0, 200);
        const tail = joined.slice(-300);
        const truncated = `${head}\n... [truncated, ${joined.length} chars] ...\n${tail}`;
        changed = true;
        return {
          ...block,
          content: [{ type: "text", text: truncated }],
        };
      });

      return changed ? { ...msg, content: newContent } : msg;
    });

    return { messages: pruned };
  });

  pi.on("turn_end", async (_event, ctx) => {
    state.turnsSinceCheck++;
    if (filesChangedThisTurn.size === 0) return;

    const files = [...filesChangedThisTurn];
    filesChangedThisTurn.clear();

    // Update widget — show recently changed files
    const displayFiles = files
      .slice(0, 4)
      .map((f) => {
        const rel = state.projectInfo
          ? f.replace(state.projectInfo.root, "").replace(/^\//, "")
          : f;
        return rel;
      });
    ctx.ui.setWidget("webdev-harness", [
      `${ICONS.separator} ${displayFiles.join(", ")}`,
    ]);

    // Quality gate: suggest checks after substantial changes
    const isSubstantial = files.length >= 3 || files.some((f) => /\/routes\/|\/lib\//.test(f));
    if (state.qualityGateEnabled && state.projectInfo && files.length > 0 && isSubstantial && state.turnsSinceCheck > 3) {
      const changedList = files
        .slice(0, 5)
        .map((f) => {
          const rel = state.projectInfo!.root
            ? f.replace(state.projectInfo!.root, "").replace(/^\//, "")
            : f;
          return `- \`${rel}\``;
        })
        .join("\n");

      pi.sendMessage(
        {
          customType: "webdev-quality-gate",
          content: [
            `[Workflow] You changed ${files.length} file(s):`,
            changedList,
            "",
            `Consider running \`/check\` to verify typecheck, lint, and format.`,
            `If everything passes, suggest a commit.`,
          ].join("\n"),
          display: false,
        },
        { deliverAs: "steer" },
      );
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Tool Call Events — Danger Guards
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "bash") {
      const command: string = (event.input as any)?.command ?? "";

      // Each threat carries ≥2 pattern variants. These are speed bumps, not a
      // sandbox — a determined command (aliases, `eval`, base64, env-var tricks)
      // still slips past. The comment on each notes what it misses.
      const dangerous = [
        // rm recursive-force: -rf, -fr, -Rf, combined (-rvf), and separated /
        // long flags (--recursive --force in either order).
        // Misses: `find … -delete`, `rm` via alias/variable.
        { pattern: /\brm\s+-\w*r\w*f|\brm\s+-\w*f\w*r/i, message: "`rm -rf` is destructive" },
        { pattern: /\brm\b(?=[^|;&]*\s-(?:r\b|-recursive))(?=[^|;&]*\s-(?:f\b|-force))/i, message: "recursive force-remove is destructive" },
        // Force push (any branch). Misses: `--force-with-lease` still matches (ok).
        { pattern: /\bgit\s+push\b.*(--force|--force-with-lease|\s-f\b)/, message: "Force push can overwrite remote history" },
        // Push to main/master — prompt regardless of --force.
        // Misses: over-matches branch names containing "main"/"master" (e.g. feature-main).
        { pattern: /\bgit\s+push\b.*\b(main|master)\b/, message: "Pushing directly to main/master" },
        // Hard reset — with or without a ref (HEAD~3, a branch, a SHA).
        { pattern: /\bgit\s+reset\s+(--hard|--merge|--keep)\b/, message: "Hard reset discards uncommitted changes" },
        { pattern: /\bgit\s+clean\s+-\w*[fd]/, message: "Git clean deletes untracked files" },
        { pattern: /\bsudo\b/, message: "sudo requires explicit permission" },
        // chmod 777 / a+rwx, optionally recursive.
        { pattern: /\bchmod\s+(-\w+\s+)*(777|a\+?rwx|a=rwx)\b/, message: "chmod 777 is a security risk" },
        // Docker container removal (-f/-v/--force) and full-system prune.
        { pattern: /\bdocker\s+(container\s+)?rm\b.*(-\w*[fv]|--force)/, message: "Docker container deletion is destructive" },
        { pattern: /\bdocker\s+system\s+prune\b/, message: "Docker system prune deletes data" },
      ];

      for (const { pattern, message } of dangerous) {
        if (pattern.test(command)) {
          const ok = await ctx.ui.confirm(
            `⚠️  Dangerous command`,
            `${message}.\n\nCommand: \`${command.slice(0, 200)}\`\n\nAllow?`,
          );
          if (!ok) {
            return { block: true, reason: `Blocked by user: ${message}` };
          }
          break;
        }
      }
    }

    // Guard: protected files
    if (event.toolName === "write" || event.toolName === "edit") {
      const path: string | undefined = (event.input as any)?.path;
      if (!path) return;

      const protectedFiles = [
        ".env", ".env.local", ".env.production", ".env.development",
        ".npmrc", "juno.config.ts", "juno.config.js",
      ];

      const base = path.split("/").pop() || "";
      if (protectedFiles.some((f) => base === f)) {
        const ok = await ctx.ui.confirm(
          "⚠️  Protected file",
          `You're about to modify \`${base}\`. This file may contain secrets or critical configuration.\n\nProceed?`,
        );
        if (!ok) {
          return { block: true, reason: `Blocked: ${base} is protected` };
        }
      }
    }

    // Guard: sudo install
    if (event.toolName === "bash") {
      const command: string = (event.input as any)?.command ?? "";
      if (
        /\b(sudo\s+)?(npm|pnpm|yarn|bun)\s+(install|add|i)\b/.test(command) &&
        /\bsudo\b/.test(command)
      ) {
        const ok = await ctx.ui.confirm(
          "⚠️  sudo + package install",
          "Installing packages with sudo can cause permission issues.\n\nProceed?",
        );
        if (!ok) {
          return { block: true, reason: "Blocked: sudo install" };
        }
      }
    }
  });

  // ── Track file changes for quality gate ──────────────────────────────
  pi.on("tool_result", async (event, _ctx) => {
    if (event.isError) return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;

    const path: string | undefined = (event.input as any)?.path;
    if (!path) return;

    const codeExts = [".ts", ".tsx", ".svelte", ".js", ".jsx", ".css", ".html", ".json"];
    if (codeExts.some((ext) => path.endsWith(ext))) {
      filesChangedThisTurn.add(path);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Input Event — quick shortcuts
  // ═══════════════════════════════════════════════════════════════════════

  pi.on("input", async (event, ctx) => {
    if (event.text === "?status" || event.text === "?project") {
      const info = state.projectInfo ?? await getProjectInfoAsync(ctx.cwd);
      if (info) {
        state.projectInfo = info;
        ctx.ui.notify(
          `${info.name} · ${buildStackBadges(info)} · ${ICONS.git} ${info.git.branch}`,
          "info",
        );
      } else {
        ctx.ui.notify("No project detected", "warning");
      }
      return { action: "handled" };
    }

    if (event.text === "?todo") {
      if (state.projectInfo?.contextFiles.todoMd) {
        const todoMd = state.projectInfo.contextFiles.todoMd;
        ctx.ui.notify(
          `TODO.md loaded (${todoMd.length} chars) — ask me about it!`,
          "info",
        );
        return {
          action: "transform",
          text: `Here's the project TODO list. Help me plan/prioritize:\n\n\`\`\`markdown\n${todoMd}\n\`\`\``,
        };
      }
      ctx.ui.notify("No TODO.md found in this project", "warning");
      return { action: "handled" };
    }

    // /workflow on|off subcommands
    if (event.text.startsWith("/workflow ")) {
      const sub = event.text.slice("/workflow ".length).trim().toLowerCase();
      if (sub === "off") {
        state.qualityGateEnabled = false;
        pi.appendEntry("webdev-harness-state", { qualityGateEnabled: false });
        ctx.ui.setWidget("webdev-harness", []);
        refreshFooter();
        ctx.ui.notify(
          `${ICONS.gateOff} Quality gate disabled. No more post-change suggestions.`,
          "info",
        );
        return { action: "handled" };
      }
      if (sub === "on") {
        state.qualityGateEnabled = true;
        pi.appendEntry("webdev-harness-state", { qualityGateEnabled: true });
        refreshFooter();
        ctx.ui.notify(
          `${ICONS.gateOn} Quality gate enabled. Checks will be suggested after file changes.`,
          "info",
        );
        return { action: "handled" };
      }
    }

    return { action: "continue" };
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Commands — registered from ./commands/*
  // ═══════════════════════════════════════════════════════════════════════

  registerCommands({ pi, state, refreshFooter });
}
