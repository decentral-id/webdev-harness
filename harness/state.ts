/**
 * Shared harness state — the footer state shape, the stack-badge icon set, and
 * the dependency bundle passed into each command handler.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProjectInfo } from "./project";

// ═══════════════════════════════════════════════════════════════════════════
// Footer State
// ═══════════════════════════════════════════════════════════════════════════

export interface FooterState {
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

export const ICONS = {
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
// Command Dependencies
// ═══════════════════════════════════════════════════════════════════════════

/** Bundle of shared closures each command handler needs from the entry point. */
export interface CommandDeps {
  pi: ExtensionAPI;
  state: FooterState;
  refreshFooter: () => void;
}
