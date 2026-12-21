// Shared by the native and Antigravity schemas without loading either host's runtime.
export const childToolHelp = {
  assignment: "Full assignment: goal, constraints, non-goals, stop boundary.",
  persistent: "GPT-6.3 Astra only; excludes thinking. Never inherited.",
  readOnly: "Disable editing tools; notes list/read/search only. Shell can still write.",
  prompt: "Continue: omit only to approve a checkpoint.",
  checkpointId: "Active pause ID. Without it, guidance queues behind the pause.",
  cwd: "Resume directory.",
  resumeModel: "Exact provider/model (optional :thinking). Resets persistent unless set.",
  editing: "False restores editing tools; true restricts them, not shell writes.",
  thinking: "Changing effort can reduce cache reuse.",
  resumePersistent: "Inherited on same model; false restores fixed thinking.",
  delegate:
    "Start a Pi child from a main. Spawn independent assignments as parallel children in one batch; continue the same child via agent_runs to reuse its context. Receipt only; completion is notified automatically. Work or end the turn; don’t poll.",
  runs: "List or inspect without interrupting. Continue steers live children or resumes settled ones (only then change cwd, model, readOnly, thinking or persistent). Stop requests termination.",
} as const;
