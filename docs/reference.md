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
Omitted cwd inherits the invoking session's effective directory. Omitted model
uses the parent's model. A supplied model must be available; there is no hidden
alternate-model retry catalog.

`thinking` accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
It overrides the thinking level for this child only, with an omitted model or a
literal model ID on both hosts. Without an explicit level or suffix, the same
model inherits the parent's level. A different model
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
`persistent` defaults to false, even when forking a persistent parent.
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
work or ends its turn, and the completion notice resumes it. In interactive Pi,
the launch card shows the child's name and a preview of the assignment. Expand it
to read the full assignment, model, thinking level (or persistent mode), fresh or
forked context, and launch directory. The display can shorten model and directory
labels; agents still receive the run ID and complete launch details.

Aborting a parent reply with Escape does not stop already-launched children; use
`stop` for one run. Switching or forking sessions in place (`/new`, `/resume`,
`/fork`) detaches the previous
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
for a turn boundary if the main is busy. A completion takes priority.
Each check-in lists all active children, their elapsed time, available turn counts,
and whether they are starting, running, or waiting on background work.
It starts a fresh three-minute interval for each child shown. Successful `agent_runs`
actions reset only the affected child or the runs on the returned `list` page.
The timer stops when no children remain or the main detaches. Reattaching starts
fresh deadlines for unfinished children. No polling or separate timer is needed.

For running children, check-ins, `agent_runs inspect`, and `/agents` show the
current activity and its duration when available, such as `thinking 1m 12s`,
`tool: bash 45s`, or `retrying 18s` (including during preflight credential-command
recovery and extended provider retries).
Inspection also shows the last turn's age and up to three recent tool outcomes.
The `Output file:` line appears once the file exists or the run has a result.

The `pi-subagents:children-count` event reports `{ activeCount }` for live children
and includes `stalledCount` when one or more are retrying after a confirmed model
transport timeout without having resumed progress. The stall remains visible
through native and extended retries until the child makes progress or settles,
even if a later attempt fails with a different error. The count updates even if
the active count stays the same. Check-in timing is unchanged.

Only a main may delegate. Children cannot bypass the restriction through a hidden
tool or programmatic invocation of `delegate` or `agent_runs`.
Main Antigravity (`agy`) sessions receive `delegate` and `agent_runs` alongside
`intercom` over the bundled MCP server, with runs owned by `agy-<conversationId>`
and completions delivered through the same `agentapi` wake and hook
queue path as inbound Intercom messages.
On macOS, the adapter watches the control socket's parent directory while
waiting to reclaim the socket. It also retries in case a change is missed.

## `agent_runs`

Saved runs belong to the main session that launched them (`sessionId` on Pi or
`agy-<conversationId>` on Antigravity), not its cwd,
project, display name, or a different session forked from its history.
Live guidance keeps the child's active `model`, `readOnly`, `thinking`, `persistent`, and
`cwd`. A settled continuation inherits these choices unless you override them (switching `model` resets `persistent` to `false` unless you set it).

| Action      | Purpose                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| `list`      | Page through the current native owner's saved-run metadata, without output previews.  |
| `inspect`   | Read one run's result and process/publication facts without waiting or interrupting.  |
| `continue`  | Steer a live child or resume a settled child conversation as a new successor.         |
| `stop`      | Request termination; inspect the actual process outcome afterward.                    |
| `unhandled` | Pi only: page through outstanding child reports on this branch, without their bodies. |
| `handled`   | Pi only: record that the main has acted on one or more reports.                       |

`inspect`, `continue`, and `stop` require `id`. Use IDs returned by the tools rather than
infer them from display names. `list` returns at most 50 runs per page: running
runs first, then newest first. The model reads one line per run (ID, status, end
time, model, name) and the `offset` of the next page. A run with a recorded wake
failure is marked on its line. On the active branch, a run whose published report
still awaits review is marked `[unhandled]` on its `list` line and in `inspect`
headers (including continuation pages), and tool details and codemode summaries
include `handled` (`false` until reviewed or continued, `true` afterward). A run
stays `running` while its child waits on its
own background work, and its line states what it waits on; see
[Background work of a child](#background-work-of-a-child). The order can change between pages when a run
starts or settles. The tool details keep the complete metadata summaries with
`nextOffset`, and a codemode script receives those same summaries as a JSON
string. An unreadable run appears as `unavailable` without hiding healthy siblings.
`inspect` reports the run's status, cwd, lineage, native session, guidance and
output file. Retrieving a failed child succeeds and reports `failed`; scripts
can inspect several siblings together. Stop receipts omit output.

The child's final reply is its report. Pi delivers it inline automatically,
even if the child sent Intercom updates. When several reports finish together,
Pi queues whole reports for later turns and delivers them in completion order.
If a report exceeds the 96 KiB cap or the context available on a fresh turn,
it keeps its opening and conclusion, with a command between them to read just
the missing bytes.

Escape does not start a new turn to recover a cleared child report. The saved
report joins the next turn started by a prompt or another notification. On
official Pi, if Escape lands during an asynchronous end-of-turn hook, the
host cannot tell which reports were removed. A cleared report can arrive in
a follow-up turn instead of the first request after Escape.

In the coding agent and the shared Durable and Roam integration, a finished
reply survives later turns within the same assignment that only receive
sibling updates and end silently. New requests, new work, Stop, and errors
still govern the outcome. Usage includes the later turns.

After acting on reports, the main can
record several at once with `agent_runs({ action: "handled", ids: [...] })` or use
`id` for one. Full run IDs and unique prefixes of at least eight hex digits work.
In interactive Pi, a successful acknowledgement is a single line, such as
`Handled 2 child reports.` The tool still returns the IDs and decision details.
Repeating a decision is harmless. Starting a new successor handles its predecessor's
report. Listing, inspecting, or steering leaves the report unhandled.
Decisions never block work or replay a result.

`agent_runs({ action: "unhandled" })` returns up to 50 IDs, names, and statuses in
publication order, including completed runs whose reports still await review. Use
`offset` like `list`, and `inspect` for the output.
Pi's `list` shows `[delivery pending]` when it can verify that a saved result's completion notice is not yet in the parent session journal.
Only new reports on this main's active branch count. Notices from older versions
don't populate the list.
The journal retains decisions through restart, reload, automatic Posthorse rollovers
and `/rollover`. A fresh context (`/new-context`) or native compaction starts a
new set. An automatic native threshold compaction includes reports and their decisions
in that new set only if the reports are retained for their first model request.
A fork does not inherit another main's reports.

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
Cancellation before the Run command is published prevents the actor from starting.
If preparation already saved a launch, it remains available for inspection without a
queued command. Once the command is published, parent-turn cancellation does not
retract the launch or stop the actor. Use Stop to cancel work handed to an actor.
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

### Assignment recovery

Child runs recover transient startup and provider failures within the same run
and conversation, with no silent model or provider reassignment, hidden successor,
or replay of completed work.

- **Preflight stored key command:** Before submitting the assignment, if the
  selected provider uses a stored API-key command (`!command` in `auth.json`)
  and that command fails to return a credential, the child retries the command
  on Pi's native retry backoff while reporting `retrying` activity. Once the
  command succeeds, the child runs the original assignment once and admits any
  guidance sent while waiting. This applies only to a transient lookup failure
  on the selected stored command; missing credentials, non-command credentials,
  providers that ignore stored credentials, and terminal provider authentication
  errors still fail immediately.
- **Extended provider retries:** When a child hits a retryable provider error
  after exhausting Pi's ordinary `maxRetries` budget, it keeps retrying on Pi's
  retry schedule while reporting `retrying` in both `agent_runs` and `/agents`.
  Subsequent requests omit only the failed error entry from model context,
  keeping the original assignment, raw journal, and completed tool results intact.
- **Opt-out, Stop, and terminal errors:** Disabling retries (`retry.enabled: false`
  or `maxRetries: 0`) opts out of both preflight and extended retries. Terminal
  provider errors (such as authentication failures), context overflows, and
  exhausted persistent deadlines fail without retrying. Guidance queues during
  Pi's own retry backoff and can be delivered at the next request without
  shortening that delay or resetting Pi's retry budget. Guidance preempts extended
  retry so Pi handles the new input directly.
  Stopping the run aborts preflight or retry backoff cleanly and settles the run
  as `stopped`.
- **Missing final replies:** With neither a visible final reply nor a preserved
  report, the run settles as `failed` with `No final reply.` while retaining
  saved output and journaled work. Tool calls, empty or invisible text, and
  thinking-only replies do not count as final replies.

### Background work of a child

On a fitchmultz/pi fork whose sessions list their background work
(`AgentSession.getBackgroundWork()`), a child has the `background_command` tool,
and its run stays `running` while the child's own background work is pending:
`background_command` jobs and codemode background scripts, which message the
child when they end. A child can start such work, end its turn and be woken by
the result, all inside one run. The run ends when the child is idle and lists no
such work.
The completion notice and the saved result then carry the text the
child wrote after its last wake, and the run's usage covers every turn up to it.
The actor checks once a second, so the result can follow the child's last turn by
up to a second.

While a run waits, `list` appends `[waiting on "<description>"]` to its line,
with the first item and `+N more`, and `inspect` states since when it waits and
every item with its ID. A job's description is its command preview. `continue`
on a waiting run starts the child's next turn inside that run; it creates no
successor, and the run then waits again. When a background completion wakes
the child, the waiting label clears when foreground work starts. If Pi rejects
guidance before it starts a turn, the original assignment stays open for its
remaining work. A waiting run does not park.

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

Fitch Pi children rely on the built-in `background_command` to recover detached
jobs after restart. An extension that registers the same tool name conflicts in
children instead of replacing the built-in.

Official Pi has neither API. Its children have no built-in `background_command`,
and a run ends at the child's first idle: a child that ends its turn with a
codemode background script pending completes with the text it wrote before the
result.

### Child run lifecycle events

Extensions loaded in the child can subscribe to `pi.events.on("pi-subagents:run-lifecycle", handler)`.
Events have `version: 1`, the native `sessionId`, the delegated `childRunId`, the
conversation's `rootId`, the parent session ID as `owner`, an optional `predecessor`
run ID, and `at` (Unix milliseconds).

- `kind: "bind"` is emitted when the child acquires a delegated run, after native
  `session_start` and before submitting the prompt. It does not imply a native
  foreground run started.
- `kind: "wait"` means the child is idle with background work still pending.
  `kind: "resume"` means a native foreground turn actually began after that wait.
  These can repeat within one delegated run. Fitch Pi reports waits at the
  existing background-work checks.
- `kind: "release"` ends the association. Its `reason` is `completed`, `stopped`,
  or `failed`. A waiting run can release without resuming. Forced process exits
  can leave a bind without a release.

These synchronous, best-effort events carry metadata only. They are not journaled
or replayed. Use the saved run and native journal for durable facts.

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
On Android, a valid saved boot ID that differs from the current kernel boot ID
disproves ownership without inspecting the PID. Android actor and shell records
save a native monotonic-clock bound after process birth when available. Within
the same boot and time namespace, a conservative birth lower bound from native
process elapsed age can also disprove ownership. Neither check uses wall time.
Missing or malformed boot IDs, a time namespace mismatch alone, unreadable ages,
and whole-second/tick uncertainty do not prove replacement. Identity checks
still fail closed rather than signal an unverified PID. A legacy record without
a clock bound remains usable when its original process identity is verifiable.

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
when the latest assistant turn failed, locally and across devices.
With `device: "all"`, native Pi publishes progress as devices respond. By
default the final result stays in configured order and includes each outcome.
When any matching peer will do, pass `firstMatch: true` to stop after a
matching device responds. Results show full `ID@device` targets to use with
`exact: true` and identify any devices skipped.
Claude Code and Codex MCP return that final result using the running hub's
`listTimeoutMs` per device. The host can impose a shorter timeout. See
[MCP results and timeouts](intercom.md#mcp-results-and-timeouts) for supported
protocol versions, structured receipts, and host settings.
With `scope: "project"`, peers on the same execution machine can match by
checkout path or project ID. Across machines and devices they match by
normalized Git origin. See [Intercom discovery](intercom.md#discovery-and-groups)
for when Git information refreshes.

Native mains see [active project leads](intercom.md#active-project-leads)
automatically. Coordination still uses ordinary Intercom messages.

Use one [`send`](intercom.md#sending-messages) per message. `send` and `last`
accept an array in `to` and return per-target outcomes in Pi's `details.results`
or MCP's `structuredContent.results` when available.
Before UI confirmation, `send` resolves and pins all recipients (including a
single target on a remote device) so dispatch never silently retargets another
session, and distinguishes confirmed failures from uncertain deliveries.
Use the `recipient` ID from an accepted send when available to match replies
to a send made by alias. To send again to that peer or reply to an incoming
message, use its full address with `exact: true`. `last` reads without waking
the peer; a first read can use `name@device`. To continue, pass the returned
`recipient` with `exact: true`, the same `entryId`, and `nextOffset` as `offset`.
A read without `entryId` reports a failed latest turn even if there is no
completed response.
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
affect child execution. Invalid required usage leaves the last valid live
snapshot in place and does not make the run's settled accounting verified.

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
usage, and child-side `usage` entries such as `cache_warm`) without charging or writing to the parent journal or repairing
saved results. Forked children exclude only inherited parent entries, and
historical pre-Oct-23 parent tool-result or `subagent:` usage receipts are
deduplicated by verified contribution ID. Settled child runs may write a
non-durable `conversation-usage.json` sidecar watermark beside their journal to
accelerate cold queries; read-only queries never write it and fall back to the
child journal if it is missing or stale. The runner extends cumulative totals
from the validated journal suffix while it remains resident. `/agents` activity
refreshes may reuse unchanged run directory listings, but still check journals
for new usage and replacements. Explicit usage and recovery scans relist
directories. Interactive `/agents` surfaces the same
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

Completion delivery and `/agents` share change detection. On macOS, when the
installed Pi host provides Chord's native watcher, it watches the main's run
directory for membership changes and directly tracks paths needed for active runs
and pending accounting, including journals stored elsewhere. Without that
watcher, as on current Official Pi builds, asynchronous file metadata checks
follow those paths while they are relevant. Neither macOS backend polls settled
history run by run. Linux and other platforms use `fs.watch` on the main's run
directory and the directories containing relevant files.

Change hints trigger fresh reads; saved results, admissions, and journal
receipts decide delivery. Child exits, settlement, and `agent_runs` controls
can also trigger reconciliation. A named launch refreshes membership without
rereading settled siblings. Ambiguous hints, replacement of the main's run
directory, or re-arming its watch can still require a full reconciliation. If a
watch is unavailable, completion falls back to polling at 200 ms intervals;
transient reconciliation errors retry with backoff. If an admitted actor exits
without a result, the parent receives one `interrupted` notice unless a successor
has already taken over. No result is invented and no work is replayed. Inspect
the saved state before continuing with a new prompt.

Recovery checks continue while a child is unfinished,
accounting is pending, or reports await delivery or consumption. Observer
activity and unavailable watches can also require a recovery probe. `/agents`
and the standalone viewer hydrate history in batches from the same membership
snapshot, yielding for input between batches instead of waiting for a recovery
timer. New hints still apply as they arrive. Hydration and sibling activity do
not pause watch or stalled-child recovery.

Actors admit durable commands the same way: a change to their `commands`
directory, a stop or a deferred run starts a scan. A one-second recovery check
rechecks the directory for changes even when a control pipe handles parent death.
Without a watch, actors poll every 100 ms as before.
Scans list admission receipts in one pass. Unchanged, already validated commands
do not need another payload read or an individual regular receipt lookup. A
replacement actor still validates retained command bodies, including their IDs,
but leaves commands with matching receipts out of its pending queue. Receipt
files and command bodies stay on disk as evidence.

Child completion notices arrive as steering messages. At the end of a continuing turn, a saved
result is eligible for the next model request even if the filesystem hint hasn't arrived. Pi
keeps its steering order and mode, and reports that exceed the current delivery budget wait
for a later request.
Each batch wakes an idle main once. When more reports are
queued, the last notice in the batch says how many will follow automatically.
Result notice headers end with `For review.` (and include `Reply unavailable.` if
the saved output file cannot be read), and published reports remain marked
`[unhandled]` in `list`, `inspect`, and `unhandled` until reviewed or continued,
even when the child exited cleanly.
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
and the elapsed wall time since the current run launched, including managed restarts.
After settlement, the duration stays fixed at the run's end time.

The above-editor strip shows the live count and up to four children, with waiting
children first. In fullscreen, click the heading to open `/agents` or a child
to inspect its run directly. The strip clears when a complete scan finds no live
work, even when earlier runs failed or were interrupted. If the scan is incomplete
or saved data cannot be read, it qualifies the count rather than claiming all
children are idle. Historical outcomes and read errors are available in `/agents`.

`/agents` keeps the roster and live transcript inspector mounted simultaneously
across responsive breakpoints: wide (`>= 120` columns, side-by-side split with
two-line roster cards), medium (`72–119` columns, stacked split with a tabular
roster), and narrow (`< 72` columns, stacked split with a compact peek roster).
Roster rows show run names, status, model, thinking level (or persistent mode),
live activity, and age, turns, and cost as space permits. Duplicate names can
include a short ID. Model names prefer live information when connected, and
Fireworks names omit their resource paths. Details retains the full model and
run IDs. Where space permits, the header labels cumulative child spend and tokens
`All runs:`. These totals
include the session's saved child history regardless of the selected tab or search.

The workbench organizes saved runs into three filter tabs:

- **Active** (default when a child is live): counts running and waiting children.
  Runs that settle while `/agents` stays open remain pinned under Finished until
  you switch tabs or reopen the view. A previously live run that becomes unreadable
  remains visible as Unavailable while pinned, without counting as active or finished.
- **Issues**: groups unavailable, failed, and interrupted runs. A failed or
  interrupted attempt leaves Issues once a continuation in its saved lineage
  completes successfully; pending, failed, or cancelled retries do not clear it.
- **All** (default when no child is live): lists live runs first, then settled
  history grouped by local date, with unavailable runs in their own group.

An incomplete scan shows `checking…` in the top bar (and `Checking saved child runs…`
on an empty filtered roster) rather than claiming no runs exist. The workbench
opens while history loads and selects live work as soon as it finds it, unless
you already chose a run or filter. `/agents <run-id>`
(or a unique 8+ character ID prefix) and `/agents <name>` (or a unique name prefix)
open that run directly in the inspector,
including completed runs, and an already-open watch stays open through settlement.
Continued attempts share a conversation journal. The newer attempt includes earlier
conversation context; an older attempt stays in All with its own outcome and ends at
its saved terminal reply, or at the last published activity before the next attempt
if no exact terminal entry was saved. A verified journal prefix captured when the
continuation was saved lets the viewer stop reading there without scanning future
activity. All identifies older failures with a successful retry.
Settled runs display a truthful terminal strip (`Completed · end of transcript`,
`Failed · end of transcript`, `Cancelled · end of transcript`, or
`Interrupted · end of transcript`) instead of `Following live`. Up to 16 child
reading positions are retained in an LRU cache across child switches.

Both live and saved readings show consecutive tool calls as individual rows
immediately under an open **Activity** group, with each tool's output folded
until you click the row or press `Enter` or `Ctrl+O` (`app.tools.expand`). You
can still collapse or reopen an **Activity** group the same way. Group headings
show how many calls are running or failed; conversation text stays visible
outside the groups. In the agent directory's `settings.json`, `"compactView"`
set to `true`, `"hybrid"`, or left unset uses this open-group layout in `/agents`,
while an explicit `"compactView": false` retains full tool cards without Activity
groups. This applies to both native `/agents` (official Pi and Fitch Pi) and the
standalone viewer without changing main-session `compactView` behavior or the
saved transcript.

Keybindings in `/agents` (displayed hints follow Pi's configured keys):

- **Filter and search:** `Shift+Tab` cycles Active → Issues → All; `1`/`2`/`3`
  jump directly to a tab; `/` or `Ctrl+F` opens live multi-token search across names,
  IDs, status, model, thinking, errors, cwd, and prompt previews (`Enter`
  applies, `Esc` clears).
- **Direct child switching:** `Up`/`Down` (`k`/`j`), `PgUp`/`PgDn`, and `Home`/`End`
  (`g`/`G`) navigate the roster (paging moves selection and viewport together);
  `[`/`]` cycle children from either pane and `Left`/`Right` cycle directly from
  the inspector without modal round-trips; `a` jumps directly to the next run
  in Issues (unavailable, failed, or interrupted).
- **Pane focus, zoom, details, and transcript:** `Tab` toggles focus between the
  roster and inspector (`Enter`/`Right` focuses the inspector from the roster;
  `Left` collapses or expands the current roster group). `◉` marks keyboard
  focus in the roster or inspector; `○` marks the watched row when the roster is
  unfocused. `z` toggles full-pane
  zoom on the focused pane (`zoom-roster` pauses transcript hydration and shows a
  pinned watched-child summary bar; `zoom-inspector` expands the transcript full
  width). `i` or `Ctrl+P` (`app.session.togglePath`) toggles an inline **Details**
  drawer above the transcript (identity/lineage, journal path, model/telemetry,
  waiting/errors, and assignment preview) without
  hiding the follow/terminal strip or hijacking `End`. `Ctrl+T`
  (`app.thinking.toggle`) toggles thinking blocks live across active and cached
  readings while preserving scroll anchors. `Enter` or `Ctrl+O`
  (`app.tools.expand`) opens or closes the selected Activity group or tool card.
  `Up`/`Down` scroll and move between visible groups and calls when the view cannot
  scroll farther. `PgUp`/`PgDn`/`Home` read history, and `End`/`G` jumps
  to the latest output, resuming follow for live runs. `Esc` unwinds state in
  order: close Details drawer → exit zoom → clear active search → close `/agents`.

In fullscreen mode, click a named widget row to open that child directly, or click
the widget header or overflow count to open `/agents`. Inside `/agents`, full-width
roster rows, group headers, filter tabs, the search trigger, inspector header
controls (`details`, `full`/`split`), Activity headings, tool rows, the zoomed
watched-child bar, and footer hints are clickable. The mouse wheel scrolls
whichever pane sits under the pointer. Regular mode retains the keyboard path
because Pi leaves mouse input to the terminal there. While history loads, one
status line appears alongside any available messages. Children and print/RPC
modes do not install the interactive observer.

If native opening migrates an older-format journal, an existing reader rejects its
changed generation. Reopen the conversation to index the migrated journal.

These views read this native owner's metadata and bounded published journal entries;
they never dispatch, continue, stop, send messages or trigger a model turn.
Published assistant text/tool calls may precede a running tool's result. Partial
journal records and unpublished provider token deltas are not presented as completed
entries. Agent tools remain the orchestration surface; this does not restore the
retired workflow UI or remote transcript APIs.

In the main Pi transcript, a child completion card starts with the child's name,
outcome, and recorded turns, compactions, and spend, followed by the answer.
Small charges show as fractions of a cent, such as `0.5¢`. Expand the card to read
the delivered report. A truncated report is marked in the heading and includes
a way to read omitted output. The run ID and review instructions remain available
to agents in the original report and tool results.

Long tool results, reports, notifications, and Intercom messages generally start
with a preview of up to four displayed lines, including wrapped text. On Fitch Pi,
closed completion, watchdog, and Intercom messages in an open compact Activity
group instead show a heading and one preview line. In fullscreen mode, click a
message heading on official Pi or the card on Fitch Pi to toggle that message.
The configured expand-tools key (`app.tools.expand`, Ctrl+O by default) toggles
expansion across the main transcript. These previews leave saved and model-visible
content unchanged.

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

## Host integrations

### Pi Durable (`@fitchmultz/pi-subagents/durable`)

The `./durable` subpath export provides a Durable-native engine for `@earendil-works/pi-durable` hosts from both upstream `earendil-works/pi` and the `fitchmultz/pi` fork, without taking a runtime dependency on the coding-agent UI or filesystem broker.

In both Durable and Roam, child reports, guidance, and Intercom messages steer a busy recipient. This includes messages accepted while a child was waking or resuming. They never use the follow-up queue. If a host pauses a child for review, guidance waits for that decision, then steers the resumed work at its first eligible boundary.

Stop targets the turn the child started. If that turn finished or never started, Stop leaves later work and queued prompts alone. If the child joined a turn the host started, Stop cancels only the child’s request. It cannot retract text the model already received.

Roam connects Stop to the current session automatically. In standalone Durable, pass `harness: () => harness` to either factory, returning the `Harness` running this extension. Task IDs are local to that session. Without this binding, Stop reports an error when it needs to interrupt a live child task.

- **Entry points:** `createSubagentsDurableExtension(durable, options?)` binds an injected `@earendil-works/pi-durable` (or compatible) host module synchronously and returns a Durable extension named `fitchmultz.subagents`. `loadSubagentsDurableExtension(options?)` dynamically imports `@earendil-works/pi-durable` for standalone Durable hosts and forwards to the factory; it rejects `host: "roam"` because Roam must inject its worker namespace directly.
- **Peer capabilities and composition negotiation:** `SUBAGENTS_PEER_PROTOCOL` (`"fitchmultz.subagents/v1"`), `validateSubagentsPeerCapabilities(value)`, and `negotiateSubagentsComposition(input)` validate and resolve `host` (`"coding-agent"`, `"durable"`, or `"roam"`), `toolNames`, optional `namespace`, `direct`, `mainToolScope`, `locationPolicy`, `externalTransport`, and `toolHostOnly`. Validation rejects duplicate tool names, reserved Roam namespace prefixes (`pi__`, `earendil__`, `mcp__`), Roam tool names that omit the negotiated `<namespace>__` prefix, and `locationPolicy: "agent-cwd"` on Roam.
- **Durable-native primitives:** state and orchestration run on host-owned primitives:
  - Conversation-scoped documents: `fitchmultz.subagents.group` (runs, children, Intercom claims, pending messages, and idempotent receipts) and `fitchmultz.subagents.member` (child metadata and tool allowlists).
  - Background tasks: `fitchmultz.subagents.anchor` and `fitchmultz.subagents.reporter`. Guidance arriving during review starts `fitchmultz.subagents.review-guidance` to wait for the decision and deliver messages in order.
  - Signal: `fitchmultz.subagents.stop`.
  - Hooks and prompt section: `ToolTask` (`beforeTool` blocks main-only tools and read-only edits or `notes` writes), `GenerationTask` (`afterResponse` waits for any remaining guidance from the completed review before the next steering opportunity, and `onRetryExhausted` extends retries for active assignment-owned child generations on Fitch Pi), and the `fitchmultz_subagents` prompt section.
- **Assignment recovery and missing replies (Durable and Roam):**
  - **Extended provider retries:** Both standalone Durable and the Roam plugin register `GenerationTask.onRetryExhausted`. On Fitch Pi Durable and Fitch Pi Roam, when a retryable model error or interruption exhausts the ordinary retry budget, the hook continues retrying only for an active assignment-owned child generation (a registered child whose latest run is `running` on that conversation, matching the active native task and opened by the run's primary or secondary submission). Root conversations, stopped or settled runs, stale tasks, and host-opened generations that only include a placed child steer keep normal retry limits. Fitch Pi still honors disabled or zero retries, Stop, and terminal errors, and recovery retains the original submission and committed tool work without silent reassignment or replay. Official Pi Durable and Official Pi Roam 1.12.0 accept and ignore `onRetryExhausted`, leaving their existing retry policy unchanged.
  - **Missing or truncated final replies:** Across both Official and Fitch Durable and Roam, a child run that finishes without a complete visible final reply settles as `unanswered` (with `No final reply.` for empty, whitespace-only, invisible, thinking-only, tool-call, or missing/error/aborted entries, and `The model reached its output limit.` for `length`-truncated replies; reported with failure reason `nothing_to_answer` and Roam `outcome: "failed"`). `inspect` can still read partial text when a native answer entry exists, and the run stays in `agent_runs({ action: "unhandled" })` until marked `handled` or continued. `intercom last` behavior is unchanged.
- **`locationPolicy`:** `"agent-cwd"` (default on standalone Durable) passes `cwd` through `configure`. `"inherit-only"` rejects explicit `cwd` arguments. `"host-adapter"` requires either `options.moveLocation(tx, conversationId, cwd)` or `options.hostLocation`. The transactional callback takes precedence. Otherwise `prepare` resolves the target before the transaction, and the reporter calls `apply` before admitting any input or applying continuation settings. A worker restart can repeat `apply` with the same target.
- **Live adapters:** `options.hostAdapters()` supplies the current `externalTransport` and `modelThinkingLevel`. Omitted values fall back to the corresponding static options. `modelThinkingLevel(provider, modelId)` supplies the default effort when switching models without an explicit effort or suffix. Confirmed external send refusals report as failed, unconfirmed deliveries (`deliveryUnknown: true` or lost responses) report as uncertain without automatic server-side retry, and accepted queued messages report as queued.
- **External Intercom:** set `external: true` to use the host transport instead of this conversation group; group-local messaging, scalar `send`, and legacy receipts stay intact. Hosts can provide optional `list`, `last`, `lastBatch`, `status`, `claim`, `sendMessage`, and `sendBatch` alongside the required `send`. `list` can combine `scope` with `device` and cannot combine `children` with `device` (local lists can still include child rows); `status` accepts `scope` or `device`. `send` and `last` accept a single target string or an array of target strings, with `entryId` allowed only for a single `last` target. Rich scalar sends with `device`, `exact`, or `attachments` require `sendMessage`. Multi-target external `send` and `last` require the host's optional `sendBatch(input, context)` and `lastBatch(input, context)` methods (older hosts without them continue working for scalar calls without faking batches via repeated scalar writes): batched inputs match scalar `sendMessage`/`last` with `to: string[]` instead of `string`, omit `messageId` and `entryId`, and receive `operationId` and `conversationId` from Durable. Both batch methods return JSON `{ results: [{ to, ... }] }` in request order after deduplication, with no raw `Error` objects: each row keeps its original `to` target (and optional canonical `recipient`). In the `sendBatch` contract, each successful row requires `accepted: true` (alongside `id`, `delivered`, and optional `queued`), confirmed refusals report `accepted: false` with `reason` (or `ok: false`), and unconfirmed sends report `deliveryUnknown: true` (also accepted on scalar sends); legacy scalar `send`/`sendMessage` receipts that omit `accepted` keep their existing behavior. Each `lastBatch` row carries `ok` and the scalar page or `error` fields. The tool retains that JSON shape, keeps partial or mixed batch results per recipient instead of failing the whole call, and distinguishes uncertain deliveries from confirmed failures.
  With `external: true`, `action: "list"`, and `device: "all"`, `firstMatch: true` asks the host to stop after a device returns usable peers matching `scope` and `to`. The engine forwards `firstMatch` to `list(input, context)` and returns its JSON, including `skippedDevices` when the host stops early. Use a full peer ID (including `@device` when remote) with `exact: true` to pin an external send. To continue an external `last` read, use the returned full ID with `exact: true`, `entryId`, and `nextOffset` as `offset`. Without `exact: true`, a manual name lookup still works with or without `entryId`.
- **External transport memoization:** before calling `adapter.sendBatch(...)`, `adapter.sendMessage(...)`, or the legacy `adapter.send(...)`, the tool writes `external.intent` with `api.memo`, then stores the returned value under `external.receipt`. On replay, a saved `external.receipt` returns immediately without re-sending (preserving both legacy and batch receipts). When `external.intent` has no receipt, the tool never repeats the write with the same `operationId` or retries automatically: scalar replay returns `{ status: "uncertain", operationId, deliveryUnknown: true, guidance }`, while batch replay returns per-recipient `{ results: [{ to, deliveryUnknown: true, guidance }, ...] }` without a top-level `operationId` and with `details.status: "uncertain"`.

### Pi Roam plugin (`fitchmultz.subagents`)

The package ships a Chord plugin under `roam/` (`package.json` declares `"chord": { "plugins": ["roam"] }`, and `roam/plugin.json` defines `fitchmultz.subagents` with `"default": "on"`) targeting `@earendil-works/pi-roam` from both upstream `earendil-works/pi` and the `fitchmultz/pi` fork. `roam/worker.ts` contributes the shared Durable engine to `HarnessPlugins` using Roam's worker namespace and Chord schema primitives with `host: "roam"`.

- **Tools:** registered under the `fitchmultz__subagents__tools` namespace as `fitchmultz__subagents__tools__delegate` (main-scoped), `fitchmultz__subagents__tools__agent_runs` (main-scoped), and `fitchmultz__subagents__tools__intercom`.
- **Coexistence:** the distinct plugin name, non-reserved namespace, and prefixed tool names avoid collisions with Roam's built-in `pi.subagents` and `pi.agent-to-agent` plugins so both can stay enabled.
- **Location policy:** omit `cwd` to inherit the session location for a new child or keep a child's current location on continuation. Hosts with worker `moveLocation` accept absolute paths and paths relative to the parent's folder on the same machine. They also expand `~`, `~/…`, and `~\…` when the working machine's execution environment can resolve its home folder. Official Roam 1.12.0 requires omitting `cwd`.
- **Assignment recovery:** shares the Durable `GenerationTask.onRetryExhausted` hook and `No final reply.` settlement. On Fitch Pi Roam, active assignment-owned child generations keep retrying transient provider failures beyond the ordinary retry limit (honoring disabled or zero retries, Stop, and terminal errors); Official Roam 1.12.0 keeps its existing retry policy.
- **Optional bridge:** `fitchmultz.subagents.bridge` supplies external Intercom transport and configured model thinking levels when available. Local messaging works without the bridge, and `intercom({ action: "status" })` reports current transport availability. Bridges implementing `sendBatch` and `lastBatch` enable multi-target `external: true` `send` and `last` alongside `scope` with `device` on `list` (without `children`), while older bridges keep scalar sends and legacy receipts working.

### Tool-only host capability handshake

No-inference tool hosts, such as the Connected Mac companion, load Pi extensions to expose local tools without running a main conversation, delegation, or Intercom.

- **Load-time handshake (`pi-subagents:host-capabilities`):** when the coding-agent extension loads, it emits a synchronous `pi-subagents:host-capabilities` event on `pi.events` with a `{ reply(value) }` callback. If any listener replies `{ toolHost: true }`, the extension returns immediately without registering delegation or Intercom hooks.
- **Session-start fallback (`toolHost`):** hosts can also pass `toolHost: true` on the `session_start` event object. When set, the extension cancels warmup timers, closes completion watchers and standby workers, detaches live attachments, shuts down Intercom, and rejects `delegate` and `intercom` calls in tool-host mode.
- **Agent directory (`agentDir`):** `session_start` events may also include a non-empty `agentDir` string. Agent-directory resolution uses it when `ctx.agentDir` is absent, ahead of `PI_CODING_AGENT_DIR` and the default `~/.pi/agent` directory.
