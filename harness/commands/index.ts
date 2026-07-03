/** Register every slash command against the shared dependency bundle. */
import type { CommandDeps } from "../state";
import { registerWorkflow } from "./workflow";
import { registerCheck } from "./check";
import { registerScaffold } from "./scaffold";
import { registerDone } from "./done";
import { registerCommit } from "./commit";
import { registerReview } from "./review";
import { registerDiff } from "./diff";

export function registerCommands(deps: CommandDeps): void {
  registerWorkflow(deps);
  registerCheck(deps);
  registerScaffold(deps);
  registerDone(deps);
  registerCommit(deps);
  registerReview(deps);
  registerDiff(deps);
}
