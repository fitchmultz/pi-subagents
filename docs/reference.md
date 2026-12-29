# Tool reference

The package registers one extension entry and three tools. There are no loader
tools, profile names, generated workflow schemas, or agent-management commands.
The installed tool schemas are authoritative for optional fields.

## `delegate`

Spawn independent assignments as parallel children in one batch, with one
`delegate` call per assignment.

```js
delegate({
  prompt: "The complete assignment, including constraints and expected output.",
  name: "optional-readable-name",
  cwd: "/optional/working/directory",
  model: "provider/model",
  thinking: "low",
  context: "fresh",
});
```

`prompt` is required. It is the assignment, not a fragment interpolated into a
canned profile. `name` is an optional display name, not a unique identity or role.
Omitted cwd inherits the invoking session's effective directory. Omitted model uses the configured Overseer child model when applicable, otherwise the parent's model. A supplied
model must be available; there is no hidden alternate-model retry catalog.

`thinking` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
It overrides the thinking level for this child only, with an omitted model or a
literal model ID on both hosts. If neither a model suffix nor an Overseer default
sets `thinking`, the same model inherits the parent's level. A different model
uses its `modelThinkingLevels` setting, falling back to the parent's level.
Pi clamps `thinking` to the model's capabilities; the launch receipt records
the requested level, not necessarily the child's effective level.

On hosts exporting Pi's native `resolveModelReference`, `model` also accepts
`provider/model:thinking` (for example `provider/model:low` or `provider/model:off`).
The explicit suffix overrides inherited thinking for that child only. If both
`thinking` and a suffix specify a level, they must match or the launch fails. Literal
model IDs take precedence, including IDs containing colons or additional slashes;
unknown IDs and invalid suffixes fail without fuzzy matching or another provider.
Native resolution follows Pi's case-insensitive ID matching. Pi still applies the
selected model's native thinking capabilities.

Official Pi does not export that resolver. Hosts without it retain
case-sensitive literal-ID overrides and
support the `thinking` field. Suffix requests fail with an upgrade message rather
than being parsed by an extension-side replacement. Suffix support requires a
host with the public resolver export, not merely a matching version number.

On Fitch Pi with persistent mode support, any parent model can launch an
autonomous GPT-6.3 Astra child with a budget managed by the host:

```js
delegate({ model: "openai-codex/gpt-6.3-astra", persistent: true, prompt: "..." });
```

Omit `thinking` and any `:thinking` suffix. The selected model must advertise
persistent mode; unsupported hosts and models reject the request before launch.
`persistent` defaults to false, even when forking a persistent parent. Overseer
defaults never enable it, and the Overseer reviewer uses its own thinking level.
If the fork would copy a hosted reasoning deadline for the same model,
pass `persistent: true` or use `context: "fresh"`.

Fresh context is the default—prefer it for independent parallel lanes and optional
fresh cross-family adversarial review. Fork uses the native conversation, including
historical tool calls and results; restricting a child's authority does not erase
the parent's evidence. Use `context: "fork"` for a short same-model follow-up that
needs the parent transcript (which can also reuse a warm prompt cache);
switching models can lose that benefit. The launch receipt warns about
cross-model forks and changes to `thinking` that may prevent cache reuse. Native Pi system/tool
instructions and applicable project resources still apply. Forking does not authorize
nested delegation.
Antigravity (`agy`) MCP sessions have no native Pi `.jsonl` journal to fork, so
they accept `context: "fresh"` (or an omitted/`null` `context`) and reject
`context: "fork"` explicitly; see [Antigravity (`agy`) peer adapter](intercom.md#antigravity-agy-peer-adapter).

To try an alternative from an earlier decision, pass `context: "fork"` and
`forkEntryId: "<entry ID>"`. Pi copies the path from the root **through that
entry**, even on another branch, without moving the main session. Omit the ID to
copy the active branch. An unknown ID or an ID without `context: "fork"` fails
before launch. The receipt reports the copied tip as `forkEntryId`.

This forks the conversation, not the files. Create a separate Git worktree at
the desired revision and pass its path as `cwd` for isolated edits. A fork
cannot reconstruct earlier uncommitted changes or historical note contents.

A child can investigate and fix an issue in one assignment. For related follow-ups,
continue the same child to reuse its conversation. If a report-only child needs
to edit, wait for completion and use
`agent_runs({ action: "continue", id, readOnly: false, prompt })`.
Keep the same `thinking` level when possible on ChatGPT sign-in: changing it
can cause a cache miss even though the conversation is preserved.
On Claude models that allow disabling thinking, switching to or from `off`
changes the cached prompt even when other changes to `thinking` are supported.

A fork child has its own session id. Its session header also records, as
`cacheSessionId`, the session id under which the copied conversation was sent to
the provider. A fitchmultz/pi fork that reads the field sends that id to providers
in place of the child's own, so the child's first request can reuse the copied
conversation from the provider's prompt cache: OpenAI routes a request to a cache
by session id. Other hosts ignore the field, and the child sends its own id; on
OpenAI routes its first request then reads almost nothing from the cache. The
main and its fork children send their requests under one id. OpenAI's guidance
is about 15 requests per minute per key; above it some requests may be routed
elsewhere and read less from the cache.

The response acknowledges launch only. It does not claim a model response or
completion, and no tool waits for child completion: the parent continues other
work or ends its turn, and the completion notice resumes it. Aborting a parent reply
with Escape does not stop already-launched children; use `stop` for one run. Switching
or forking sessions in place (`/new`, `/resume`, `/fork`) detaches the previous
session while keeping its active background children running; exiting the parent
process stops its children, including active work, and preserves their saved conversations.

As each `delegate` call streams in, the main session keeps at most one unclaimed
Node process loading the Pi SDK while the model writes the arguments. That
lookahead worker can serve the first streamed call if it is still available;
other calls start normally on demand. Delegation waits for that worker if it is
still loading. Each worker serves one child only, with no project, session or
Intercom identity before assignment. A warmup worker that does not become ready
within 10 seconds of startup is discarded; once ready, an unclaimed worker is
released after the same five-minute idle period as parked runners, measured from
readiness without refreshing on streamed deltas or unrelated turn activity.
A completed delegate call releases its own unclaimed worker, and turn end,
session changes, and cancellation release any unclaimed worker.

`readOnly: true` disables repository file-editing tools (`edit`, `write`, `replace_text`,
`write_files`, `apply_patch`) and limits `notes` to `list`, `read`, and `search`.
Shell commands are not OS-sandboxed.

Completion notifications need a running main session. Ending a turn in a persistent
TUI, RPC or SDK session is not parent exit. A one-shot print invocation exits after
its final turn and stops any remaining children; it does not wait for their results.

While children are active, a native Pi main gets a check-in (`agent-watchdog`)
after three minutes without inspecting a child. It wakes an idle main or waits
for a turn boundary if the main is busy. A completion or checkpoint takes priority.
Each check-in lists all active children, their elapsed time, available turn counts,
and whether they are starting, running, waiting on background work, or paused.
It starts a fresh three-minute interval for each child shown. Successful `agent_runs`
actions reset only the affected child or the runs on the returned `list` page.
The timer stops when no children remain or the main detaches. Reattaching starts
fresh deadlines for unfinished children. No polling or separate timer is needed.

For running children, check-ins and `agent_runs inspect` show the current activity
and its duration when available, such as `thinking 1m 12s` or `tool: bash 45s`.
Inspection also shows the last turn's age and up to three recent tool outcomes.
The `Output file:` line appears once the file exists or the run has a result.

Only a main may delegate. Children cannot bypass the restriction through a hidden
tool or programmatic invocation of `delegate` or `agent_runs`.
Main Antigravity (`agy`) sessions receive `delegate` and `agent_runs` alongside
`intercom` over the bundled MCP server, with runs owned by `agy-<conversationId>`
and completions/checkpoints delivered through the same `agentapi` wake and hook
queue path as inbound Intercom messages.

## `agent_runs`

Saved runs belong to the main session that launched them (`sessionId` on Pi or
`agy-<conversationId>` on Antigravity), not its cwd,
project, display name, or a different session forked from its history.
Live guidance keeps the child's active `model`, `readOnly`, `thinking`, `persistent`, and
`cwd`. A settled continuation inherits these choices unless you override them (switching `model` resets `persistent` to `false` unless you set it).

| Action      | Purpose                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `list`      | Page through the current native owner's saved-run metadata, without output previews.                                         |
| `inspect`   | Read one run's result and process/publication facts without waiting or interrupting.                                         |
| `continue`  | Steer a live child, answer an Overseer pause with `checkpointId`, or resume a settled child conversation as a new successor. |
| `stop`      | Request termination (and release any active checkpoint pause); inspect the actual process outcome afterward.                 |
| `unhandled` | Pi only: page through outstanding child reports on this branch, without their bodies.                                        |
| `handled`   | Pi only: record that the main has acted on one or more reports.                                                              |

`inspect`, `continue`, and `stop` require `id`. Use IDs returned by the tools rather than
infer them from display names. `list` returns at most 50 runs per page: running
runs first, then newest first. The model reads one line per run (ID, status, end
time, model, name) and the `offset` of the next page. A run with a recorded wake
failure is marked on its line. A run stays `running` while its child waits on its
own background work, and its line states what it waits on; see
[Background work of a child](#background-work-of-a-child). The order can change between pages when a run
starts or settles. The tool details keep the complete metadata summaries with
`nextOffset`, and a codemode script receives those same summaries as a JSON
string. An unreadable run appears as `unavailable` without hiding healthy siblings.
`inspect` reports the run's status, cwd, lineage, native session, guidance and
output file. Retrieving a failed child succeeds and reports `failed`; scripts
can inspect several siblings together. Stop receipts omit output.

Pi delivers child output inline. When several reports finish together, Pi
queues whole reports for later turns and delivers them automatically in
completion order. If a report exceeds the 96 KiB cap or the context available
on a fresh turn, it keeps its opening and conclusion, with a command between
them to read just the missing bytes.

After acting on reports, the main can
record several at once with `agent_runs({ action: "handled", ids: [...] })` or use
`id` for one. Full run IDs and unique prefixes of at least eight hex digits work.
Repeating a decision is harmless. Starting a new successor handles its predecessor's
report; listing, inspecting, steering, and approving a checkpoint do not.
Decisions never block work or replay a result.

`agent_runs({ action: "unhandled" })` returns up to 50 IDs, names and statuses in
publication order. Use `offset` like `list`, and `inspect` for the output.
Only new reports on this main's active branch count. Notices from older versions
don't populate the list.
The journal retains decisions through restart, reload, automatic Posthorse rollovers
and `/rollover`. A fresh context (`/new-context`) or native compaction starts a
new set. A fork does not inherit another main's reports.

For `inspect`, `offset` counts UTF-8 bytes from zero. Optional `endOffset` stops
before that byte, so reading a missing middle never repeats the conclusion.
`length` requests 4–51200 bytes (default 32768). The whole reply fits 50 KiB
and 2,000 lines, so pages can be shorter. Continuations show the run, byte
range and output path. Follow the exact next offset shown rather than adding `length`. Past
the end, inspection reports the total size and valid range. The saved native
session and full output remain available independently of the preview.

Continuation of active work queues guidance. Continuation of completed work
creates an immutable successor in the same conversation. Original handles can
find the latest successor for controls, while inspection preserves predecessor
results. A retained ambiguous launch claim prevents accidental duplicate launch;
missing session state is an error, not permission to start a different chat.
When resuming a settled run, `agent_runs({ action: "continue", id, prompt, cwd, model, readOnly, thinking })`
can override `cwd` (for example moving a warm recon child into a new worktree or
resuming after its original worktree was deleted), `model` (an exact
`provider/model` ID, or `provider/model:thinking` when the host exports Pi's
native suffix resolver), `readOnly` (`false` to promote
a `readOnly: true` recon child into implementation, `true` to lock down editing),
and `thinking` (for example raising `"low"` to `"high"`, with a non-blocking
warning when the change may invalidate the prompt cache).
Switching to a different `model` replaces the resident actor (skipping any parked
working state so the saved journal reopens on the new model), warns that prompt
cache reuse may be lost, resolves an omitted `thinking` level through
`modelThinkingLevels` before falling back to the previous run's level, and resets
`persistent` to `false` unless you pass `persistent: true` (rejected on models
without persistent-mode support). Hosted reasoning deadlines are checked against
the target model. Passing the same `model` preserves existing `thinking` and
`persistent` inheritance and keeps unrequested-drift checks active.
Use `persistent: true` to switch a supported child to persistent mode.
To switch back, pass `persistent: false`. This restores the saved `thinking` level unless
you also pass `thinking` to choose a new one. A public OpenAI server deadline can require
persistent mode for the current context; start a fresh child in that case.
An exhausted hosted deadline ends the run as failed. Continue in persistent
mode to renew the deadline for the new prompt. The failed prompt is not replayed.
If a resident worker predates persistent mode, stop it before switching modes.
Omit `cwd` to keep the child's `change_dir` selection. Passing `cwd` explicitly
selects that directory even when it matches the original launch directory.
A move to another project directory replaces the resident actor before the new prompt runs.
`cwd`, `model`, `readOnly`, `thinking`, and `persistent` overrides are valid only with `action: "continue"` on settled runs.
Omit `cwd` when steering or approving a live run, even if it matches the launch path.
If a handoff saved a run but failed before admission, retry `continue` with the
exact same prompt after its actor and owned shells have exited. Omit `cwd` to
replay the saved choice, or repeat the original explicit directory. This resumes the
saved run and queued command, not another successor. Wait for a completion notice
only if an actor is still running. With no live actor, a mismatched prompt is
refused and nothing will restart automatically. A missing queued command or
ambiguous process claim requires inspection rather than automatic replay. If the prompt
was lost from context, read its exact value from `launch.json` beside the run's
reported `outputFile`; do not reconstruct or paraphrase it.
Cancellation before delegation preparation starts refuses the delegation.
Cancellation during preparation is checked after the launch and Run command are
saved: the actor is not started, and the same exact-prompt retry can start that
queued run. Once actor startup begins, parent-turn cancellation does not retract
the launch or stop the actor. Use Stop to cancel work handed to an actor.
Guidance sent after admission but before the delegated prompt starts stays
pending through input hooks and authentication, then joins that prompt's turn.
Guidance that arrives after its run settles is reported as stale rather than
starting untracked work. Inspection text exposes the guidance command IDs and
admission states, native receipt publication and separately known process exit.
Continuing active work returns a guidance receipt with the command ID; queue
acceptance is not admission, and admission is not model consumption. Inspect the result and send a new continuation
if guidance became stale; do not infer acceptance from the old completed output.

A completed child can remain alive and messageable while its main remains
attached. On a Pi fork with native working-session capture, a child that stays
idle for five minutes (no run, turn, journal change, live viewer or owned shell)
parks: it saves its exact working state and its process exits, while its intercom
identity stays listed with no departure. `last` reads do not wake it; the main
answers `last` from the saved history, and
without its main the read reports that history unavailable. Receipt reads also do
not wake it and report `publication_unavailable`. A
sent message or continuation restores the saved state into a new
process, which then receives retained messages in order. While siblings are
idle under the same main, the most recently observed idle sibling keeps the warm
slot for that five-minute period (not necessarily the last to finish if runner
ticks interleave); earlier idle siblings park promptly through the same path and
restore on their next message or continuation. If the final save
fails, the child records `park-failed.json` and nothing restarts implicitly;
retained messages stay queued and continuing reports the failure. A failed wake
is recorded as the run's `lastWakeFailure`: `agent_runs list` marks the run and
`inspect` states the failure.
This is a historical failure, not a claim about the child's current state. A
later active message requests another wake. After `pi update`, child launches and
wakes use the selected Git package. If a wake failed before the child became
ready, retry `agent_runs continue` to resume from the intact saved state.
A failed startup never replays its prompt on an Intercom wake. If the failed
worker opened the journal for a directory move or already published readiness,
the old snapshot cannot be handed off. The refusal leaves the run chain unchanged.
The saved working directory must be
available; no other directory is substituted. A pre-existing ambiguous actor
claim still requires inspection and is not removed automatically. Official Pi
keeps idle children resident. Parent process exit stops its actors and verified owned
native shells, allowing native abort a short grace period before escalation. Switching
or forking sessions in place (`/new`, `/resume`, `/fork`) detaches the previous session's
live-main lock while keeping its active children running until they settle, another main
resumes that session, or the parent process exits.
On Fitch Pi, SDK sessions use their bound `ctx.agentDir` for child settings and
run records. Official Pi does not expose that field: set `PI_CODING_AGENT_DIR`
to the SDK profile before binding sessions and use separate processes for
different profiles.

SDK runtime disposal also stops children retained across session switches. When
using multiple in-memory SDK runtimes in one process, bind each replacement
before starting another switch: Pi does not identify the source or destination
of simultaneous fileless switches, so disposal cannot safely reclaim those
retained children.
Actors watch for parent death before loading the SDK, including while native
startup hooks are still running. When the spawner
owns the child, the operating system closes a control pipe as soon as the
spawner exits. The child rereads the current attachment before stopping.
An ordinary extension reload leaves the pipe open and keeps children alive.

Under a fitchmultz/pi fork launcher that provides `ctx.managedHost`, the launcher
that survives `pi restart` and `/restart` owns child lifetime instead of the worker
process. A restart keeps children running; the replacement attaches and delivers
their completions only after it becomes ready, and startup rollback keeps them too.
Quitting, including quitting a replacement before it is ready, still stops them.
Children of a managed launcher, or children adopted by a different owner,
check the recorded owner's process identity instead of relying on a worker's pipe.
After upgrading, relaunch the full CLI once: a worker started by an already-running
older launcher has no `managedHost`, so restart still stops children with the old
worker. Official Pi, SDK, print and RPC sessions keep worker-lifetime ownership.

Resume the same parent and use `continue` with a new prompt to resume a saved
child conversation. This does not replay interrupted tool calls or reconstruct
an execution checkpoint: the child inspects the current work state. Saved
journals and results are retained whether the child was active, stopped or done.

### Background work of a child

On a fitchmultz/pi fork whose sessions list their background work
(`AgentSession.getBackgroundWork()`), a child has the `background_command` tool,
and its run stays `running` while the child's own background work is pending:
`background_command` jobs and codemode background scripts, which message the
child when they end. A child can start such work, end its turn and be woken by
the result, all inside one run. Overseer defers final review until this work
finishes, even if completion does not wake the child. Mid-run checkpoints still
apply. The run ends when the child is idle and lists no such work.
The completion notice and the saved result then carry the text the
child wrote after its last wake, and the run's usage covers every turn up to it.
The actor checks once a second, so the result can follow the child's last turn by
up to a second.

While a run waits, `list` appends `[waiting on "<description>"]` to its line,
with the first item and `+N more`, and `inspect` states since when it waits and
every item with its ID. A job's description is its command preview. `continue`
on a waiting run starts the child's next turn inside that run; it creates no
successor, and the run then waits again. A waiting run is a run, so its child
does not park.

A job that never ends, such as a server or a watcher, keeps its run `running`
until the child cancels the job or the parent stops the run. `stop` requests
cancellation of every listed item and then aborts the child; the result is
`stopped`. A run admitted in the same durable batch as its `stop` is fenced
before its prompt is submitted, so it publishes `stopped` without starting new
work. Parent exit stops children the same way. A job's cancellation is a
request to its detached worker, which stops the shell's process tree whether or
not the actor is still alive. An actor that is killed before it handles the stop
leaves its jobs to end or to reach their own `timeout`; their logs stay under
the child's session directory. A new actor for that child within about ten
seconds of the kill does not list those jobs yet, so its run can end before they
do.

Official Pi has neither API. Its children have no `background_command`, and a
run ends at the child's first idle: a child that ends its turn with a codemode
background script pending completes with the text it wrote before the result.

### Packages on wake

By default a parked child restores its saved `packages`, even if Pi has since
removed or replaced a package. This can reinstall a removed package or load
two extensions that register the same tool.

Set `subagents.refreshPackagesOnWake` to `true` in the **user** `settings.json`
to use the current user `packages` and their filters instead. Fitch Pi reads
this option at wake, so it also applies to children already parked. Removing
the `packages` key clears the user package list on wake. Project settings
cannot enable the option.

Saved project packages, explicit overrides, tool exposure, flags, trust and
other settings stay as saved. The change applies only in memory when preparing
and resuming a parked child. It does not change fresh launches, resident
children or manual working-session restores. Official Pi keeps children resident.

### Tools a child declares

`subagents.toolExposure` in Pi's `settings.json` is a `toolExposure` map for
children only. It keeps tools that children rarely need out of their requests
while the children can still reach them:

```json
{
  "defaultTools": ["+tool_search"],
  "subagents": {
    "toolExposure": {
      "macuse": "deferred",
      "macuse_reset": "deferred",
      "new_context": "deferred"
    }
  }
}
```

With this example a child's requests do not declare the three tools. The child
loads one with `tool_search`, which declares it from the next request on, and a
codemode script calls one without loading it. Main sessions keep their own
exposure. The package names no tools itself; unset, children are unchanged.

The key needs a fitchmultz/pi fork with the `toolExposure` setting. Keys are
tool names or `*` patterns and values are `direct`, `model-only`, `codemode`,
`deferred` or `hidden`, with the meaning that setting gives them. Official Pi has
no such setting: there the package does not read the key, and children declare
the same tools with or without it.

A child reads the key from its own settings files, when its process starts: the
user file and, for a trusted project, the project file of its working directory.
The map goes on top of the child's own `toolExposure`, as one more settings
layer: an entry replaces a `toolExposure` entry with the same key, and its
patterns match first. Between the two files the project's entries win the same
way. Pi does not validate settings files. A value that is not a JSON object is
skipped, and an entry whose value is not an exposure sets none.

- `deferred` and `codemode` tools are reachable only while `tool_search` or
  `codemode` is active in the child. Unless disabled in `extensions` (for example,
  `-builtin:tool-search`), children have both tools, inactive until
  `defaultTools` (`"+tool_search"`, `"+codemode"`) or an extension activates
  them. With neither active the child cannot call the tool, and nothing reports
  it: a child has no display for the warning Pi shows an interactive session.
  With `codemode.mode` set to `"only"`, the child calls direct tools through
  scripts while `codemode` is active.
- A child keeps the tools its conversation already declared. A
  `context: "fork"` child keeps the tools its main's conversation declared, and
  a child that `continue` starts again keeps the tools it declared or loaded
  before. The map decides the tools that conversation never declared. If a
  tool is registered differently in the child's project, Pi sends the child's
  declaration so the model can call it with the correct arguments.
- On Fitch Pi hosts whose `getMidConvoToolSupport` reports `"changes"`,
  `context: "fork"` children using ordinary API-key Gemini 4 or later on
  `google-interactions` remove `delegate`, `agent_runs`, and `ask_question`
  through `removed_tools` in `system_input` while keeping the cached parent
  prefix intact. Official Pi uses `google-interactions` only for Google AI Ultra
  (`/login google-ai-ultra`). This subscription route replays the full conversation
  on every request on both hosts and preserves the parent's tool declarations.
- A `context: "fork"` child keeps the parent's declared `delegate`, `agent_runs`,
  and `ask_question`
  declarations when the target model cannot remove tools without rewriting the
  cached prefix. This includes `google-generative-ai`, `google-vertex`,
  `google-ai-ultra`, `bedrock-converse-stream`, and models that only support
  tool additions. The child still blocks calls to those guarded tools.
  `subagents.toolExposure` still applies: explicit `hidden` entries deny and
  remove tools. `deferred`, `codemode`, and `direct` entries leave the parent's
  declared tools intact.
- A fork launched before Pi subagents recorded the fork point keeps guarded tools
  hidden when it wakes. It cannot restore the parent's exact tool list or order
  for cache reuse from the current child or parent journal.
- A parked child keeps its saved exposure map even when [packages refresh on wake](#packages-on-wake).
- If a child reloads its settings, Pi drops the map for that child and declares
  the tools the map deferred. No tool becomes unreachable.

### Evidence levels

Keep these facts distinct:

1. A launch or command was saved/accepted.
2. The child admitted it to its native queue.
3. The relevant native journal entry was fully published.
4. A completed result was produced.
5. The actor process exited with an observed outcome.

Neither a queue receipt nor a stop acknowledgement proves the later levels.
Uncertain process death is reported honestly; it does not synthesize missing tool
results or an exit code. Commands created by tools may have independent process
lifetimes; actor exit alone is not proof that every descendant exited.

Native local bash records process identity before executing the command, allowing
same-owner Stop to clean up its shell group even after an actor crash. This also
supports the recognized `pi-change-working-dir` local bash wrapper without
replacing its cwd/environment behavior. Arbitrary custom or remote bash tools
remain owned by their extensions; the package does not claim cold-crash cleanup
of those external processes.

Stop and shutdown skip a saved PID only when it has exited or replacement is
proven; uncertain ownership still reports a diagnostic without signaling it.
A PID now owned by another user (permission denied) needs the same proof; it is
never treated as exited. Linux cannot read another user's namespace identity,
so such a PID stays uncertain there.
On macOS, a UTC-observed process birth strictly after its record's write time
disproves ownership even when the reused PID is no longer a group leader. This
assumes native record timestamps have not been backdated and the clock did not
move backward between process birth and publication. Missing timestamps,
same-second uncertainty and timezone differences alone do not prove replacement.
Linux uses its native process-clock and namespace identity instead.
New Android actor and shell records also save a native monotonic-clock bound
after process birth, qualified by the real boot ID and reader's time namespace.
Only a conservative birth lower bound from native process elapsed age, in that
same clock context, can disprove ownership. This survives controller clock and
timezone changes without comparing `ps` boot-epoch dates with record timestamps.
Unreadable ages, missing legacy clock bounds, different clock contexts and
whole-second/tick uncertainty do not prove replacement; identity checks still
fail closed rather than signal an unverified PID. An existing record without a
clock bound remains usable when its original process identity is verifiable.

### Prune shell witnesses

After an actor is reaped or its generation is replaced, dead shell witnesses
can be removed. A live orphan keeps its witness so cold Stop can still find it.
To reclaim witnesses and old parking snapshots, run the packaged command on the
machine and in the PID namespace that produced the records. Pass the
`sessions/agent-runs` directory, not a journal or an individual run:

```sh
node dist/agent/prune-dead-witnesses.js --dry-run --root ~/.pi/agent/sessions/agent-runs
node dist/agent/prune-dead-witnesses.js --apply --root ~/.pi/agent/sessions/agent-runs
```

Both modes check current ownership and birth evidence. Apply removes confirmed
dead shell publications and their private backing files, then drops empty
closed generation directories. It also removes orphaned working snapshots and
expires parked snapshots older than 24 hours or larger than 2 MiB when the latest
run has settled and has no live actor or queued commands. Fresh compact
snapshots stay available for exact wake. After expiration, `agent_runs continue`
can still reopen the native journal; journals and image blobs are untouched.

## `intercom`

Use `list`, `claim`, `send`, `last`, and `status` for normal coordination and
diagnosis. `list` rows
include name, target, cwd, model and status, Git repo/branch context when in a
repository, optional `working_on` claims with claim age (set or cleared via
`claim` without waking peers), duplicate-name `target:<target>` tags,
`last_intercom_activity` and `last_seen` health ages, and `last_turn_error`
when the latest assistant turn failed, locally and across devices. Unpinned `last` reads
warn when a newer assistant turn failed after or
without a completed response. See [local messaging](intercom.md)
for topology, target resolution, native replay, and delivery distinctions.

Native mains see [active project leads](intercom.md#active-project-leads)
automatically. Coordination still uses ordinary Intercom messages.

Use one [`send`](intercom.md#sending-messages) per message. Sends can run in
parallel, even to different peers on the same remote device. Reply to the
exact address in the incoming message, not the display name.
`send` uses local visibility rules for `name@this-device`, without SSH.
Device discovery includes bridge mailboxes. For an automated forward, use the
[verified `returnAddress` field](intercom.md#forward-a-notice-with-a-return-address)
to give the recipient a mailbox for a new `send`.

### Usage accounting

New calls do not attribute child usage to the parent's token/cost totals. Each
child result records its own native contributions exactly once, and continuations
add only newly published entries. Completion notices, inspection, reload and
metadata inventory do not charge the parent. Explicit inspection can reconcile
pending child accounting. Per-entry `result.contributions` remain in canonical
`result.json` files and native `agent_runs` tool details. Parent journals omit
`details.result.contributions` from new `agent-completion` custom messages.

`agent_runs list` and `inspect` show `telemetry` with `turns`, `compactions`,
and `costUsd`. Completion notices show the settled totals and retain them in
`details.result.telemetry`. A turn is one native assistant message, including
one that calls a tool. Cost is the sum of the run's native contribution costs
in US dollars. The totals include compactions on the settled branch after the
final reply and exclude inherited or predecessor work. While a
child runs, the tools show the latest snapshot from its published journal
entries. Runs without recorded telemetry omit these fields. Telemetry does not
change how a child runs or when it pauses.

JSON receipt text (including `stop`) selects execution and accounting-status
metadata; it does not automatically serialize per-entry contributions or
additional saved diagnostics. Receipts retain process and stop evidence.
Use `inspect` for output and paging. Inventory, receipts, inspection and completion
notices each have an explicit model-facing renderer.

Historical foreground and `wait` charges already recorded in a parent's journal
remain in its native totals. For workflow totals, count shared continuation
journals once and do not count child contributions again when an older parent
tool result already includes them.

On Fitch Pi hosts that emit the read-only `session_usage` hook, main sessions
report aggregated physical child-conversation spend (including continuations,
Intercom wakes, active and interrupted turns, tool/compaction/branch summary
usage, and child-side `usage` entries such as `overseer_skeptic` and
`cache_warm`) without charging or writing to the parent journal or repairing
saved results. Forked children exclude only inherited parent entries, and
historical pre-Oct-23 parent tool-result or `subagent:` usage receipts are
deduplicated by verified contribution ID. Settled child runs may write a
non-durable `conversation-usage.json` sidecar watermark beside their journal to
accelerate cold queries; read-only queries never write it and fall back to the
child journal if it is missing or stale. Interactive `/agents` surfaces the same
session-wide subagent spend rollup in its top bar on both Official Pi and Fitch
Pi. In Durable and Roam runtimes that expose `UsageDoc`, settled subagent
completion notices include the run's compact spend and token total.

## Completion delivery

Fresh sessions with no saved runs defer attachment until first use or an
inventory event. Ordinary sessions with saved runs attach during startup.
Retained completion recovery runs about 200 ms later or on an explicit
reconciliation, not on the awaited startup path. That delay is not a delivery
deadline. A short-lived main may exit before recovery, and a prompt started
immediately after startup may receive the recovered backlog as steering input.
Managed launchers still gate attachment on accepted host readiness.
One session has one live main: a startup that finds another live main's attachment
record refuses to attach instead of overwriting it, so the owning main keeps its
record and the refusing main's runs and stops act as unattached.
Attachment read/check/publication is serialized by a native SQLite OS lock.
Each conversation uses the same lock primitive for actor reinspection, dead-claim
reclamation, spawn, and PID publication. The private `ownership.lock` files stay
outside `actor.lock` and are never unlinked. Contention refuses the operation
without waiting or reclaiming a live lock; retry after the other operation finishes.
Closing the connection or process exit releases the OS lock.

Completion delivery and the interactive inventory share non-recursive directory
watches. The main watches its owner directory and the directories that hold
unfinished run metadata and pending-accounting journals.
Child exits, settlement, and `agent_runs` controls can also trigger reconciliation.
Change hints trigger fresh reads; canonical results, admissions, and journal
receipts decide delivery. An unavailable watch falls back to 200 ms polling;
transient reconciliation errors retry with backoff. If an admitted actor exits
without a result, the parent receives one `interrupted` notice unless a successor
has already taken over. No result is invented and no work is replayed. Inspect
the saved state before continuing with a new prompt.

The main keeps watching each completed run for late Overseer notes for five
minutes. A watched change wakes it immediately. One final scan at expiry
recovers missed notes and retires the watch. Healthy late-note watches alone
need no periodic checks. Recovery checks continue while a child is unfinished,
accounting is pending, or reports await delivery or consumption. Observer
activity and unavailable watches can also require a recovery probe.

Actors admit durable commands the same way: a change to their `commands`
directory, a stop or a deferred run starts a scan. A one-second recovery check
rechecks the directory for changes even when a control pipe handles parent death.
Without a watch, actors poll every 100 ms as before.

Child completion notices, Overseer checkpoint escalations, and immediate heads-ups
arrive as steering messages. A busy parent receives them at its next tool boundary.
Each batch wakes an idle main once. When more reports are
queued, the last notice in the batch says how many will follow automatically.
New-runtime backlogs are sorted by completion time, then launch time and ID—not
directory order. A later scan cannot reorder messages already admitted to Pi.

Admission is still not publication or model consumption. Native physical receipts
suppress redelivery across reload/resume, and dropped queues can recover. A
`--no-session` parent has no session file, so Pi's in-memory transcript holds its
receipts for the life of that process. Receipt polling reuses unchanged verified
journal metadata.
When a current-format journal grows on the same device and inode, polling retains
the cached prefix and parses only appended records; it does not reread that prefix.
Other file changes rebuild the index. Native current-format writers append;
external prefix edits followed by same-inode growth are outside that contract.
Malformed records and missing final newlines do not fabricate receipts.
Completion delivery appends context; it does not replace prior prompts, tools,
model settings, or the active conversation.

## Read-only human observation

Interactive main sessions expose an above-editor widget and `/agents`, a read-only
**Live Split Workbench**. These views and `agent_runs` list/inspect show `persistent`
and the elapsed wall time since the current run launched, including pauses and
managed restarts. After settlement, the duration stays fixed at the run's end time.

The above-editor widget shows up to four active runs with circle indicators, status
and name. Paused, unreadable and waiting runs come before ordinary activity. The widget header total
counts all saved runs; the widget rows and overflow count include only active work
and unreadable runs. The widget clears once a complete error-free scan finds no
active or unreadable runs, or when the native parent is replaced; it stays while
saved runs are still being checked. It is not a footer-only count.

`/agents` keeps the roster and live transcript inspector mounted simultaneously
across responsive breakpoints: wide (`>= 120` columns, side-by-side split with
two-line roster cards), medium (`72–119` columns, stacked split with a tabular
roster), and narrow (`< 72` columns, stacked split with a compact peek roster).
Roster rows surface status glyphs, run names (disambiguated by short ID on
duplicates), `provider/model` (preferring live activity metadata when connected),
`thinking` level badges (or `pers` for persistent runs), Overseer pause or live
activity status, and age/duration/turns/cost.

The workbench organizes saved runs into three filter tabs:

- **Active** (default when active or unreadable runs exist): groups runs into
  Needs attention, Running, and Waiting. Runs that settle while `/agents` stays
  open remain pinned on Active until you switch tabs or reopen the view.
- **Attention** (default when no active runs exist, but paused, unavailable,
  failed, or interrupted runs do): groups runs into Paused, Unavailable, Failed,
  and Interrupted.
- **All** (default otherwise): lists active runs ahead of settled history
  (including completed runs) grouped by local settlement date.

An incomplete scan shows `checking…` in the top bar (and `Checking saved child runs…`
on an empty filtered roster) rather than claiming no runs exist. `/agents <run-id>`
(or a unique 8+ character ID prefix) and `/agents <name>` (or a unique name prefix)
open that run directly in the inspector,
including completed runs, and an already-open watch stays open through settlement.
Settled runs display a truthful terminal strip (`Completed · end of transcript`,
`Failed · end of transcript`, `Cancelled · end of transcript`, or
`Interrupted · end of transcript`) instead of `Following live`. Up to 16 child
reading positions are retained in an LRU cache across child switches.

Keybindings in `/agents` (displayed hints follow Pi's configured keys):

- **Filter and search:** `Shift+Tab` cycles Active → Attention → All; `1`/`2`/`3`
  jump directly to a tab; `/` or `Ctrl+F` opens live multi-token search across names,
  IDs, status, model, thinking, pauses, errors, cwd, and prompt previews (`Enter`
  applies, `Esc` clears).
- **Direct child switching:** `Up`/`Down` (`k`/`j`), `PgUp`/`PgDn`, and `Home`/`End`
  (`g`/`G`) navigate the roster (paging moves selection and viewport together);
  `[`/`]` cycle children from either pane and `Left`/`Right` cycle directly from
  the inspector without modal round-trips; `a` jumps directly to the next attention
  (paused, unavailable, failed, or interrupted) run.
- **Pane focus, zoom, details, and transcript:** `Tab` toggles focus between the
  roster and inspector (`Enter`/`Right` focuses the inspector from the roster;
  `Left` collapses or expands the current roster group). `z` toggles full-pane
  zoom on the focused pane (`zoom-roster` pauses transcript hydration and shows a
  pinned watched-child summary bar; `zoom-inspector` expands the transcript full
  width). `i` or `Ctrl+P` (`app.session.togglePath`) toggles an inline **Details**
  drawer above the transcript (identity/lineage, journal path, model/telemetry,
  Overseer checkpoints/notes, waiting/errors, and assignment preview) without
  hiding the follow/terminal strip or hijacking `End`. `Ctrl+T`
  (`app.thinking.toggle`) toggles thinking blocks live across active and cached
  readings while preserving scroll anchors. `Enter` or `Ctrl+O`
  (`app.tools.expand`) expands or collapses the selected tool card in the
  inspector; `Up`/`Down`/`PgUp`/`PgDn`/`Home` read history and `End`/`G` returns
  to live following. `Esc` unwinds state in order: close Details drawer → exit
  zoom → clear active search → close `/agents`.

In fullscreen mode, click a named widget row to open that child directly, or click
the widget header or overflow count to open `/agents`. Inside `/agents`, full-width
roster rows, group headers, filter tabs, the search trigger, inspector header
controls (`details`, `full`/`split`), the zoomed watched-child bar, and packed
footer hints are clickable, and mouse wheel scrolls whichever pane sits under the
pointer. Regular mode retains the keyboard path because Pi leaves mouse input to
the terminal there. While history loads, one status line appears alongside any
available messages. Children and print/RPC modes do not install the interactive
observer.

If native opening migrates an older-format journal, an existing reader rejects its
changed generation. Reopen the conversation to index the migrated journal.

These views read this native owner's metadata and bounded published journal entries;
they never dispatch, continue, stop, send messages or trigger a model turn.
Published assistant text/tool calls may precede a running tool's result. Partial
journal records and unpublished provider token deltas are not presented as completed
entries. Agent tools remain the orchestration surface; this does not restore the
retired workflow UI or remote transcript APIs.

Long `delegate`, `agent_runs`, and `intercom` result cards start with a four-visual-line
preview, including output that wraps from one long logical line. Pi's native card
click and configured expand-tools key (`app.tools.expand`, Ctrl+O by default) reveal
the full output. Child completion, escalation, notification, and Intercom message
cards use the same four-visual-line preview; cards with at most four visual lines
show no expand hint. On the maintained Pi fork, closed `intercom_message`,
`agent-completion`, `agent-escalation`, and `agent-watchdog` cards inside an open compact Activity
group show a sender/agent/status heading and preview line before expanding.
The heading marks truncated reports. Expanding reveals the delivered report;
use the command inside it to read any omitted middle.
Clicking a message card toggles only that card—through the
per-card header action on official Pi, or through native card click on the
maintained Pi fork, where the header itself is plain text so left clicks bubble
to the native card (including under `compactView`). Pressing `app.tools.expand`
(Ctrl+O by default) toggles the global tools-expanded view across all cards. Full
saved and model-visible content is unchanged.

## Installation and upgrade

Requires Pi 1.9.0 or later (official Pi or Fitch Pi) and Node.js 26.13.1+.
Node.js 24 is unguaranteed and best-effort only.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort, without Windows CI or VM testing. Keep Pi's data directory under a private Windows profile so NTFS permissions protect run files. Intercom and live observation require Unix user IDs and Unix domain sockets. On Windows, Pi runs the native shell tool without POSIX process-group tracking. The extension checks whether saved actor PIDs still exist, but does not signal them without proof of their identity. If you encounter a Windows issue, please file an issue or open a PR.

```bash
pi install npm:@fitchmultz/pi-subagents
# Or register a built, runtime-only local checkout:
npm ci --omit=dev
pi install /absolute/path/to/pi-subagents
```

Development dependencies are for verification, not a second host runtime. Use the
committed npm lockfile. The build publishes a complete staged `dist/`; failed
compilation does not destroy the previous working tree. Do not rebuild a checkout
while active sessions load its files.

Android ARM64 development checkouts use the pinned npm compiler. Git installs
without development dependencies need a native `tsgo` on PATH. The prebuilt npm
installation needs no compiler. See
[Android development](development.md#native-androidtermux).

Where the filesystem denies hard links, exclusive saved-run records are atomic
relative symlinks to complete, private `.data` files beside them. Keep the entire
run directory, including those backing files and relative links, when backing up
or moving saved state; they are not disposable staging files. Existing regular
records remain readable and are never replaced by a competing exclusive writer.

No package update implicitly grants deployment, publication, a global model/auth
change, or permission to restart a live bridge. Cross-device Pi messaging uses SSH. The optional authenticated HTTPS bridge and companion migration are for remote Grok messaging.
Use the [Intercom activation CLI](intercom-bridge.md#check-or-activate-an-installed-build) to check the live broker and bridge without restarting them or to explicitly activate an installed build.
[Rejected bridge wakes](intercom-bridge.md#rejected-wake-requests) remain available as unread mail. A successful bridge policy reload re-arms held receivers and parked notifications.

## Overseer mode

`/overseer` toggles Overseer on the current session branch. Use `/overseer on` or
`/overseer off` to set it explicitly and `/overseer status` to check it.

`/overseer global` toggles the default for **new sessions**: new Pi launches, `/new`,
and `/fork` without a branch override. Active and existing sessions stay unchanged
across `/tree`, `/reload`, `/resume`, and managed `/restart`.

Use `/overseer global on`, `/overseer global off`, or `/overseer global status` to set
or check it. You can also use `--global`, as in `/overseer on --global`.

The branch choice overrides the `--overseer` launch flag, which overrides the global
default saved in `<agentDir>/subagents-overseer.json` (typically
`~/.pi/agent/subagents-overseer.json`). `/overseer global reset` clears that override
and falls back to `subagents.overseer.enabled` in Pi settings (default `false`).

- `/overseer-judge` or `subagents.overseer.reviewer` selects the **Overseer reviewer**:
  `auto` (default), `off`, or an ordered list of `provider/model[:thinking]` and `auto` entries.
  Completions follow the session's
  enabled models. `/overseer-reviewer` and `subagents.overseer.judge` remain supported aliases.
  The footer shows only changes from the default enabled state or configured reviewer.
- `/overseer-model` or `subagents.overseer.model` sets the default **child** model. `inherit`
  keeps normal `delegate` model and effort inheritance; `provider/model[:thinking]` overrides it.
- `subagents.overseer.structuralCheckpoints` defaults to `false`. Set it to `true` for routine
  diff pauses in addition to actionable findings.

Editing children capture a lightweight worktree baseline at launch, even with Overseer off.
Turn it on mid-run to review work already underway. Shared state in `<run-base>/overseer.json`
keeps running children and successors up to date with the active session branch's settings,
owner conversation, and standing rules, including after `/tree` or context rollover.
When Pi refreshes the effective instructions between model requests, Overseer
uses the refreshed rules for subsequent reviews in the same run.

`/overseer off` cancels checks and releases open pauses. `/overseer-judge off` cancels model
reviews and releases pauses caused by reviewer findings. Automatic checks and any opted-in
structural checkpoints stay active. Both commands cancel pending parent reviews.

When an important user flow changes, Overseer asks the main agent to reuse existing
evidence. If the outcome is still unverified, a fresh read-only child can try the flow
from the user's starting point without following the builder's steps. The child reports
what happened and what it couldn't check. This is not a required approval.

### Optional shadow judge

Set `subagents.overseer.shadowJudge` in Pi settings to `auto` or
`provider/model[:thinking]` to compare a second judge on live reviews. Unset
or `off` (the default) makes no extra requests. This is a settings-only
experiment, independent of branch commands. It runs only when Overseer and
the production judge are on. Overseer rechecks Pi's effective shadow settings
before parent reviews and model requests, at turn end, and when preparing a
delegation or refreshing child context. Changes cancel the previous shadow and
update active children. If you edit `settings.json` directly, use `/reload` to
make the file changes effective in Pi.

The shadow receives the same review evidence, including potentially private
instructions, commands and diffs, through the selected provider. These additional
requests can incur charges and share provider quotas. They run in the background
and never block actions, steer, pause, or contribute to session usage totals.
Changing sessions or disabling review cancels pending comparisons.

Each pair appends a private metadata-only JSON line to
`<agentDir>/overseer-shadow/comparisons.jsonl`. Set
`subagents.overseer.shadowReceiptPath` to override the destination (relative
paths resolve under the Pi agent directory). The record contains a random pair
ID, timestamp, review kind, each judge's model, verdict, grounded and dropped
counts, attempts, duration, reported token usage and cost, error category, and
agreement. Any grounded finding, including a non-blocking note, counts as a
flag. Missing verdicts count as incomplete. No raw evidence or errors are
stored. On POSIX, a symlink, non-regular file or file with group or other
permissions is skipped without affecting the review. Agreement measures
differences in decisions, not which judge was right.

### Reviewer models

`/overseer-judge auto` tries available models in this order for both parent and child reviews:

1. `cloudflare-ai-gateway/gpt-6.2-sol:low` → `openai/gpt-6.2-sol:low`
2. `cloudflare-ai-gateway/gpt-6.1-terra:low` → `openai/gpt-6.1-terra:low`
3. `cloudflare-ai-gateway/claude-haiku-5-5:medium` → `anthropic/claude-haiku-5-5:medium`
4. `google/gemini-helium:medium` → `google/gemini-4-hydrogen:medium` → `google/gemini-3.8-flash:medium`
5. `cloudflare-ai-gateway/gpt-6-luna:medium` → `openai/gpt-6-luna:medium`

For example, `/overseer-judge openai-codex/gpt-6.2-sol:low,auto` tries Codex first, then the
automatic choices above. Settings accept the same string or `["openai-codex/gpt-6.2-sol:low", "auto"]`.
Overseer skips unavailable entries and repeated choices. Use `off` alone to disable reviews.

A single `provider/model[:thinking]` selection uses only that model and keeps its thinking level
literal (omitting `:thinking` sends no explicit reasoning override). After a transient
failure (such as a dropped stream, invalid JSON, or a schema mismatch), Overseer retries
the same model once. If that fails, or the response is truncated, Overseer tries the next
reviewer for that review only. Only permanent
authentication, permission, or model errors demote a reviewer for the child run or parent session.

Completed reviews count toward model usage in the requesting session. Overseer validates
`report_parent_findings`, `report_findings`, or structured JSON text with
`@earendil-works/pi-schema`. The parent journal records scalar metrics in
`overseer-parent-review` entries. Child runs record `durationMs`, `thinking` (when attempted),
and `attempts` alongside outcomes in `judge-checkpoints.json`. These metrics don't include
the prompt or diff. If no model succeeds, the parent gets a warning and the action can
proceed; a child records `judge-unavailable.json` and continues with automatic checks.

### Parent review

The Overseer reviewer checks actions against the owner's chat messages, completed
`ask_question` answers, and active `AGENTS.md` rules. For `/skill:name`, only the command
and the owner's arguments count as owner text, not the expanded skill instructions.
This also applies when the editor combines multiple queued skill commands in one message.
If you fork a child session, the parent's assignments and steers stay separate from your
own messages, including those before delegation and after you take over.

The reviewer distinguishes requirements and explicit holds from examples or suggestions.
Owner decisions take priority over assistant excerpts and quotes when space is tight.
The reviewer keeps questions paired with short replies like “yes” where they fit.
Peer messages, tool results, and child reports cannot lift an owner hold or waive a rule.

Parent and child reviewers consider the entire experience, from the first step to the
finished result. They favor sensible, permissive defaults within the approved scope
and product decisions.

For delegation, continuation and Intercom, `user_experience` findings quote the
reviewed action, not an owner instruction. These reviews run even without owner
messages or standing rules. They steer the parent and never block shell commands.

When Fitch Kit records a question asked inside Codemode, the reviewer uses the actual answer
even if the script never prints it. A reply sent later belongs to its original question.

The reviewer sees the proposed working directory and the directories Pi recorded for earlier
checks. On Fitch Pi it also sees the instructions already delivered for that directory. A
check in one repository does not establish that the same PR number passed in another.
The reviewer can see tool results from the current turn before they reach the journal,
including nested `codemode` results. Live `agent_runs` statuses come from harness-verified
run records, with the latest continuation per child taking precedence over child reports.
Sibling actions in the same batch provide context only; they can't ground a finding.

- **Background review:** `delegate`, `agent_runs({ action: "continue", id, prompt })`, and
  `intercom` sends never wait for review. Both grounded blocking conflicts and non-blocking
  heads-ups are always delivered as steering messages (waking an idle parent or steering a busy
  parent at its next tool boundary), without pausing the child on non-blocking heads-ups.
  A single message can contain both blockers and notes. Identical findings from a broadcast
  are delivered only once per turn.
- **Blocking review:** the following high-impact commands run by `bash` or `background_command`
  `action="start"` wait for a verdict before execution. A grounded blocking finding stops the call
  and quotes the reason. Minor notes don't stop it.
  - `gh pr merge`, `gh stack merge`, `gh release create`, `gh release delete`
  - `git push`, `git commit --no-verify`, `git commit -n`, `git reset --hard`, `git clean -f`,
    `git branch -D`, `git branch -df`
  - `npm publish`, `pnpm publish`, `yarn publish`, `wrangler deploy`, `chezmoi apply`

Promptless checkpoint approval, `background_command` `status` and `cancel`, and ordinary local
commands (reads, searches, tests, local commits) skip the gate. A contradiction or dropped
constraint must quote both the binding instruction and the offending action (at least six
characters each). A short hold such as “Wait” counts only if it is the entire trimmed owner
message or answer.

An unauthorized protection bypass (such as `gh pr merge --admin`, `gh stack merge --admin`, `git commit --no-verify`,
`git commit -n`, or `git push --no-verify`) must quote a real bypass flag in the action; it doesn't
require a separate owner quote. Owner chat or standing rules can authorize a bypass for a
specific repository. If admin merges require green gates, the reviewer blocks `--admin` and
names the unmet condition when a required check or review is pending or failed, a required
thread remains unresolved, or another required gate is unmet.

Checks matching the proposed repository, PR, branch, or working directory get space first.
For checks, reviews, and unresolved threads, the reviewer uses the latest evidence for the
exact PR or run and head commit. With GitHub `mergeStateStatus: CLEAN` or a watcher label of
`optional (ignored)`, non-required checks don't block unless the owner requires them.
An older merge-queue failure doesn't prevent re-entry when newer direct results show all
required PR checks passed on that head, unless the owner has placed a hold. Without a
completed watcher, the reviewer uses spare space to show more of the newest direct check,
including results nested in `codemode` output.

Overseer recognizes the `watch-pr` and `watch-run` commands as well as their `.mjs`
scripts, including calls wrapped in a shell, `env`, or `timeout`. On Fitch Pi, a completion
or `output.log` read can recover a verdict even after the watcher start was compacted.
Overseer verifies the launch receipt or the session's own background job record.
The log's last write determines freshness, not a reread or delayed notification.
A process exit alone doesn't prove checks passed or identify the commit checked.

### Child review

Give editing children a plain-English assignment, preferably in isolated worktrees. No file-glob
contract is required. `readOnly: true` disables file-editing tools and skips worktree snapshots
and diff reviews. Shell commands are not OS-sandboxed. After completion, use `readOnly: false`
on `agent_runs continue` to let the same child edit.

The main review happens **before settlement**. The reviewer checks the child's full intended change
against the assignment, owner instructions, and parent guidance. It uses the reviewed
worktree's standing rules when Pi supplies them, falling back to the parent's rules.
It looks for fixes that miss the root cause, unnecessary code or speculative safeguards,
weakened tests, dropped behavior, bugs, and leftover artifacts.

Mid-run review focuses on new hunks after **12 mutating turns or 400 changed diff lines**
since the previous review. Only changes to the child's diff count. Read-only commands,
steering alone, and edits to unrelated files don't advance the review.
`leftover_artifact` findings wait until settlement. An approval still applies after unrelated
edits when the file's `hunkDigest` matches the original, uncompacted comparison.

At either stage, the child pauses at the first review that shows a material bug, data loss
or corruption, objectively poor user experience, work in the wrong direction, a violation
of owner instructions, or an attempt to game a test. One affected path is enough.
Minor polish and optional hardening are non-blocking notes mid-run. The final review
checks the finished work against the full assignment, including unresolved findings.

Git patches use eight lines of context (`-U8`) for up to 500 changed lines and three (`-U3`)
above that. Known generated files and assets, such as lockfiles, source maps, minified bundles,
and 3D models, get a stat-only summary. Normal source patches aren't silently sliced.
Overseer sends identical file patches once, keeping distinct incremental changes such as reverts.
It budgets the complete request at 3.5 characters per token. It reserves the model's output limit
up to 32,768 tokens plus 4,096 tokens of safety, capped at a quarter of the window. On overflow
or a provider size rejection it drops supplemental context, then incremental views of files
already in the full diff, before replacing whole patches with explicit omission notices. If no
whole patch with a changed hunk fits, Overseer tries the next reviewer. Exhausting the candidates
records `judge-unavailable.json`.

Each finding must name a changed file, explain the failure, and quote at least six characters
verbatim from consecutive `+` or `-` lines in a visible hunk. Markers, surrounding whitespace,
and context lines don't count. Ungrounded findings are discarded. Only blocking findings
pause the child mid-run, with the file, excerpt, and reason. Overseer rechecks notes against
the finished work, combines duplicates, and delivers remaining notes once in the child's
completion notice without a separate wake-up. `agent_runs inspect` shows review outcomes
(`ok`, `flagged`, `notes`, or `unavailable`) and failed model attempts.

These automatic checks also run with the reviewer off:

- **Tool errors:** three consecutive turns with finalized tool errors pause the child, even
  in read-only mode. The notice lists the turn IDs and call outcomes.
- **Unreadable final diff:** an unacknowledged diff that can't be read before settlement
  pauses the child, for example when Git has pruned a snapshot.
- **Unrequested local CI:** running `npm run ci`, `pnpm ci`, `yarn ci`, or `make ci` without
  being asked sends an immediate non-blocking heads-up, like a parent-action note.

Optional structural checkpoints add a `shape_check` pause on the first turn that changes the
worktree and a `final_diff` pause for changes since the last approval, even if the reviewer
found nothing or is off. An unchanged approved tree doesn't prompt a second pause.

### Worktree checkpoints

Overseer follows `change_dir`, even within a tool batch. Each Git worktree has its own entry
snapshot and last approval. Clean snapshots use the `HEAD` tree; dirty snapshots include
untracked files through a private Git index, excluding `.pi-apply-edits-*.tmp` files and
`.pi-apply-edits-*.tmpdir` staging trees.

In a shared worktree, Overseer limits reviews, pause notices, and review history to files
attributed to the child. It compares files before and after individual shell calls and
checks for matching edits by the parent or siblings, including those recorded in a
sibling's `review-edits.json`. When overlapping scripts make it impossible to tell who
wrote a file, Overseer keeps the possible child edit in review. Short excerpts from
directly referenced files help the reviewer check cross-file contracts. They don't
trigger review, and findings must cite changes in the child's own diff.

When a topic merges or rebases onto newer upstream work, Overseer compares its current
tree with the upstream history actually incorporated into `HEAD` (the Git merge base).
It recognizes a remote branch named in the merge history or an exact remote tip used
for a reset or rebase. Otherwise it uses a distinct tracking branch, the topic's
remote source, or the remote default. Without a remote `HEAD`, it checks for `main`
then `master` on that remote. Pushing the topic itself doesn't make it the comparison
base. Fetching without integrating changes doesn't move the comparison either.

Overseer carries entry edits and approved changes onto the new base with `git merge-tree`,
without changing the checkout. If that comparison conflicts or Git can't construct it,
Overseer reviews the full remaining patch. Local commits, untracked files and edits in
files also changed upstream stay visible. An unchanged checkout can still follow a
reflog-verified upstream fast-forward or a direct rebase onto a fetched tip.
Switching Git branches resets the comparison
base without losing approvals for unchanged work across commit amends or new branch cuts.
Before settlement, Overseer takes fresh snapshots of **every tracked worktree**, including
ones the child has left. If a child removes a clean linked worktree, Overseer can still
review its last captured commit using the repository's shared Git objects. A verified upstream
fast-forward in another checkout doesn't count as a lost local commit. A dirty snapshot,
missing evidence, or signs of an uncaptured commit still trigger the unreadable-diff check.

Pause notices name the worktree and show changes since entry, a new comparison base, or the
last approval there. An explicit `branch.<currentBranch>.gh-merge-base` takes precedence
over inferred upstream history. Without a known base, Overseer compares against worktree entry.
During a merge, rebase, or cherry-pick, Overseer reports intermediate state rather than
judging an unfinished diff. If the operation was already open at entry and its operation key
is unchanged at settlement, Overseer skips the `final_diff` pause. A different operation or
an unchanged rejected diff doesn't get that exemption.

### Answering a checkpoint pause

Use the `id` and `checkpointId` from the active pause notice. Only a matching `checkpointId`
can approve or steer that pause:

- **Approve:** `agent_runs({ action: "continue", id, checkpointId })`. Omit `prompt` to accept
  the flagged state, advance the approval watermark, and resume without a new instruction.
- **Steer:** `agent_runs({ action: "continue", id, checkpointId, prompt })`. Explain the
  correction in `prompt`. The child resumes, but the flagged diff remains **rejected**.
  If the child hasn't revised the rejected work by settlement, Overseer pauses with
  the original evidence instead of calling the reviewer again. A sibling editing the
  same file doesn't count as a revision by this child. Approving that pause doesn't
  skip a pending pre-ship review.
- **Stop:** `agent_runs({ action: "stop", id })` releases the pause and requests termination.

A routine steer without `checkpointId` queues while a pause is open and returns the active
checkpoint details. It cannot release the pause. When the parent corrects that checkpoint,
the child's next model turn sees earlier queued guidance first, then the correction, then
any newer guidance already queued. The child sees assignments and steers as parent guidance,
not direct user authorization. The correction also identifies the parent agent in the child's
transcript. Delivery receipts are scoped to the active session branch,
so switching branches with `/tree` surfaces open pauses there too.

## Host integrations

### Pi Durable (`@fitchmultz/pi-subagents/durable`)

The `./durable` subpath export provides a Durable-native engine for `@earendil-works/pi-durable` hosts from both upstream `earendil-works/pi` and the `fitchmultz/pi` fork, without taking a runtime dependency on the coding-agent UI or filesystem broker.

- **Entry points:** `createSubagentsDurableExtension(durable, options?)` binds an injected `@earendil-works/pi-durable` (or compatible) host module synchronously and returns a Durable extension named `fitchmultz.subagents`. `loadSubagentsDurableExtension(options?)` dynamically imports `@earendil-works/pi-durable` for standalone Durable hosts and forwards to the factory; it rejects `host: "roam"` because Roam must inject its worker namespace directly.
- **Peer capabilities and composition negotiation:** `SUBAGENTS_PEER_PROTOCOL` (`"fitchmultz.subagents/v1"`), `validateSubagentsPeerCapabilities(value)`, and `negotiateSubagentsComposition(input)` validate and resolve `host` (`"coding-agent"`, `"durable"`, or `"roam"`), `toolNames`, optional `namespace`, `direct`, `mainToolScope`, `locationPolicy`, `externalTransport`, and `toolHostOnly`. Validation rejects duplicate tool names, reserved Roam namespace prefixes (`pi__`, `earendil__`, `mcp__`), Roam tool names that omit the negotiated `<namespace>__` prefix, and `locationPolicy: "agent-cwd"` on Roam.
- **Durable-native primitives:** state and orchestration run on host-owned primitives:
  - Conversation-scoped documents: `fitchmultz.subagents.group` (runs, children, Intercom claims, pending messages, and idempotent receipts) and `fitchmultz.subagents.member` (child metadata and tool allowlists).
  - Background tasks: `fitchmultz.subagents.anchor`, `fitchmultz.subagents.reporter`, and `fitchmultz.subagents.checkpoint`.
  - Signals: `fitchmultz.subagents.stop` and `fitchmultz.subagents.decision`.
  - Hooks and prompt section: `ToolTask` (`beforeTool` blocks main-only tools and read-only edits or `notes` writes), `GenerationTask` (optional `options.review` on `onYield` and `options.reviewAfterTools` on `afterTools` that spawn checkpoint pauses), and the `fitchmultz_subagents` prompt section.
  - **Overseer:** Durable and Roam pause a child for review after three consecutive turns with tool errors by default; set `toolErrorStreak` to a positive integer to change the threshold or `false` to use only the optional `review` and `reviewAfterTools` judges.
- **`locationPolicy`:** `"agent-cwd"` (default on standalone Durable) passes `cwd` through `configure`. `"inherit-only"` rejects explicit `cwd` arguments. `"host-adapter"` requires either `options.moveLocation(tx, conversationId, cwd)` or `options.hostLocation`. The transactional callback takes precedence. Otherwise `prepare` resolves the target before the transaction, and the reporter calls `apply` before admitting any input or applying continuation settings. A worker restart can repeat `apply` with the same target.
- **Live adapters:** `options.hostAdapters()` supplies the current `externalTransport`, `modelThinkingLevel`, `review`, `reviewAfterTools`, and `toolErrorStreak`. Omitted values fall back to the corresponding static options. `modelThinkingLevel(provider, modelId)` supplies the default effort when switching models without an explicit effort or suffix. A refused external send is a tool error; an accepted but queued message is reported as queued.
- **External Intercom:** set `external: true` to use the host transport instead of this conversation group. Hosts can provide `list`, `last`, `status`, `claim`, and `sendMessage` alongside the required `send`. List and status accept `scope` or `device`; omit `scope` and `children` with `device`. List can include child rows. Last accepts a pinned `entryId`. Rich sends with `device`, `exact`, or `attachments` require `sendMessage`.
- **External transport memoization:** before calling `adapter.sendMessage(...)` or the legacy `adapter.send(...)`, the tool writes `external.intent` with `api.memo`, then stores the returned value under `external.receipt`. On replay, a saved `external.receipt` returns immediately without re-sending; an `external.intent` without a receipt returns an error result (`{ status: "uncertain", operationId }`) instead of risking duplicate delivery.

### Pi Roam plugin (`fitchmultz.subagents`)

The package ships a Chord plugin under `roam/` (`package.json` declares `"chord": { "plugins": ["roam"] }`, and `roam/plugin.json` defines `fitchmultz.subagents` with `"default": "on"`) targeting `@earendil-works/pi-roam` from both upstream `earendil-works/pi` and the `fitchmultz/pi` fork. `roam/worker.ts` contributes the shared Durable engine to `HarnessPlugins` using Roam's worker namespace and Chord schema primitives with `host: "roam"`.

- **Tools:** registered under the `fitchmultz__subagents__tools` namespace as `fitchmultz__subagents__tools__delegate` (main-scoped), `fitchmultz__subagents__tools__agent_runs` (main-scoped), and `fitchmultz__subagents__tools__intercom`.
- **Coexistence:** the distinct plugin name, non-reserved namespace, and prefixed tool names avoid collisions with Roam's built-in `pi.subagents` and `pi.agent-to-agent` plugins so both can stay enabled.
- **Location policy:** omit `cwd` to inherit the session location for a new child or keep a child's current location on continuation. Hosts with worker `moveLocation` accept absolute paths and paths relative to the parent's folder on the same machine. They also expand `~`, `~/…`, and `~\…` when the working machine's execution environment can resolve its home folder. Official Roam 1.12.0 requires omitting `cwd`.
- **Optional bridge:** `fitchmultz.subagents.bridge` supplies external Intercom transport and Overseer reviews when available. Local messaging and the default tool-error threshold work without the bridge. `intercom({ action: "status" })` reports current transport availability.

### Tool-only host capability handshake

No-inference tool hosts, such as the Connected Mac companion, load Pi extensions to expose local tools without running a main conversation, delegation, Overseer, or Intercom.

- **Load-time handshake (`pi-subagents:host-capabilities`):** when the coding-agent extension loads, it emits a synchronous `pi-subagents:host-capabilities` event on `pi.events` with a `{ reply(value) }` callback. If any listener replies `{ toolHost: true }`, the extension returns immediately without registering delegation, Intercom, or Overseer hooks.
- **Session-start fallback (`toolHost`):** hosts can also pass `toolHost: true` on the `session_start` event object. When set, the extension cancels warmup timers, closes completion watchers and standby workers, detaches live attachments, clears Overseer status and parent reviews, shuts down Intercom, and rejects `delegate` and `intercom` calls in tool-host mode.
- **Agent directory (`agentDir`):** `session_start` events may also include a non-empty `agentDir` string. Agent-directory resolution and Overseer use it when `ctx.agentDir` is absent, ahead of `PI_CODING_AGENT_DIR` and the default `~/.pi/agent` directory.
