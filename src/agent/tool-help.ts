// Shared by the native and Antigravity schemas without loading either host's runtime.
export const childToolHelp = {
  assignment: "Complete assignment: goal, constraints, non-goals, and stop boundary.",
  persistent:
    "Run the child in GPT-6.3 Astra persistent mode (mutually exclusive with thinking; never inherited from parent).",
  readOnly:
    "Disable file-editing tools and restrict notes to list, read, and search. Shell commands can still modify files.",
  prompt: "Steer or resume a child. Omit only to approve a paused Overseer checkpoint.",
  checkpointId:
    "Active Overseer pause checkpoint ID to approve or steer. Prevents routine steers from dismissing an unseen pause.",
  cwd: "Working directory for resuming a settled run.",
  editing:
    "On a settled run, pass false to enable editing tools or true to restrict them. Shell commands can still modify files.",
  thinking: "Effort override for resuming a settled run. Changing effort can reduce cache reuse.",
  resumePersistent:
    "Inherits the settled run's persistent mode. Pass false to select fixed thinking.",
  delegate:
    "Start a Pi child from a main session. Spawn independent investigations, edits, or worktrees as parallel children in one batch instead of working serially; for related follow-ups, continue the same child via agent_runs to reuse its context. Returns a receipt; completion is notified automatically. Do other work or end the turn, don’t poll.",
  runs: "Manage your children. Inspect pages by byte offset without interrupting. Continue steers a live child, resumes a checkpoint, or reuses a settled conversation. Only settled runs allow changes to cwd, readOnly, thinking or persistent. Stop requests termination.",
} as const;
