// Shared by Pi and the MCP adapters without loading either host's runtime.
import { MAX_WORKING_ON_LENGTH } from "../shared/intercom-text.ts";

export { INSPECT_MAX_BYTES } from "../shared/inspect-limit.ts";

export const intercomFirstMatchHelp =
  'With list and device:"all", stop once a device has matching peers. Omit or set false to list every device.';

export const intercomFirstReplyHelp =
  'With action:"last" and a target array, return on the first page with reply text and mark unfinished reads as skipped. Omit or set false to read every target.';

export const intercomMessageHelp = `send text, or claim ownership note (e.g. repo, PR or branch; ≤${MAX_WORKING_ON_LENGTH} UTF-16 code units; empty clears)`;

export const intercomToolHelp =
  'Message Pi, agy, claude and codex peers. `list`: mains, child counts and active siblings; filter with `to`, `children` or `device`. `scope: "project"` also works across devices using the Git origin. ' +
  "`send`: wakes idle or steers busy peers (waits through prep/compaction); never send acknowledgements. " +
  "Only mains reach other groups or devices. Reuse full peer IDs in reply addresses or `Recipient` receipts with `exact: true`, or copy the complete reply call. " +
  "Acceptance ≠ delivery or completion. Check uncertain delivery before retrying. " +
  "`last`: read a peer's last reply without waking it (skip `no last reader`). Use `name@device` for remote `send` or `last`. Both accept a target array and report each result. Set `firstReply: true` on `last` batches to stop at the first readable reply. Pin `entryId` only for one target (prefer a string). " +
  "`claim`: set/clear `workingOn` (e.g. repo, PR or branch you own) so peers and reviewers can route without searching. `status`: connection and queue.";

export const childToolHelp = {
  assignment: "Full assignment: goal, constraints, non-goals, stop boundary.",
  name: "Short task label shared with siblings, e.g. review-parser.",
  forkEntryId:
    'Only with context: "fork". Copy through this session entry ID (default: current tip). Files stay as-is; use cwd for a separate worktree.',
  persistent:
    "Requires a persistent-capable Fitch Pi model, e.g. openai-codex/gpt-6.3-astra. Omit thinking. Off for new children by default.",
  readOnly: "Disable editing tools; notes list/read/search only. Shell can still write.",
  runId: "Run UUID or unique 8+ hex prefix from list; never the display name.",
  prompt: "Continue: omit to retry a saved prompt awaiting admission.",
  cwd: "Resume directory.",
  delegateCwd: "Working directory for the child (default: the parent session's directory).",
  delegateModel:
    "Exact provider/model, or provider/model:thinking on hosts supporting thinking suffixes (default: the parent model).",
  delegateContext:
    "Default fresh. Fork reuses parent history; cross-model forks warn that prompt-cache reuse may be lost.",
  resumeModel:
    "Exact provider/model (optional :thinking on hosts supporting suffixes). Changing models resets persistent unless set.",
  editing: "False restores editing tools; true restricts them, not shell writes.",
  thinking:
    "Changing effort can reduce cache reuse. Omit to inherit the saved level on the same model; switching models defaults to the target model's configured level.",
  resumePersistent: "Inherited on same model; false restores fixed thinking.",
  endOffset: "Inspect up to this exclusive UTF-8 byte offset.",
  length: "Inspect bytes (default 32768). Follow next offset (50 KiB/2000 lines).",
  delegate:
    "Start a Pi child from a main. Spawn independent assignments as parallel children in one batch; continue the same child via agent_runs to reuse its context. Receipt only; automatic completion notices carry the child's final reply as its report. Work or end the turn; don’t poll.",
  runs: "List or inspect without interrupting. Continue steers live children or resumes settled ones (only then change cwd, model, readOnly, thinking or persistent). Stop requests termination.",
} as const;

export const nativeRunsToolHelp = `${childToolHelp.runs} Unhandled lists reports awaiting review on this branch, even after the child run completes. After acting, use handled with id or ids. Resuming handles the prior report.`;
