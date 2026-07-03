/**
 * Inter-Extension Event Bus Keys
 *
 * Shared between the harness (index.ts) and skill-autoloader.ts so a rename on
 * one side can't silently drift from the other.
 */

/** Emitted by harness when quality check results change.
 *  Skill-autoloader (or other extensions) can listen to update their UI. */
export const EVT_CHECK_RESULT = "webdev-harness:check-result";

/** Emitted by skill-autoloader when it loads/suppresses skills.
 *  Harness listens to update footer status. */
export const EVT_SKILLS_CHANGED = "skill-autoloader:skills-changed";
