/**
 * WebDev Workflow Harness for Pi
 *
 * Orchestrates your Svelte + TypeScript + Tailwind + VitePlus workflow:
 * - Project context auto-loading (AGENTS.md, CONTEXT.md, TODO.md)
 * - Quality pipeline (typecheck, lint, format, test)
 * - Component scaffolding (/scaffold)
 * - Danger guards (block destructive commands)
 * - Post-task quality gate (suggest checks + commit after changes)
 * - Themed footer showing project stack, git branch, checks, dev server
 * - VitePlus auto-detection (vp vs vite commands)
 *
 * Complements: skill-autoloader, svelte-code-writer, vite, vitest skills
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { registerAllTools, runChecks } from "./tools";
import {
  getProjectInfoAsync,
  formatStackSummary,
  type ProjectInfo,
} from "./project";

// ═══════════════════════════════════════════════════════════════════════════
// Inter-Extension Event Bus Keys
// ═══════════════════════════════════════════════════════════════════════════

/** Emitted by harness when quality check results change.
 *  Skill-autoloader (or other extensions) can listen to update their UI. */
const EVT_CHECK_RESULT = "webdev-harness:check-result";
/** Emitted by skill-autoloader when it loads/suppresses skills.
 *  Harness listens to update footer status. */
const EVT_SKILLS_CHANGED = "skill-autoloader:skills-changed";

// ═══════════════════════════════════════════════════════════════════════════
// Footer State
// ═══════════════════════════════════════════════════════════════════════════

interface FooterState {
  projectInfo: ProjectInfo | null;
  qualityGateEnabled: boolean;
  lastCheckResult: { allPassed: boolean; total: number; failed: number } | null;
  thinkingLevel: string;
  modelId: string;
  modelProvider: string;
  skillsStatus: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  turnsSinceCheck: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Stack Badge Icons (compact, terminal-safe)
// ═══════════════════════════════════════════════════════════════════════════

const ICONS = {
  sveltekit: "◆",   // filled diamond = SvelteKit
  svelte: "◇",      // hollow diamond = plain Svelte
  viteplus: "▲",    // triangle = Vite+
  tailwind: "◧",    // half-square = Tailwind
  shadcn: "⬡",      // hexagon = shadcn
  bitsui: "▣",      // filled square = bits-ui
  juno: "◎",        // bullseye = Juno
  cloudflare: "☁",  // cloud = Cloudflare Workers
  vercel: "▸",      // right-pointing triangle = Vercel
  netlify: "◆",     // diamond = Netlify
  git: "⎇",         // branch = git
  gitDirty: "✦",    // sparkle = dirty
  gitClean: "",     // no indicator for clean
  checkPass: "✓",   // checkmark
  checkFail: "✗",   // cross
  gateOn: "🛡",     // shield = gate on
  gateOff: "⏸",    // pause = gate off
  separator: "·",   // middle dot
} as const;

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

function buildFooterLine(
  state: FooterState,
  extStatuses: ReadonlyMap<string, string>,
  theme: { fg: (color: string, text: string) => string },
  width: number,
): string {
  const info = state.projectInfo;
  const sep = ` ${ICONS.separator} `;

  const segments: string[] = [];

  // ── Project name ────────────────────────────────────────────────────
  if (info) {
    segments.push(theme.fg("accent", info.name));
  }

  // ── Stack badges ────────────────────────────────────────────────────
  if (info) {
    const badges = buildStackBadges(info);
    if (badges) segments.push(theme.fg("dim", badges));
  }

  // ── Git branch ──────────────────────────────────────────────────────
  if (info?.git.branch && info.git.branch !== "unknown") {
    const dirty = info.git.hasChanges ? ` ${theme.fg("warning", ICONS.gitDirty)}` : "";
    segments.push(theme.fg("dim", `${ICONS.git} ${info.git.branch}${dirty}`));
  }

  // ── Quality gate ────────────────────────────────────────────────────
  if (state.qualityGateEnabled) {
    segments.push(theme.fg("success", ICONS.gateOn));
  }

  // ── Last check result ───────────────────────────────────────────────
  if (state.lastCheckResult) {
    const r = state.lastCheckResult;
    if (r.allPassed) {
      segments.push(theme.fg("success", `${ICONS.checkPass}${r.total}`));
    } else {
      segments.push(theme.fg("error", `${ICONS.checkFail}${r.failed}/${r.total}`));
    }
  }

  // ── Skills status (from skill-autoloader via pi.events) ───────────
  if (state.skillsStatus) {
    segments.push(theme.fg("dim", state.skillsStatus));
  }

  // ── Extension statuses (other extensions) ────────────────────────
  // Filter out our own status keys and verbose ones (keep only compact)
  const skipKeys = new Set(["check", "check-result", "project"]);
  for (const [key, value] of extStatuses) {
    if (skipKeys.has(key)) continue;
    if (!value) continue;
    // Skip overly verbose statuses (skill name lists, multi-line, etc.)
    if (value.length > 40) continue;
    segments.push(theme.fg("dim", value));
  }

  const line = segments.join(sep);
  return truncateToWidth(line, width);
}

/** Build the right-side footer segment: token usage + model + context %. */
function buildModelLine(ctx: any, theme: { fg: (color: string, text: string) => string }, state: FooterState, piApi: ExtensionAPI): string {
  const parts: string[] = [];

  const fmt = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);
  const fmtWindow = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return `${n}`;
  };
  const fmtThinking = (level: string): string => {
    const map: Record<string, string> = {
      minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh",
    };
    return map[level] ?? level;
  };

  // ── Token usage (from accumulated totals) ───────────────────────
  if (state.totalInputTokens > 0 || state.totalOutputTokens > 0) {
    parts.push(theme.fg("dim", `↑${fmt(state.totalInputTokens)} ↓${fmt(state.totalOutputTokens)}`));
  }

  // ── Model name ─────────────────────────────────────────────────────
  const modelId = state.modelId;
  const provider = state.modelProvider;
  if (modelId) {
    let short = modelId;
    // Drop date suffix from model ID
    short = short.replace(/-\d{8,}$/, "").replace(/-+$/g, "");
    // For custom providers, include prefix; for built-in, strip vendor
    if (!provider || provider === "anthropic" || provider === "openai" || provider === "google") {
      short = short.replace(/^(claude-|gpt-|gemini-)/, "");
    } else if (provider) {
      short = `${provider}/${short}`;
    }
    if (short) {
      // Try state first, then pi API as fallback
      let tl = state.thinkingLevel;
      if (tl === "off" || !tl) {
        try {
          const ctxTl = piApi.getThinkingLevel();
          if (ctxTl && ctxTl !== "off") tl = ctxTl;
        } catch {}
      }
      const tlLabel = (!tl || tl === "off") ? "" : ` ${fmtThinking(tl)}`;
      parts.push(theme.fg("dim", short + tlLabel));
    }
  }

  // ── Context usage % ─────────────────────────────────────────────────
  try {
    const usage = ctx.getContextUsage?.();
    const ctxWindow = ctx.model?.contextWindow ?? 200000;
    if (usage?.tokens && ctxWindow > 0) {
      const pct = Math.round((usage.tokens / ctxWindow) * 100);
      const color = pct > 80 ? "warning" : pct > 60 ? "muted" : "dim";
      const total = fmtWindow(ctxWindow);
      parts.push(theme.fg(color, `${pct}%/${total}`));
    }
  } catch { /* context usage may not be available */ }

  return parts.join(" ");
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
    thinkingLevel: "off",
    modelId: "",
    modelProvider: "",
    skillsStatus: "",
    totalInputTokens: 0,
    totalOutputTokens: 0,
    turnsSinceCheck: 0,
  };

  const filesChangedThisTurn = new Set<string>();
  let tuiRef: any = null; // captured from footer factory for manual re-render
  let footerCtx: any = null; // refreshed ctx for model/token info in footer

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

  // ── Track thinking level changes ────────────────────────────────────
  pi.on("thinking_level_select", async (event, _ctx) => {
    state.thinkingLevel = event.level ?? "off";
    refreshFooter();
  });

  // ── Track model changes ─────────────────────────────────────────────
  pi.on("model_select", async (event, _ctx) => {
    state.modelId = event.model?.id ?? "";
    state.modelProvider = event.model?.provider ?? "";
    // Thinking level may change with model
    try { state.thinkingLevel = pi.getThinkingLevel(); } catch {}
    refreshFooter();
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Footer Installation
  // ═══════════════════════════════════════════════════════════════════════

  function installFooter(ctx: any) {
    footerCtx = ctx; // initial capture, refreshed on before_agent_start

    // Capture model + thinking level immediately (available on fresh start)
    if (!state.modelId && ctx.model) {
      state.modelId = ctx.model.id ?? "";
      state.modelProvider = ctx.model.provider ?? "";
      // Read thinking level from pi API directly
      try { state.thinkingLevel = pi.getThinkingLevel(); } catch {}
    }

    ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
      tuiRef = tui; // capture for manual refresh

      // React to git branch changes
      const unsub = footerData.onBranchChange(async () => {
        state.projectInfo = await getProjectInfoAsync(state.projectInfo?.root ?? process.cwd(), { force: true });
        tui.requestRender();
      });

      return {
        dispose: unsub,
        invalidate() {},
        render(width: number): string[] {
          const extStatuses: ReadonlyMap<string, string> =
            footerData.getExtensionStatuses?.() ?? new Map();

          const left = buildFooterLine(state, extStatuses, theme, width);
          const right = buildModelLine(footerCtx, theme, state, pi);

          // Pad between left (project) and right (model/tokens)
          const leftW = visibleWidth(left);
          const rightW = visibleWidth(right);
          const pad = " ".repeat(Math.max(1, width - leftW - rightW));
          return [truncateToWidth(left + pad + right, width)];
        },
      };
    });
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
    footerCtx = ctx; // refresh — model is definitely available now

    // Capture model info if not already set (initial model may not fire model_select)
    if (!state.modelId && ctx.model) {
      state.modelId = ctx.model.id ?? "";
      state.modelProvider = ctx.model.provider ?? "";
      try { state.thinkingLevel = pi.getThinkingLevel(); } catch {}
    }
    refreshFooter();

    // Refresh project info (async — non-blocking)
    state.projectInfo = await getProjectInfoAsync(ctx.cwd);
  });

  // ── Prune stale large tool outputs to save context budget ─────────
  // The `context` event fires before each LLM call with a deep copy
  // of messages. We trim tool results that are too old and too large,
  // keeping the last 500 chars so the model remembers they happened.
  // @ts-expect-error — context is a valid event but TS types may lag
  pi.on("context", async (event, _ctx) => {
    const TURN_CUTOFF = 3; // prune results older than N turns
    const MAX_TOOL_CHARS = 2000; // keep at most this many chars per tool result
    const turnCount = event.messages.length;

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

  // ── Accumulate token totals for footer ─────────────────────────────
  // Instead of scanning the entire branch on every render, track totals
  // incrementally as assistant messages finalize.
  pi.on("message_end", async (event, _ctx) => {
    if (event.message.role !== "assistant") return;
    const usage = (event.message as any).usage;
    if (usage?.input) state.totalInputTokens += usage.input;
    if (usage?.output) state.totalOutputTokens += usage.output;
    refreshFooter();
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

      const dangerous = [
        { pattern: /\brm\s+-rf\b/, message: "`rm -rf` is destructive" },
        { pattern: /\bgit\s+push\s+.*--force/, message: "Force push can overwrite remote history" },
        { pattern: /\bgit\s+push\s+.*-f\b/, message: "Force push can overwrite remote history" },
        { pattern: /\bgit\s+reset\s+--hard\b/, message: "Hard reset discards uncommitted changes" },
        { pattern: /\bgit\s+clean\s+-[fd]/, message: "Git clean deletes untracked files" },
        { pattern: /\bsudo\b/, message: "sudo requires explicit permission" },
        { pattern: /\bchmod\s+777\b/, message: "chmod 777 is a security risk" },
        { pattern: /\bdocker\s+rm\s+-[fv]/, message: "Docker container deletion is destructive" },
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
  // Commands
  // ═══════════════════════════════════════════════════════════════════════

  // ── /workflow ─────────────────────────────────────────────────────────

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
        `  ${ICONS.git} \`/done\` — Post-task quality gate + commit suggestion`,
        `  ${ICONS.gateOn} \`/workflow off\` — Disable quality gate`,
        `  ${ICONS.gateOff} \`/workflow on\` — Re-enable quality gate`,
        "",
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

  // ── /check ────────────────────────────────────────────────────────────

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

  // ── /scaffold ─────────────────────────────────────────────────────────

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

  // ── /done ─────────────────────────────────────────────────────────────

  pi.registerCommand("done", {
    description: "Post-task quality gate: run checks, suggest commit",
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

  // ── /commit ────────────────────────────────────────────────────────────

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
        const status = cols[0];
        const path = cols[cols.length - 1]; // last col = current path (handles renames)
        if (!path) continue;
        diffFiles.push(path);
        if (status.startsWith("A")) addedFiles.add(path);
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

  // ── /review ────────────────────────────────────────────────────────────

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

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════



/**
 * Generate a conventional commit message from changed files and diff stats.
 * Determines type (feat/fix/refactor/etc.) and scope from file paths.
 */
function generateCommitMessage(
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