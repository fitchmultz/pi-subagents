# Tool reference

The package registers one extension entry and three tools. There are no loader
tools, profile names, generated workflow schemas, or agent-management commands.
The installed tool schemas are authoritative for optional fields.

## `delegate`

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
Omitted cwd/model inherit the invoking session's effective selection. A supplied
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
delegate({ model: "chatgpt-rotate/gpt-6.3-astra", persistent: true, prompt: "..." });
```

Omit `thinking` and any `:thinking` suffix. The selected model must advertise
persistent mode; unsupported hosts and models reject the request before launch.
`persistent` defaults to false, even when forking a persistent parent. Overseer
defaults never enable it and skeptics keep their fixed thinking levels.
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

A child can investigate and fix an issue in one assignment. For related work,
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

`readOnly: true` disables repository file-editing tools (`edit`, `write`, `replace_text`,
`write_files`, `apply_patch`) and limits `notes` to `list`, `read`, and `search`.
Shell commands are not OS-sandboxed.

Completion notifications need a running main session. Ending a turn in a persistent
TUI, RPC or SDK session is not parent exit. A one-shot print invocation exits after
its final turn and stops any remaining children; it does not wait for their results.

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
Live guidance keeps the child's active `readOnly`, `thinking`, `persistent`, and
`cwd`. A settled continuation inherits these choices unless you override them.

| Action     | Purpose                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`     | Page through the current native owner's saved-run metadata, without output previews.                                                        |
| `inspect`  | Read one run's result and process/publication facts without waiting or interrupting.                                                        |
| `continue` | Steer a live/paused child, approve a paused overseer checkpoint (omit `prompt`), or resume a settled child conversation as a new successor. |
| `stop`     | Request termination (and release any active checkpoint pause); inspect the actual process outcome afterward.                                |

All actions except `list` require `id`. Use IDs returned by the tools rather than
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

For `inspect`, `offset` counts UTF-8 bytes from zero. `length` requests 4–262144
bytes (default 32768). The whole reply fits 50 KiB and 2,000 lines, so pages can
be shorter. Use the exact next offset shown rather than adding `length`. Past
the end, inspection reports the total size and valid range. The saved native
session and full output remain available independently of the preview.

Continuation of active work queues guidance. Continuation of completed work
creates an immutable successor in the same conversation. Original handles can
find the latest successor for controls, while inspection preserves predecessor
results. A retained ambiguous launch claim prevents accidental duplicate launch;
missing session state is an error, not permission to start a different chat.
When resuming a settled run, `agent_runs({ action: "continue", id, prompt, cwd, readOnly, thinking })`
can override `cwd` (for example moving a warm recon child into a new worktree or
resuming after its original worktree was deleted), `readOnly` (`false` to promote
a `readOnly: true` recon child into implementation, `true` to lock down editing),
and `thinking` (for example raising `"low"` to `"high"`, with a non-blocking
warning when the change may invalidate the prompt cache).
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
`cwd`, `readOnly`, `thinking`, and `persistent` overrides are valid only with `action: "continue"` on settled runs.
Omit `cwd` when steering or approving a live run, even if it matches the launch path.
If a handoff saved a run but failed before admission, retry `continue` with the
exact same prompt after its actor and owned shells have exited. Omit `cwd` to
replay the saved choice, or repeat the original explicit directory. This resumes the
saved run and queued command, not another successor. Wait for a completion notice
only if an actor is still running. With no live actor, a mismatched prompt is
refused and nothing will restart automatically. A missing queued command or
ambiguous process claim requires inspection rather than automatic replay. If the prompt
was lost from context, read its exact value from `launch.json` beside the run's
reported `outputFile`; do not reconstruct or paraphrase it. For adopted legacy
runs, retry using the canonical run ID returned by the existing-successor receipt,
not the retired legacy handle.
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
sent message or continuation restores the exact saved state into a new
process, which then receives retained messages in order. If the final save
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
the result, all inside one run. The run ends when the child is idle and lists no
such work. The completion notice and the saved result then carry the text the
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
- A parked child wakes with the settings it was saved with, the map included.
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
include Git repo/branch context when in a repository, optional `working_on`
claims (set or cleared via `claim` without waking peers), and `worker_started` /
`last_turn_error` health tags locally and across devices. Unpinned `last` reads
warn when a newer assistant turn failed after or
without a completed response. See [local messaging](intercom.md)
for topology, target resolution, native replay, and delivery distinctions.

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

## Completion delivery

Fresh sessions with no saved runs defer attachment until first use or an
inventory event. Ordinary sessions with saved runs attach during startup.
Retained completion recovery runs about 200 ms later or on an explicit
reconciliation, not on the awaited startup path. That delay is not a delivery
deadline. A short-lived main may exit before recovery, and a prompt started
immediately after startup may receive the recovered backlog as follow-up input.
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

To recover dropped hints, the main checks input timestamps once a second while
it is tracking active runs, awaiting results, or waiting for accounting. With
none of those and no observer refresh pending, the periodic probe stops.
A watched change still wakes an idle main immediately.

Actors admit durable commands the same way: a change to their `commands`
directory, a stop or a deferred run starts a scan. A one-second recovery check
rechecks the directory for changes even when a control pipe handles parent death.
Without a watch, actors poll every 100 ms as before.

Routine completion notices use follow-up delivery so a busy parent finishes its
current tool chain before reading them (Overseer checkpoint escalations still
use steering). An idle backlog is published before one wakeup.
This avoids separately deferred settlement wakeups replaying the same result.
New-runtime backlogs are sorted by completion time, then launch time and ID—not
directory order. A later scan cannot reorder messages already admitted to Pi.

On Fitch Pi with follow-up acknowledgements, a full, successful direct
`agent_runs inspect` can replace its still-queued completion. Pi must publish
the unmodified tool result and include it in the next successful model request.
The parent records a receipt so reopening the session does not resend the
report. Overseer runs, partial pages, nested calls (including `codemode`),
filtered results and aborted requests keep normal completion delivery. Official Pi continues
to deliver the queued follow-up.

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

Interactive main sessions expose an above-editor widget and `/agents` list/watch.
These views and `agent_runs` list/inspect show `persistent` and the elapsed wall
time since the current run launched, including pauses and managed restarts.
After settlement, the duration stays fixed at the run's end time.
The widget shows up to four active runs with circle indicators, status and short ID;
unreadable (unavailable) runs also stay listed. The default picker hides completed
runs; failed, stopped, interrupted, and unavailable runs remain visible there.
The header total counts all saved runs; the widget rows and overflow count include
only active work and unreadable runs.
`/agents <run-id>` still opens
saved completed runs, and an already-open watch stays open through completion.
An empty partial inventory says it is checking saved runs, not that no runs exist.
In fullscreen mode, click a named row to watch that child; click the header or
overflow count to open `/agents`. Picker rows and selection/Back/Close hints are
clickable too. Regular mode retains the keyboard path because Pi leaves mouse
input to the terminal there. Enter or Ctrl+O expands the selected tool card in `/agents`, and Ctrl+P (`app.session.togglePath`) toggles assignment/journal details. The widget
clears once a complete error-free scan finds no active or unreadable runs, or when
the native parent is replaced; it stays while saved runs are still being checked. It is not
a footer-only count.
Use Up/Down to select, Enter to watch, and Escape to return/close (the displayed
hints follow Pi's configured selection keys). `/agents <exact-run-id>` opens that
run directly. While history loads, one status line appears alongside any available
messages. Children and print/RPC modes do not install the interactive observer.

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
show no expand hint. Clicking a message card toggles only that card—through the
per-card header action on official Pi, or through native card click on the
maintained Pi fork, where the header itself is plain text so left clicks bubble
to the native card (including under `compactView`). Pressing `app.tools.expand`
(Ctrl+O by default) toggles the global tools-expanded view across all cards. Full
saved and model-visible content is unchanged.

## Installation and upgrade

Requires Pi 1.9.0 or later (official Pi or Fitch Pi).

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

On native Android, source installation and verification require an Android build
of `tsgo` on PATH. The prebuilt npm installation needs no compiler. See
[Android development](development.md#native-androidtermux).

Where the filesystem denies hard links, exclusive saved-run records are atomic
relative symlinks to complete, private `.data` files beside them. Keep the entire
run directory, including those backing files and relative links, when backing up
or moving saved state; they are not disposable staging files. Existing regular
records remain readable and are never replaced by a competing exclusive writer.

Finish in-flight work before migrating from the old workflow engine. Preserve the
prior package, native sessions, and durable state for rollback. Old profile files
are left untouched but no longer configure delegation. Chain/fanout orchestration,
acceptance loops, profile administration, canned output paths, custom workflow
UI, and durable supervisor-question revival are retired, not silently translated
into ordinary messaging.

No package update implicitly grants deployment, publication, a global model/auth
change, or permission to restart a live bridge. Remote messaging requires the
separate authenticated bridge setup and coordinated companion migration.
[Rejected bridge wakes](intercom-bridge.md#rejected-wake-requests) remain available as unread mail. A successful bridge policy reload re-arms held receivers and parked notifications.

## Overseer mode

Overseer mode is off by default. Toggle it per session branch with `/overseer` (`/overseer on`, `/overseer off`, or `--overseer`)
or configure defaults under `subagents.overseer` (`{ enabled, model, judge, structuralCheckpoints }`) in Pi settings.
`structuralCheckpoints` defaults to `false` (skeptic findings, tool-error loops, and unacknowledged unreadable pre-ship diffs; set `true` to opt in to early `shape_check` and routine pre-ship `final_diff` pauses on readable diffs).
`/overseer-model` sets an optional default child model (`inherit` by default, keeping normal `delegate` model/thinking inheritance unless a `provider/model[:thinking]` target is configured);
`/overseer-judge` sets the grounded skeptic model (`auto`, `off`, or `provider/model[:thinking]`). Main-session
tools remain unrestricted so the overseer can run scripts or apply small surgical edits directly.
Changes from `/overseer`, `/overseer-judge`, or `/tree` sync immediately to `<run-base>/overseer.json`
so running subagents and `agent_runs continue` successors pick up the live state:
`/overseer off` stops new checkpoints and releases open pauses,
and `/overseer-judge off` aborts/skips skeptic evaluations and releases open skeptic pauses while
keeping structural checkpoints active when opted in. Both commands also cancel
in-progress parent checks. Turning checks back on starts fresh with the next action.

### Read-only children and free editing

No delegation contract or file-glob allowlist is required.

- Pass `readOnly: true` on `delegate` for research, audits, review, or the recon phase of a lane
  (later promotable with `readOnly: false` on `agent_runs continue`). File-editing tools
  (`edit`, `write`, `replace_text`, `write_files`, `apply_patch`) are disabled for read-only
  children, and git worktree snapshots and editing checkpoints (`shape_check`, `final_diff`,
  skeptic) are skipped (3 consecutive tool-error turns still pause a stuck read-only child). Shell
  commands are not OS-sandboxed.
- Editing children work freely from the plain-English task prompt and standing rules (prefer
  isolated worktrees). When overseer mode is enabled, `prepareLaunch` also snapshots the parent
  session branch's chronological owner conversation (`ownerContext`, pairing short chat replies
  with the preceding assistant prompt and including completed `ask_question` answers) so the
  skeptic sees the owner's actual intent even on `context: "fresh"` launches or after context
  rollover.

### Worktree checkpoints

Overseer follows the child's selected working directory, including `change_dir` within a tool
batch. Each Git worktree has its own entry snapshot and last acknowledged checkpoint. Clean
snapshots use the `HEAD` tree; dirty snapshots include untracked files through a private Git
index. Pauses name the reviewed worktree and show only the changes since entry, a reset comparison
base, or the last checkpoint there.

For the full intended change, Overseer compares the current working tree to the merge base of
`HEAD` and `branch.<currentBranch>.gh-merge-base`. If it cannot resolve a base, it labels the
comparison “since entry; PR base unknown.” A restack resets the incremental comparison. During
a merge or rebase, Overseer reports the intermediate state without judging it as a finished change.

Default overseer triggers (`structuralCheckpoints: false`) pause only on actionable issues:

1. **Grounded skeptic (`skeptic`), tool errors (`tool_errors`), & unreadable pre-ship diffs (`final_diff`):**
   mid-flight, every `4` mutating turns or `120` changed diff lines since the last skeptic check
   (and before settlement if unjudged edits remain), the skeptic receives the full intended patch,
   the incremental focus when different, earlier checkpoint decisions, and delivered parent
   guidance. It focuses on new hunks mid-run and the full change at settlement, pausing only when
   it reports grounded `blocking: true` findings. Three consecutive turns with finalized tool
   errors trigger a `tool_errors` pause listing the exact Pi turn entry IDs and call outcomes. If
   the final diff is unreadable and unacknowledged (for example, a pruned snapshot), the child
   still pauses pre-ship with `final_diff` so unreviewable worktree state is never silently skipped.

Opting into `subagents.overseer.structuralCheckpoints: true` adds two routine diff pauses on
readable diffs (and mid-run warnings on unacknowledged non-intermediate unreadable snapshots,
reported as `shape_check` before the first shape check and `final_diff` afterward):

2. **Early shape check (`shape_check`):** fires once per editing run on the first mutating turn
   that modifies the working tree.
3. **Pre-ship final diff (`final_diff`):** right before the child settles (`agent_before_settle`),
   if unreviewed readable file changes exist since the last acknowledged checkpoint, the child
   pauses even when the skeptic is clean or disabled. If no edits occurred since the previous
   checkpoint, the child settles without double-pausing.

### Grounded skeptic model and evidence rule

With `/overseer-judge auto`, the skeptic tries available chat models via Pi's native
`modelRegistry.streamSimple` in this order:

1. `cloudflare-ai-gateway/claude-haiku-5-5:low` → `anthropic/claude-haiku-5-5:low`
2. `cloudflare-ai-gateway/gpt-6-luna:medium` → `openai/gpt-6-luna:medium`
3. `google/gemini-3.8-flash:medium`
4. `google/gemini-4-hydrogen:medium`

With an explicit `provider/model[:thinking]` spec, it asks only that model. The request passes the
full diff (never silently sliced client-side; provider context-limit errors fall back across `auto`
candidates or record `judge-unavailable.json`) and exposes a `report_findings` tool validated with
`@earendil-works/pi-schema` (falling back to structured JSON text if the model answers in text).
`validateGroundedFindings` requires each finding to name a changed `file` and quote at least
6 characters of changed text in `excerpt`. Quote verbatim from one or more consecutive `+` or
`-` lines in that file's hunk. Additions and deletions count; diff markers and surrounding
whitespace do not. Context lines cannot be quoted or skipped between changes. Ungrounded
findings are dropped. In `why`, state the concrete failure or violated constraint.

- Grounded `blocking: true` findings pause the child and quote each file, hunk line, and reason.
- Grounded `blocking: false` findings (when no blocking findings exist) are written to
  `overseer-notes.json` and delivered as non-blocking `[overseer-note]` heads-up messages without
  pausing the child or waking an idle parent.
- Every evaluated skeptic checkpoint (`ok`, `flagged`, `notes`, or `unavailable`, with counts and
  any failed candidates) is appended to `judge-checkpoints.json` and surfaced in `agent_runs inspect`.
  If all candidates fail, `judge-unavailable.json` is recorded and the child continues normally
  (structural checkpoints still run when `structuralCheckpoints: true` is opted in, and
  unacknowledged unreadable pre-ship diffs still pause).

### Parent-side skeptic

When `/overseer` is enabled and `/overseer-judge` is not `off`, the main session also runs a
grounded skeptic `tool_call` check before:

- `delegate` calls,
- `agent_runs` `action="continue"` calls that carry a `prompt`, and
- high-impact commands run by `bash` or `background_command` `action="start"`
  (`gh pr merge`, `gh release create|delete`, `git push`, `git commit --no-verify` or
  `git commit -n`, `git reset --hard`, `git clean -f`, `git branch -D`,
  `npm|pnpm|yarn publish`, `wrangler deploy`, `chezmoi apply`).

Promptless checkpoint approval, `background_command` `status` and `cancel`, and ordinary
local commands (reads, tests, searches, local commits) skip the check. Grounding rules in
`validateParentFindings` depend on the finding kind:

- `contradicts_owner` and `dropped_constraint` require verbatim quotes of both an `ownerExcerpt`
  (>= 6 chars) from the owner's own chat messages or completed (non-cancelled, non-timed-out)
  `ask_question` answers — never from assistant text or peer messages — and an `actionExcerpt`
  (>= 6 chars) from the proposed tool input.
- `bypass_protection` (unauthorized `gh pr merge --admin`, `git commit --no-verify` / `-n`, or
  `git push --no-verify`) requires the command and `actionExcerpt` to carry a real bypass flag
  (verified via `hasProtectionBypassFlag`, ignoring quoted messages/bodies and operands after
  `--` on valid Bash commands and failing closed on unparseable Bash syntax). Include
  `ownerExcerpt`; it may be an empty string (`""`).

Ungrounded findings are dropped automatically. The prompt pairs each owner turn with the
immediately preceding assistant prompt to give short replies such as `a`, `yes`, and `both`
context. It includes bounded verification evidence from the active branch, ahead of recent
assistant updates. The judge uses the newest check, review, and thread results for the exact PR
or run and head commit. On Fitch Pi, a watcher completion can recover the verdict from that
session's watcher log if no terminal result is already visible. This works when the completion
is kept but its matching start was compacted; the check recovers only the start's job details
from the active branch. A process exit alone does not establish that checks passed or identify
the commit that was checked. A verdict from disk uses the verified log's last-write time so
a delayed completion notice does not make an earlier result look newer than a direct check.
Identical verdicts from the same watcher are shown once; conflicting verdicts remain separate.

Peer Intercom messages appear separately with their native sender. Peer messages, tool results,
and child reports cannot lift an owner hold or waive review rules. Grounded `blocking: true`
findings block the tool call with the quoted reason;
non-blocking findings append an `[overseer-note]` without blocking; model unavailability fails
open with a warning notification so the main session is never deadlocked.

### Answering a checkpoint pause

Answer any pause with `agent_runs`:

- **Approve and resume:** `agent_runs({ action: "continue", id })` (omit `prompt`). Advances the
  watermark and releases the child without injecting extra steering text. On a `final_diff` pause,
  the child immediately settles and completes.
- **Steer with corrections:** `agent_runs({ action: "continue", id, prompt: "..." })`. Releases
  the pause and delivers the steering prompt before the child's next model turn (including on
  `final_diff`, where the child takes a corrective turn before settling).
- **Stop:** `agent_runs({ action: "stop", id })`. Releases the pause and terminates the run.
