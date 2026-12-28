# Pi Subagents

Give background tasks to child agents without leaving your Pi Roam conversation. Install the full `@fitchmultz/pi-subagents` package so the `fitchmultz.subagents` Chord plugin worker can load the shared engine. Roam's built-in `pi.subagents` and `pi.agent-to-agent` plugins can stay on.

- `fitchmultz__subagents__tools__delegate` starts a fresh child or forks the current conversation and returns a run ID.
- `fitchmultz__subagents__tools__agent_runs` lists, inspects, stops, or continues runs by ID. Use `checkpointId` to answer a pending review.
- `fitchmultz__subagents__tools__intercom` lets the parent and children list peers, send messages, read replies, and share what they're working on.

Only the main conversation can delegate or manage runs. Children inherit the session location. Omit `cwd` when starting or continuing a run.
