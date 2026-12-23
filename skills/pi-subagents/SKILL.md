---
name: pi-subagents
description: "Delegate one complete assignment to a native Pi child; inspect, continue, or stop saved child runs. Use for Pi delegation, not profile administration or non-Pi agents."
---

# Pi delegation

Main Pi, Antigravity, Claude Code and Codex sessions get `delegate`, `agent_runs`
and `intercom` from `@fitchmultz/pi-subagents`. Don't install the unrelated
`npm:pi-intercom` alongside it. Children cannot delegate or ask interactive questions.

## Assignment

Spawn independent assignments as parallel children in one batch, with one
`delegate` call per assignment.

```js
delegate({
  prompt: "Complete assignment with constraints and expected output",
  name: "short-name",
  thinking: "low",
});
```

Supply the complete prompt: relevant original requirements, settled decisions or
readable references, scope and files, authority and non-goals, verification venue,
expected result, and stop boundary. Do not rely on a hidden profile to add them.

Use `context: "fresh"` (default) for independent or cross-model work and Antigravity.
Fork (`context: "fork"`) only when a same-model child needs the parent transcript.
Each turn carries it again, though a warm prompt cache can help.

A child can investigate and fix an issue in one assignment. For related follow-ups,
continue the same child to reuse its conversation. If a report-only child needs
to edit, wait for completion and use
`agent_runs({ action: "continue", id, readOnly: false, prompt })`.
Keep the same `thinking` level when possible on ChatGPT sign-in: changing it
can cause a cache miss even though the conversation is preserved.

Optional `cwd`, `model`, and `thinking` are explicit launch overrides; do not change
global auth/model settings to implement an override. `thinking` accepts `off`,
`minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. If neither a suffix nor
an Overseer default sets `thinking`, the same model inherits the parent's level.
A different model uses its `modelThinkingLevels` setting, falling back to the parent's level.
On Fitch Pi, any parent model can use `delegate({ model: "chatgpt-rotate/gpt-6.3-astra", persistent: true, prompt })`
for autonomous work within the host's budget. Omit `thinking` and any `:thinking` suffix.
Children never inherit persistent mode from their parent.
If a same-model fork would copy a hosted reasoning deadline, pass
`persistent: true` or start a fresh child instead.
Pass `readOnly: true` for research, audits, review, or the recon phase of a lane to
disable file-editing tools (`edit`, `write`, `replace_text`, `write_files`,
`apply_patch`) and limit `notes` to `list`, `read`, and `search`. Shell commands are
not OS-sandboxed.

Omitted `model` inherits the parent model unless `/overseer-model` (or
`subagents.overseer.model`) configures a default child model.
Pi clamps the child's `thinking` level to its model capabilities without changing the parent.
`model:"provider/model:thinking"` uses Pi's native suffix resolver when the host
exports it; a literal model ID wins before suffix parsing. Without that host API,
use `thinking` with an omitted model or literal ID. If both the field and a native
suffix set `thinking`, they must match. Never retry another model silently.

Launch, continuation and guidance return receipts, not completion. Completions,
escalations and Overseer notes steer a busy parent at the next tool boundary or
wake an idle one. Do independent work or end the turn; don't poll. Verify actual
outputs and checks before accepting results.

Native Pi mains get an automatic three-minute `agent-watchdog` check-in for
active children. Inspect suspicious runs with `agent_runs` and steer or stop
drift. No separate timer is needed. A check-in resets the clock for all children
shown; `agent_runs` resets it only for the affected run or listed page.

Keep the main session running for completion delivery. A one-shot print
invocation exits after its final turn and stops any remaining children.

## Controls

- `agent_runs({action:"list"})` discovers this native main's saved runs: one
  line per run, running first, then newest first. Use the full UUID or a unique
  prefix with at least eight hex digits, never the display name. Only `inspect`
  shows the native journal path; start at offset 0 for paths and lineage.
- `inspect` reads a run by ID, including failed runs. Follow the returned byte
  offset for more output; metadata counts toward the 50 KiB / 2,000-line limit.
- An `interrupted` notice means the child exited without saving a result. Check
  the actual work before continuing. Nothing is replayed automatically.
- A run stays `running` while its child waits on its own background work; `list`
  and `inspect` show what it waits on, and `stop` cancels that work.
- `continue` steers a live/paused child or resumes a completed child conversation
  as an immutable successor. On a settled run, `continue` can also override
  `model` (exact `provider/model` or native `provider/model:thinking`; switching
  models replaces the actor, skips stale parked state, uses `modelThinkingLevels`
  before falling back to the previous level when `thinking` is omitted, and
  resets `persistent` to `false` unless set), `readOnly` (`false` to promote a
  recon child into implementation, `true` to lock down editing), `thinking` (for
  example `"low"` to `"high"`), and `cwd` (for example moving into a new worktree
  or replacing a deleted directory); live steering and unadmitted retries keep
  the active run's `model`, `readOnly`, `thinking`, `persistent`, and `cwd`.
  Settled continuations on the same model inherit persistent mode; pass
  `persistent: false` to return to fixed thinking, optionally with a new
  `thinking` level. A hosted reasoning deadline prevents switching that model
  to fixed thinking in that context; start a fresh child instead. If the
  deadline expires, continue in persistent mode to renew it.
- `stop` requests termination (and releases any active checkpoint pause). Inspect
  actual process evidence; request acceptance does not prove actor or command exit.

Use IDs returned by the tools. Runs belong to their main session (`sessionId`
in Pi, `agy-<conversationId>` in Antigravity, `claude-<sessionId>` in Claude
Code, or `codex-<threadId>` in Codex), not a
cwd, project, name, or forked copy of its transcript. Resume the same main for
ownership. Do not delete ambiguous launch state to force another attempt.

Escape aborts the parent's reply, not already-launched children; `stop` ends one
run. Switching or forking sessions in place (`/new`, `/resume`, `/fork`) detaches the
previous session while keeping its active background children running until they settle
or the parent process exits; resuming that session re-attaches and delivers completed
results. Children terminate when their parent process exits. Resume the same parent and explicitly
continue a saved child conversation; the child inspects the interrupted work
rather than automatically replaying tool calls. Ordinary `/reload` is not exit.
Under a fork launcher that provides `ctx.managedHost`, `pi restart` or `/restart`
is not exit either: children keep running and report to the ready replacement.
That needs one full CLI relaunch after upgrading; a worker under an older loaded
launcher still stops children when it exits.

## Overseer

`/overseer` toggles the current branch; `/overseer on`, `/overseer off`, and
`/overseer status` set or check it. `/overseer global` toggles the default for **new
sessions**: new Pi launches, `/new`, and `/fork` without a branch override. It also
accepts `on`, `off`, `status`, or `reset` (`--global` works too, e.g. `/overseer on --global`).
Active and existing sessions stay unchanged across `/tree`, `/reload`, `/resume`,
and managed `/restart`.

The branch choice takes precedence over `--overseer`, then the global override in
`<agentDir>/subagents-overseer.json`, then `subagents.overseer.enabled` in Pi settings
(default `false`). `/overseer global reset` clears the override to use Pi settings.

`/overseer-reviewer` or
`subagents.overseer.reviewer` selects the **Overseer reviewer**: `auto` (medium reasoning),
`off`, or `provider/model[:thinking]`. `/overseer-judge` and `subagents.overseer.judge` are aliases.
Overseer retries dropped streams and invalid JSON or schema errors once on the same model.
Only permanent auth or model errors demote an `auto` reviewer for the child run or parent session.

Delegate parallel work normally. `delegate`, `agent_runs continue` with a `prompt`, and
`intercom send` don't wait for review. A blocking conflict with owner chat, completed
`ask_question` answers, or binding `AGENTS.md` rules immediately steers the parent.
User experience findings can also steer the parent based on the coordination message alone.
Examples aren't rules. Both blocking conflicts and non-blocking parent-action heads-ups are
always delivered as steering messages (waking an idle parent or steering a busy parent at its
next tool boundary); non-blocking heads-ups do not pause the child.
High-impact shell commands such as merges, pushes, publishes, deploys,
and destructive Git operations wait for review and can be blocked. Standing repo rules can
authorize `--admin` once required gates pass on the proposed head.

Editing children capture a baseline at launch, so `/overseer on` works mid-run. Review focuses
on the full change before settlement, including worktrees the child left. When children overlap
in a worktree, review covers only files that child edited. The reviewer remembers noted,
approved, and steered findings to avoid repeats and check requested fixes.

Mid-run review starts only after 12 mutating turns or 400 changed diff lines. Only blocking
findings pause the child; the completion notice lists each distinct observation once. Check quoted
hunks for incomplete fixes, unnecessary code or safeguards, weakened tests, lost behavior, bugs,
and leftover artifacts. User experience bugs can pause a child mid-run.
Three consecutive tool-error turns or an unreadable final diff pause the child.
Unrequested full local CI sends an immediate non-blocking heads-up. Read-only children
skip diff checks but still catch error loops.

Use the active pause notice's `checkpointId`, even after switching branches with `/tree`:

- **Approve:** `agent_runs({ action: "continue", id, checkpointId })` accepts the flagged state.
- **Steer:** `agent_runs({ action: "continue", id, checkpointId, prompt })` requests corrections.
  The flagged tree stays rejected and must be reviewed again before settlement.

Without `checkpointId`, guidance queues behind the pause. Answer the returned checkpoint explicitly.

## Coordination and delivery

All pairs inside a main/children group can use `intercom` list/send/last. Across
groups, mains alone can communicate. Children cannot see or address foreign
groups, and cannot spawn children. `last` reads original completed assistant text
without waking a peer; it is not a completion notification or replacement for
run inspection.

Keep writers isolated and integration parent-owned. Prefer bounded independent
review with a fresh complete brief. Retain native SDK/journal/process boundary
proof; a child-reported pass is evidence to inspect, not automatic sign-off.

Normal child completion returns through the run, not a redundant intercom
message. Use direct `send` for guidance, corrections, or blockers that affect live
work.
The [`pi-intercom` skill](../pi-intercom/SKILL.md) (bundled in this same
`pi-subagents` package) covers peer-to-peer messaging across local,
cross-device, Antigravity, Claude Code, and Codex sessions.
See [tools and lifecycle](../../docs/reference.md) for the owning contracts.
