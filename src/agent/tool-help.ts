// Shared by the native and Antigravity schemas without loading either host's runtime.
export const childToolHelp = {
  assignment: "Complete assignment: goal, constraints, non-goals, and stop boundary.",
  readOnly:
    "Disable file edits and restrict notes to list, read, and search. Shell commands are not sandboxed.",
  prompt: "Steer or resume a child. Omit only to approve a paused Overseer checkpoint.",
  cwd: "Working directory for resuming a settled run.",
  editing: "On a settled run, pass false to enable edits or true to disable them.",
  thinking: "Effort override for resuming a settled run. Changing effort can reduce cache reuse.",
  delegate:
    "Start a Pi child from a main session. For related follow-ups, continue the same child via agent_runs to reuse its context. Returns a receipt; completion is notified automatically. Do other work or end the turn, don’t poll.",
  runs: "Manage your children. Inspect pages by byte offset without interrupting. Continue steers a live child, resumes a checkpoint, or reuses a settled conversation. Only settled runs allow changes to cwd, readOnly or thinking. Stop requests termination.",
} as const;
