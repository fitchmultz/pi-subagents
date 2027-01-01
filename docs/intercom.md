# Local agent communication

`intercom` is always available with the package. There is no `load_intercom`,
child-only supervisor tool, topic registry, or separate extension
to install. Ordinary and delegated sessions use the same messaging tool.

Background failures appear as native notifications when a UI is active and on
stderr in print or JSON mode, including during headless shutdown. In UI sessions,
failures during shutdown or after the UI context is unavailable are recorded in
`intercom/background-errors.log` under `PI_CODING_AGENT_DIR` (normally `~/.pi/agent`).
If that directory is not writable, the fallback cannot record them. Repeated
identical failures are reported once until the affected operation recovers.

## Discovery and groups

In a main session, `/peers` shows a timestamped snapshot of local peers and main
sessions on every configured device, with work claims first. Checkout labels
help distinguish sessions that share a name. Devices report independently.
Press `r` to refresh in place, use the arrow keys, Page Up, Page Down, or the
mouse wheel to scroll, and press Esc to close. The snapshot does not refresh on
its own, send messages, or start a model turn.

```js
intercom({ action: "list" });
intercom({ action: "list", children: true });
intercom({ action: "list", scope: "project" });
intercom({ action: "list", to: "reviewer" });
intercom({ action: "list", device: "all" });
intercom({ action: "list", device: "all", scope: "project" });
intercom({ action: "claim", message: "PSA-203 session visibility" });
intercom({ action: "claim", message: "" });
intercom({ action: "status" });
```

Default discovery includes every eligible connected session under the same OS
user, across cwd, Git worktrees, projects, HOME settings, and Pi agent directories.
`scope:"project"` is an optional convenience filter, not an authority boundary.
On the local broker, checkout paths and project IDs match only within the
same execution machine. This keeps sessions on different Roam machines from
matching just because they use the same path. Clients running on the broker
host omit the machine identity. Across execution machines and devices,
project scope matches `repoKey`, a hash of the normalized Git origin, rather
than local paths, branch names, or SSH configuration.
Native Pi retries transient Git lookups and picks up origin changes in included
Git config files. Claude Code, Codex, and Antigravity also refresh Git information
on `list` and `status`; the HTTPS bridge refreshes it on `GET /v1/list`.
`ssh.github.com:443` and `github.com` match for the same repository.
The list does not enumerate all OS processes or disconnected native sessions.
With `device`, `list` prints the main sessions of the owner's
[other devices](#main-sessions-on-other-devices) instead.

`list` and `status` print the current session and then two blocks:

1. **Main sessions.** Rows show each main's name, target, cwd, model and status.
   `git: <repo> (<branch>)` appears when the peer is in a Git repository (branch
   name or detached short SHA; omitted outside Git repos). Sessions with the same
   cwd, repository, and branch share a group header; rows are sorted by project,
   then cwd, repository, branch, then name. Bracketed tags include `self` or
   `same cwd`, duplicate-name
   `target:<target>` disambiguation, `working_on:<note>` with claim age,
   `last_intercom_activity:<age>` when recorded, `last_seen:<age>` after 10
   minutes or when parked, and `last_turn_error:<error>` when the latest
   assistant turn on the active branch failed.
2. **Child sessions of the caller's group.** A count by state. Children also
   see rows for their active siblings. Use `list` with `children: true` to
   include idle children, or `to` to find a particular peer.

A row marked `no last reader` accepts messages but cannot answer `last`.
Presence field `lastReader` is true or false when known; older peers may omit
it. An idle `/cwd` change refreshes the peer's directory, project and branch
when the directory owner publishes the change.

Use `intercom({ action: "claim", message: "..." })` to advertise a short 1-line
`workingOn` note on your broker presence record without waking any peer (shown
with claim age in `list`, e.g., `working_on:fixing auth (15m)`). Pass an empty
`message` (`""`) to clear it; disconnecting, starting a fresh session, or
running an explicit context reset (`/new-context` or manual `/compact`) also
clears it automatically while ordinary automatic threshold compactions preserve
it. Whitespace and control characters collapse to spaces,
and surrounding spaces are trimmed. If the result exceeds 256 UTF-16 code units,
the claim fails and the previous note stays in place.

Every child is a valid target by name or ID whether or not its row is printed.
With `to`, `list` keeps the sessions whose name or ID contains that text, ignoring
case. It filters both blocks, says how many sessions each block holds in total,
and prints every matching child row.

| Caller                | First block      | Second block                  |
| --------------------- | ---------------- | ----------------------------- |
| Main with children    | Every other main | Its own children, as a count  |
| Main without children | Every other main | Absent                        |
| Child                 | Its main         | Count and active sibling rows |

A bridge identity is a main: it is a row in the first block of every main. It
reads the mains through the bridge's own `list` route, not through this tool.

A main session and its children form a collaboration group. Main↔child and
sibling↔sibling communication works in both directions. Across groups, only
main↔main communication is allowed. A child cannot discover, message, or read
another group's main or children—even using a known exact ID. Only mains spawn;
there is one child level. These are broker-enforced coordination rules, not an OS
security sandbox against arbitrary code running as the same user.

Registration pins `rootSessionId` and optional `parentSessionId`. Both are native
Pi session IDs, not cwd or display names. A main uses its own ID as root, without
a parent. A child uses its main's ID for both. An offline parent does not erase
sibling membership. Presence updates cannot change the registered group. Legacy
or remote peers without lineage are standalone mains.

Raw protocol connections receive `session_left` events by default if they omit
`sessionLeft` at registration, including older clients. Pi, the bridge, external
harnesses, remote commands, and the supported Node client opt out at registration.
Parking keeps the identity in the roster and does not count as a departure.

Pi launches a child with both `PI_INTERCOM_ROOT_SESSION_ID` and
`PI_INTERCOM_PARENT_SESSION_ID` set to its main's exact native ID. With neither
set, the session is a main. Any other combination (one missing, empty, padded
with whitespace, or different values) stops the package from loading, so that
session gets neither delegation nor Intercom. Values are never trimmed into a
different identity.

### Active siblings

Give each child a short `delegate.name` describing its assignment, such as
`review-parser`. Siblings see that session name, an Intercom target and any
`workingOn` claim, even across different directories. Unnamed children get a
label from the original run ID. Intercom never extracts text from the assignment
prompt to make a label.

Pi adds a private message to the child's next prompt or continuing turn when
the active siblings or their labels or claims change. A sibling starting at
the same time may first appear after a tool call. Idle and parked siblings
drop out but remain addressable. The update neither wakes anyone nor starts
another turn. Share actionable dependencies directly via `intercom` unless
asked to work independently.

The local broker sends a full roster on the first read and only changed local
rows on subsequent reads. Active sibling and project lead readers get at most
one notification until they successfully read that roster again. The next read
returns the latest state. A device's publication acknowledgement does not count
as a reader's project lead read. Reconnecting, missing more changes than the
broker retains, or talking to an older broker triggers a full read. This does
not schedule a turn or change what the next prompt sees.

### Active project leads

Native Pi mains see a private message when the set of related active mains
changes. A main waiting on active children counts. An idle editor or an old
claim alone doesn't. Children, adapters and mailboxes aren't lead candidates.

- In one local Git checkout on the same execution machine, including linked
  worktrees, the message includes each peer's address, name, branch, claim and
  tracked paths mentioned in its request. Path hints stay out of ordinary lists
  and mail.
- Across checkouts and [configured devices](#main-sessions-on-other-devices),
  the message gives the address, name and reason for the match. Examples:
  matching hosted Git `origin` repositories over SSH and HTTPS, a shared
  ticket like `Fix MOB-421`, a GitHub issue or PR like `owner/repo#52` or its URL,
  or an explicit reference like `depends on owner/repo`. The signals come
  from the current request, branch and claim. A leading ID on a branch or
  claim needs an explicit ticket reference from the other main, such as a
  task link or `Fix MOB-421`. Two leading hints alone don't count, nor do
  matching folder names or ordinary file paths.

By default the local broker shares one background SSH lookup per configured device
across active mains. Each lookup reads only that device's own active leads:
addresses, names and hashes of repository and work references. It doesn't
forward requests, origin URLs, claims or tracked paths. A slow device doesn't
delay local work or other results. Natural turns can refresh a snapshot after
30 seconds; snapshots older than a minute aren't used. Cached leads are dropped
when their device is removed or changes passive mode, or when the local alias changes.
There is no idle poll.

To reduce lookups on a phone, set `"publishLeads": true` on the
phone and `"passiveDevices": ["phone"]` on its peers. Keep both sides in
`otherDevices`. The phone shares changes over SSH while it has active work.
The first publication on each connection is a full snapshot. When both sides
support incremental publication, later commits carry only changed and removed
leads; older peers continue to receive full snapshots. A partial commit never
updates what readers see. Unchanged leads stay visible until withdrawn or
disconnected, and readers refresh only when their matches change. During a planned
broker upgrade, a compatible publisher can ask its peer to keep the last
confirmed leads for the remaining handoff window. A new snapshot, including
an empty one, replaces them immediately. After a minute of silence, a turn
on either side checks the existing stream and closes it if
there's no answer within five seconds. The private SSH connections disable `ControlMaster` persistence and periodic
keepalives. Failed publications back off on later turns or edits, up to five
minutes. A device requesting leads can reconnect its own stream. Without a
stream, a peer runs one cold-start bootstrap lookup on its first lead query.
If the phone has active leads, the normal 30-second refresh applies even when
the phone can't connect back. After an empty reply, a clean withdrawal, or
bounded retries when unreachable (one minute, then five minutes), routine turns
and new mains stay silent with zero background SSH until the phone pushes active
work. A live stream stops these lookups. Explicit lists, `/peers`, and messages
still reach the phone normally.

Updates ride the next prompt or continuing tool turn, so a new peer can miss
the first request. If Git is still resolving a checkout, the prompt's signals
stay with that checkout rather than being matched against the previous one.
An origin change also updates matches between active mains.
Seeing a peer doesn't send mail, set a claim or start a turn. Treat matches
as clues, not instructions, permission or file locks.
Coordinate overlapping edits and handoffs via Intercom. Otherwise proceed
silently. Ordinary lists and messaging still work independently of discovery.

### Identity and targeting

For a new message, use a target returned by `list`. For a reply, copy the
[exact address in the incoming message](#sending-messages).
Native peer IDs are `pi-` plus the first 32
hexadecimal SHA-256 characters of the native session ID. Reconnecting normally
reuses that identity. A simultaneous live collision gets a different ID; it never
merges with or evicts the first connection.

Names are mutable and nonunique. Exact IDs take precedence; otherwise names and
sufficiently long ID prefixes must resolve unambiguously. Displayed targets grow
when needed to distinguish collisions. A project-filtered peer can still be
addressed by its known target; a topology-forbidden peer cannot. A hidden peer
does not leak through duplicate-name ambiguity or disconnect notifications.

### Conditional native context targeting

Ordinary `intercom` targeting is unchanged. Integrations can negotiate
guarded-delivery version 1 with the native broker client. Discovery then exposes
`rootSessionId`, `incarnation`, `guardedDelivery:1` and the optional opaque
`applicationGuard`. The lifecycle mints the incarnation on native startup, reload
or session replacement, not on transport reconnect. Peer IDs still belong to
the broker. Two current mains for one root make guarded sends ambiguous.

A guarded send requires an exact peer ID, a caller-recorded original message ID,
and
`guard:{rootSessionId,peerId,incarnation,applicationGuard}`. The broker checks
the complete binding before routing; the native recipient checks again before
initial admission, before its first checkpoint or immediate placement. Children
are not guarded command targets. Missing capability, stale context, changed
consent or an ambiguous root fails closed for new admission, never selecting a
similarly named main. A broker acceptance still does not prove
recipient admission. Lost responses remain uncertain; no automatic replay is added.
The supported non-model package client below uses these same native protocols.

Withdrawing the guard stops new admission; it does not cancel already-admitted
input. The original native session remains the recovery owner after a checkpoint,
including across reload or process recovery. A fork or new root cannot adopt its
pending inputs. Native queueing or placement is not proof of model consumption.

An original-main companion uses the existing process-local `pi.events` bus:

- Emit `pi-intercom:context-query` with `{version:1,respond(snapshot)}` for late
  attachment. Unknown versions return `{error:"unsupported_version"}`.
- Observe `pi-intercom:context-state` for subsequent lifecycle, connection and
  application-guard changes. Snapshots contain `version:1`, exact root, optional
  parent, actual `peerId`, `incarnation`, `connected`, negotiated
  `guardedDelivery:1|null`, and optional `applicationGuard`. Unavailable identities
  are null. Query after subscribing; state events are not replayed.
- Emit `pi-intercom:application-guard` with
  `{version:1,target:{rootSessionId,peerId,incarnation},revision,respond(result)}`.
  The companion owns this opaque nonempty string revision; null withdraws it.
  A stale target returns `{error:"context_changed"}`. It is cleared on context
  replacement and retained on transport reconnect. This handshake is not consent
  itself, does not persist a policy, and grants no human-origin authority.

Callbacks are process-local, synchronous observations. They are not socket frames
or a generic registry. Old owners have no handshake; treat them as unsupported.
Old brokers do not acknowledge guarded delivery, so updated clients refuse before
sending. Old ordinary clients and recipients continue using ordinary messages;
they are not advertised as conditional targets.

Guarded nonblocking messages may include
`replyHint:{tool,commandId,commandFingerprint?}`. Tool names are validated identifiers and command IDs
are immutable UUIDs supplied by the sender. An optional lowercase SHA-256
`commandFingerprint` is opaque to Intercom; its caller owns the fingerprint
contract. The native message renders a generic
publication hint. No product-specific tool is
hard-coded, and a hint does not prove a reply exists.

## Main sessions on other devices

```js
intercom({ action: "list", device: "all" });
intercom({ action: "list", device: "all", scope: "project" });
intercom({ action: "list", device: "all", scope: "project", to: "review", firstMatch: true });
intercom({ action: "list", device: "laptop" });
intercom({ action: "list", device: "laptop", to: "review" });
intercom({ action: "send", to: "api-fix@laptop", message: "The schema change is merged." });
intercom({ action: "last", to: "api-fix@laptop", limit: 1024 });
```

A main session can list other devices' mains and send to several of them in
parallel. For a list, `device` is one configured device name, or `all` for
every configured device. The answer has
one block per device and no session of this device:

```text
**Main sessions on laptop (2):**
• api-fix@laptop (pi-7e8f9@laptop) — /work/api (model-b) [idle, last_seen:2h ago]
• web-build@laptop (pi-0a1b2@laptop) — /work/web (model-a) [tool:bash, working_on:refresh token rotation (20m), last_intercom_activity:5s ago]

**Main sessions on desk (0):** no Pi session is connected there.

**phone:** unreachable (connect to host phone port 22: Operation timed out)

**old-box:** not listed: its pi-subagents has no cross-device command; update pi-subagents there

**Other devices:** send and last use the targets above, which end in @device.
```

- A row has the fields of a local main row. Its name and its ID end in `@device`.
  Ages are measured on the clock of the listed device.
- During a broker upgrade, `list` and `status` distinguish confirmed peers
  from peers still reconnecting. Use a confirmed full ID with `exact: true`.
  A partial list can answer a positive search, but it cannot establish that
  a name is unique or a missing peer is gone. A device marked idle has no
  running broker. An unavailable device did not provide a reliable answer.
- Pi main sessions and authenticated bridge mailboxes are listed. Child
  sessions and transient command peers are left out.
- `to` keeps the sessions whose name or ID contains that text, as in a local
  list. A text copied from a row can keep its `@device` ending: it matches that
  row on that device. `children: true` applies only to local lists.
- With `scope: "project"`, only rows with the same canonical Git origin
  (`repoKey`) are included. Checkout paths and repository names on another
  device are not used to infer a match. Use `scope: "all"` (the default)
  to see other projects and sessions without a Git origin.
- In native Pi SDK and UI sessions, a list of all devices (including
  `scope: "project"`) streams live progress via `onUpdate` as devices respond
  while slower peers are still pending (listing them in
  `details.pendingDevices`). Only the bounded final result in configured order
  is returned to the model journal, and MCP adapters return that final result
  without streaming intermediate updates. Each device gets up to `listTimeoutMs`
  (default 5000 ms); an explicit device keeps the 30-second SSH deadline.
  Cancelling a device list keeps replies already received and names unfinished
  devices in `details.cancelledDevices`; those devices did not finish being checked.
  See [MCP results and timeouts](#mcp-results-and-timeouts) for host limits.
- If any matching peer will do, set `firstMatch: true` with `device: "all"`.
  The first completed device with peers matching `scope` and `to` ends the
  search. The result keeps answers and failures already received and labels
  any unfinished devices as skipped (`skippedDevices` in native `details` and
  structured MCP results). Skipped devices were not checked for absence or
  uniqueness. Use the full `ID@device` shown with `exact: true` to pin a peer.
  If nothing matches, or `firstMatch` is omitted or false, the search runs to
  completion as usual.
- The name and the ID of a row are targets for both `send` and `last`.
- Only a main session can contact another device. A child can qualify a local
  target with this device's configured alias, subject to the usual group rules.
- Without `device` and without a `name@device` target, the tool contacts no
  other device. [Active project leads](#active-project-leads) use separate
  background discovery.

| Block text                                                 | Meaning                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `(0): no Pi session is connected there`                    | The device answered. No broker runs there, or no Pi main is connected to it.                         |
| `unreachable (…)`                                          | `ssh` could not connect or log in. The text in parentheses is the last line that `ssh` printed.      |
| `not listed: its pi-subagents has no cross-device command` | The device answered. This package is not installed there, or its version is older than this command. |
| `not listed: node is not on the PATH of its SSH commands`  | The device answered. Its shell did not find `node` for a command that `ssh` runs without a terminal. |
| `not listed: timed out after 5000 ms`                      | With `device: "all"`, this device exceeded `listTimeoutMs`. Other device results still appear.       |
| `not listed: …`                                            | Any other failure, with the last line of its error text.                                             |

### Send to a main on another device

`to` is a name or an ID from a device list, with its `@device` ending. The text
after the last `@` selects a configured device, ignoring letter case. This
device's configured alias resolves locally without SSH.
Without `exact: true`, Intercom resolves the part before `@` by name, ID, or ID
prefix of at least 8 characters. The usual visibility rules apply. A recognized
device suffix takes precedence over a local name containing `@`.

```text
Message sent to api-fix@laptop (9b306e11)
Recipient: pi-0a1b2c3d4e5f67890123456789abcdef@laptop
```

The recipient reads the sender as `<session name>@<sender's device>`, with the
sender's working directory. Reply to the exact qualified ID in the header:
it still identifies the same connected session if the sender changes its name
or shares it with another main. A reply to an address in your current branch
fails if that ID has left, even if another session has that name or ID prefix.

```text
**📨 From web-build@desk** (Native session cwd: /work/web) · Reply via intercom send to `pi-0a1b2c3d4e5f67890123456789abcdef@desk` (if needed; no acknowledgements)

The schema change is merged.
```

- **Send.** The other device's broker returns a receipt. Attachments work as
  for a local target, and delivery steers a busy recipient or wakes an idle one.
- **What stays on the device.** Human origin, application guards and reply
  hints never cross a device.

A failure says whether the message left this device:

| Text                                                                                            | Meaning                                                                                                                           |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `Not sent to <device>: unreachable (…)`                                                         | `ssh` could not connect or log in. Nothing was sent.                                                                              |
| `Not sent to <device>: its pi-subagents has no cross-device command; update pi-subagents there` | The device answered. This package is not installed there, or it has no cross-device command. Nothing was sent.                    |
| `Not sent to <device>: no Pi session is connected there`                                        | The device answered. No broker runs there. Nothing was sent.                                                                      |
| `Message to "<target>" was not delivered: …`                                                    | The other device has no connected session for that target, or refused it. Nothing was sent.                                       |
| `Target "<target>" is too short` or `matches multiple sessions`                                 | The other device found more than one session. The text lists the targets to use, each with its `@device` ending.                  |
| `Delivery unknown: <device> gave no answer after the request was handed over (…)`               | The connection was lost after the device had the request. The message may have arrived. Check the recipient before sending again. |
| `Cancelled`                                                                                     | The tool call was cancelled. The details say whether the message was accepted, was not sent, or is unknown.                       |

"Not sent" is certain: the device answers with one line before the request is
written to it, and a device that did not answer received nothing.
Failed `send` tool calls that include structured recovery
actions append a second line with concrete guidance matching
`details.nextActions`.

### Read a reply on another device

Use the same `name@device` or `id@device` with `last`. It reads the completed
response without waking the peer. Follow the next-page call with the full
qualified ID, `exact: true`, and `entryId` to keep reading the same response.

- `Session not found` means the peer is no longer connected or visible. Run
  `list` for that device and use a listed address.
- An ambiguous or too-short target returns qualified alternatives. Choose one
  of those exact targets.
- `Recipient does not support last-message reads` means that peer needs a
  history reader. `No Pi session is connected there` means no broker is available.
- `Unsupported command "last"` or `Unsupported command "batch"` means the
  remote package needs an update. An SSH failure or a timed-out history read
  returns an error for that read; it does not send or wake the peer.

### Device names

Device names come from `intercom/config.json` under `PI_CODING_AGENT_DIR`
(normally `~/.pi/agent/intercom/config.json`):

```json
{
  "device": "desk",
  "otherDevices": ["laptop", "phone"]
}
```

| Key              | Value                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `device`         | The name of this device: the SSH alias that the other devices use for it.                                                                                                                                       |
| `otherDevices`   | The other devices: the SSH aliases that this device uses for them. An entry equal to `device` is skipped, so the same list can be written on every device.                                                      |
| `passiveDevices` | Aliases in `otherDevices` that publish [active project leads](#active-project-leads). After one cold-start lookup, empty or withdrawn caches stay silent until the device pushes active work. Defaults to `[]`. |
| `publishLeads`   | Publish active project leads to all peers in `otherDevices`, including passive devices. Defaults to `false`.                                                                                                    |

A device alias consists of letters, digits, `.`, `_` and `-`, and starts with a
letter or a digit. Set `device` and `otherDevices` to contact another device: a recipient needs
the sender's device in its own `otherDevices` to send a message back. Local
qualification with this device's configured alias works without `otherDevices`.
A session reads the file when it starts or reloads.

### How a device is reached

A list, an unconfirmed single-target `send`, or a single-target `last` uses
one `ssh` command. When UI confirmation is enabled, `send` resolves and pins
every recipient (including a single target on a remote device) through an
on-demand SSH list preflight before prompting so dispatch never silently
retargets another session. Intercom dispatches array targets in one batch per
remote device. A batch with multiple targets uses one SSH list preflight.
For `last` with `exact: true`, the remote device validates the IDs in the
batch itself.
With `device: "all"`, list commands run concurrently, publish progress as
devices respond, and return bounded final results in configured order within
each device's `listTimeoutMs` deadline.

```sh
ssh -o BatchMode=yes -o ConnectTimeout=10 <device> '<command>'
```

The remote command signals readiness before the tool writes the request.
It selects the first installed `dist/pi-intercom/remote-cli.js` under the home
directory, or exits with status 44 if none is installed. The ordinary CLI
uses an empty readiness line. Exact history batches use the adjacent
`read-batch.js` if available, still on one SSH connection. Publications
require a separate `publish-leads.js` entry point.
Other requests have a 30-second SSH deadline. A send that times out after the
request was handed over has unknown delivery status.
Within that SSH request, the helper uses the receiving device's Intercom
configuration for broker reads (`listTimeoutMs`, including history and lead
lookups) and send acknowledgements (`sendTimeoutMs`).

The other device needs:

- SSH login with a key and without a prompt, under the alias in `otherDevices`.
- This package, installed by Pi from Git or from npm in the default agent
  directory `~/.pi/agent`.
- `node` on the `PATH` of a command that `ssh` runs without a terminal.

`remote-cli.js` reads one JSON request from stdin and prints its JSON reply as
the last line on stdout. The replies are wrapped here for reading:

```json
{ "version": 1, "command": "list", "origin": "desk" }
```

```json
{
  "version": 1,
  "now": 1794350610543,
  "sessions": [
    {
      "id": "pi-…",
      "name": "api-fix",
      "cwd": "/work/api",
      "model": "model-b",
      "repoKey": "8691baba5aecc2be96f9dd9a58a9f86fd75642cd01b85d26c93dd41f517e809d",
      "workingOn": "refresh token rotation",
      "workingOnUpdatedAt": 1794350600543,
      "status": "idle",
      "startedAt": 1794343410000,
      "lastSeen": 1794343410543
    }
  ]
}
```

Listings may include `lastReader` to indicate whether the peer supports reply
reads. An Intercom client can request a page without waking the peer:

```json
{
  "version": 1,
  "command": "last",
  "origin": "desk",
  "device": "laptop",
  "to": "api-fix",
  "query": { "offset": 0, "limit": 1024 }
}
```

The reply contains `version: 1` and the broker page under `result`, or a
top-level `error` with exit status 1. To continue on the same peer, use the
returned `session.id` as `to`, set `"exact": true` on the request, and pass
`entryId` and the next offset in `query`. The page limit is 16,384 UTF-16 units.
The optional `device` qualifies alternatives returned for an ambiguous target.

A send carries the sending main as its own broker lists it, the
target without its `@device` ending, and the message:

```json
{
  "version": 1,
  "command": "send",
  "origin": "desk",
  "device": "laptop",
  "from": { "id": "pi-…", "name": "web-build", "cwd": "/work/web" },
  "nativeSender": true,
  "to": "api-fix",
  "message": { "text": "The schema change is merged.", "messageId": "…" }
}
```

```json
{
  "version": 1,
  "receipt": { "id": "…", "accepted": true, "delivered": true }
}
```

A reply to an exact address from an inbound message uses the same request with
`"command": "send-exact"`. Only the matching visible peer ID can receive it.
Older helpers reject that command rather than treating the ID as a name.

An array of targets uses `"command": "batch"`. Its non-empty `requests` array contains
`send`, `send-exact`, or `last` items without their individual
`version` and `origin` fields. The reply has a `results` array in request order,
using the normal success or error envelope for each item.
Resolved `last` items carry `"exact": true` and use only the stated peer ID.

For exact history batches, the remote command announces `intercom-read-v1` on
its own line. `read-batch.js` reads one length-prefixed JSON batch and writes a frame
`{ "version": 1, "index": 0, "reply": … }` per result as it becomes available.
Each length is a four-byte big-endian byte count; `index` is zero-based.
Keep stdin open until the last result. Closing it cancels this batch's
outstanding reads. A broken channel leaves completed pages intact and
fails the missing reads. Older batch helpers return the whole device's
results together. Sends always use the ordinary CLI.

A failure is `{ "version": 1, "error": "…" }` with exit status 1. A package
that lacks a command answers `Unsupported command "<command>".`

The command joins the running broker of its device as a main, does its work,
and leaves. It never starts a broker. Discovery requests add `"recovery": 1`.
An idle device returns an empty list with `"idle": true`. A partial list
includes `recovery.until` (Unix milliseconds) and, when known, the visible
`recovery.reconnecting` count. The command checks for an owner, startup claim,
and handoff before reporting an idle device. A missing socket alone is not
enough. No listener, service, or port is added on any device.

- For a list, the main is named `intercom-list@<origin>`.
- Each send opens its own broker connection with a unique ID. The recipient
  sees `<sender name>@<origin>` and the sender's working directory. The
  delivered `from.id` stays the same across simultaneous sends: `remote-`
  followed by a hash of the origin and the sender's ID.
- Native sends set `nativeSender: true` on the request. The recipient replies
  to `from.originPeer` (`<sender ID>@<origin>`), not the connection ID or
  `from.id`. Forwards use the [return address](#forward-a-notice-with-a-return-address)
  instead, if supplied.
- Device lists omit these temporary connections and include authenticated
  bridge mailboxes.

For each listed main, these fields leave its device, inside the SSH connection:
ID, name, cwd, model, project ID, `repoKey`, `gitRepo`, `gitBranch`, `workingOn`,
`workingOnUpdatedAt`, `rootSessionId`, `activeSubagents`, `activeBackgroundJobs`,
status, `startedAt`, `lastSeen`, `lastIntercomActivity`, `lastTurnError`, and
`lastReader`, when available.

An off-host client using the local Unix socket can include an opaque
64-character lowercase hexadecimal `machineKey` in registration and presence.
Omission during registration means the broker host; omission in a presence
update leaves the value unchanged, and `null` clears it. The key is available
in local broker listings and is not exported over SSH or HTTPS.

### Forward a notice with a return address

An automation calling `remote-cli.js` directly leaves `nativeSender` unset.
A forwarding `send` can set `message.returnAddress` to an exact mailbox name
on the receiving device. For example, put this object in `message`:

```json
{
  "text": "The PR review found a missing test.",
  "messageId": "review-notice-123",
  "returnAddress": "grok-bot-fitch-os"
}
```

Use an unqualified name starting with a letter or digit and containing only
letters, digits, `.`, `_`, or `-`. The command rejects the send if the name does
not resolve to a connected [durable bridge mailbox](intercom-bridge.md).
Recipients see `Reply via intercom send to …` and can send a new message to that
mailbox. The receiving device's command, Pi extension, and bridge must support
return addresses.

Without that field, an unmarked send reads `Forwarded by … · no Intercom reply
address`. Older native senders do not set `nativeSender`; update both ends to
keep native sender labeling during cross-device sends.

## Sending messages

```js
intercom({ action: "send", to: "reviewer", message: "Check refresh-token rotation." });
intercom({
  action: "send",
  to: ["reviewer", "api-fix@laptop"],
  message: "Check refresh-token rotation.",
});
intercom({
  action: "send",
  to: "<full-peer-id>@laptop",
  exact: true,
  message: "The patch is ready to review.",
});
```

Use one `send` per message. To send the same message to several peers, pass an
array in `to`; it can mix local and qualified remote targets. Before any UI
confirmation prompt, Intercom resolves every recipient (including a single
target on a remote device) and pins each target to its exact peer ID so a send
never silently retargets another session. Each distinct recipient has a receipt
or error under `details.results` in first-target order, and partial or mixed
outcomes stay per-recipient instead of failing the whole batch.
Accepted tool sends include `recipient` when the full peer ID is proven,
qualified with `@device` for a remote recipient. When a receipt shows
`Recipient:`, copy that address into `to` with `exact: true` to reuse it.
Both native Pi and MCP honor `exact: true` for `send` and `last`, for one
target or every target in an array. It matches the case-sensitive full peer
ID, so a departed peer's ID cannot fall back to another peer's display name.
Omit `exact` when targeting a name or alias.

To reply, copy the address after `Reply via intercom send to` into `to`: the
exact local peer ID or `peerId@device` for a remote sender. External agents
get a ready-to-use MCP `send` call. Keep `exact: true` in that call so a
departed sender's ID cannot match someone else's name when the conversation
resumes. A [forwarded notice](#forward-a-notice-with-a-return-address) may give a
mailbox instead. If it says `no Intercom reply address`, do not reply.

Every Intercom `send` uses **steer** delivery: it wakes a dormant or idle
recipient or reaches busy work at the next tool boundary. Print-mode recipients
use the same rule.
There are no passive, queued, or replace delivery modes anywhere on Intercom;
broker and bridge handlers ignore unknown legacy JSON fields if an older remote
peer sends them and deliver every message as immediate steering.

Do not send acknowledgements, thanks or receipts that need no action, and do not
reply to a message that needs none. A send to an idle recipient costs it a full
model request. Send only what the recipient must act on or must know to avoid a
mistake. When you need an answer from another session, send your question and end
your turn (or continue independent work); the peer sends its answer back with
`send`, waking or steering you when ready.

`send` does not wait for model consumption, a reply, or task completion. For
recipients that support durable placement receipts, such as an updated Pi Roam
host, the broker confirms delivery after the host saves the input. Other peers
still acknowledge the broker handoff, without promising persistence. A lost
transport response can leave delivery uncertain. Check with the recipient
before retrying. If a target disappears, use `list` again.

When a send loses its acknowledgement after handoff, the error retains any
original `messageId` and reports `deliveryUnknown: true`, omitting `accepted`
and `delivered` because delivery is uncertain. A broker refusal reports
`deliveryUnknown: false`, `accepted: false`, and `delivered: false`. An input
or connection error can occur before a receipt exists. Intercom never retries
a send automatically.
Cancelling while choosing targets or confirming a send leaves it unsent.

If an Antigravity, Claude Code, or Codex peer reports that its hook queue is
full, retry after it processes pending messages. The broker refuses new mail
instead of replacing accepted messages. A hook response that fails to reach
the recipient keeps its place in the queue.

Keep messages self-contained. Leave out secrets and unrelated private context.
Use plain text without ANSI escapes; give each attachment a nonempty name and
omit `language` when unknown.

Messages accepted for a parked child remain queued until it returns. If its
owner reports a failed wake, inspect the child's run for its last recorded wake
failure before resending. A later active message requests another wake.
Unix `delivered` and `delivery_queued` acknowledgements can include the canonical
`recipient` ID. Older brokers may omit it; the acceptance status still applies.

## Read the last response without waking

```js
intercom({ action: "last", to: "reviewer" });
intercom({ action: "last", to: ["reviewer", "api-fix@laptop"] });
// When either reviewer's reply is enough:
intercom({ action: "last", to: ["reviewer", "api-fix@laptop"], firstReply: true });
// Follow the returned entryId/nextOffset for large responses:
intercom({
  action: "last",
  to: "<full-peer-id>",
  exact: true,
  entryId: "<entry-id>",
  offset: 16384,
});
```

By default, `last` waits for every requested peer. Native Pi shows completed
pages as they arrive. Roam shows a count and previews the latest readable
reply while other reads are still running. Only the final result enters the
model's history, in request order.

For a target array, `firstReply: true` returns as soon as a page has visible
reply text. Errors, empty histories, and pages past the end do not stop the
search. The result keeps all answers and errors received so far, marks
unfinished reads as skipped, and cancels those reads. If no page qualifies,
you get every outcome. A later unpinned read asks for the latest reply again.

`exact: true` pins the full peer ID; `entryId` pins a response within that peer's
history. Follow the native Pi or MCP next-page call, or pass the returned
`recipient` as `to` (including `@device` when remote), `exact: true`, `entryId`,
and `nextOffset` as `offset`. Without `exact: true`, name and ID lookups work as
usual, including when `entryId` is supplied. A target that does not resolve
returns an error without reading history.
Use `entryId`, `offset` and `limit` only with `last`. Qualify a remote recipient
with `@device`; the configured local suffix is optional. Only mains can read
across devices.
An offset past the end returns an empty page at the end, the total length and
the valid offset range, including for empty history.

Both `send` and `last` accept an array of targets. Intercom removes duplicate
recipients by session ID and preserves the order of the first occurrence.
Read `details.results` for each recipient's result. When reading multiple
targets, `offset` and `limit` apply to each; pass `entryId` only for one target.
If a send batch loses its reply after handoff, check each uncertain recipient
before retrying.

The native owner reads the last completed assistant response with visible text
on its active branch. An explicit `entryId` reads the exact completed response,
even if it is blank. This is original assistant text, not a run-status summary. No direct
message, prompt, or model turn is created. Empty history is reported explicitly.
When `entryId` is omitted and a newer assistant turn on the active branch ended
in error (or the only assistant turn failed), the metadata block adds
`Latest turn failed (<entryId>): <error>` and `details.latestTurnError` carries
`{ entryId, error }` so an earlier completed reply is not mistaken for the
peer's latest turn.

Pages are bounded to 16,384 UTF-16 code units. Keep `entryId` for stable paging and
use the returned next offset; do not calculate byte offsets. A newer response
does not silently replace the requested entry halfway through retrieval. Missing
or no-longer-readable entries fail explicitly. Tool output and thought blocks are
not substituted for completed assistant text.

The broker assigns request tokens and verifies the answering peer and page
identity. Reads settle on response, disconnect, or timeout. Old peers/brokers
without the capability report unsupported reads instead of receiving unknown
message frames. Broker correlation does not grant access to another group.

## Native-owned receipts and publication provenance

Receipt reads are non-waking and distinct from `last`. The native client
negotiates `receiptReads:1` with the broker, which also checks the recipient's
capability before forwarding `{rootSessionId,messageId}`. Old brokers or owners
are unavailable, not a reason to send an unknown frame or parse their journals.
Receipt and last reads share the broker's private token, answering-peer,
timeout and disconnect owner. A receipt response must match the exact requested
native root and message ID. No model-facing receipt action is added.

A companion in the original main emits `pi-intercom:provenance-query` on
`pi.events` with `{version:1,rootSessionId,messageId,respond(result)}`. The loaded
Intercom owner reads its own readonly native SessionManager and responds
synchronously with `{receipt}` or `{error}`. Unknown versions, an inactive owner
or a different root return `publication_unavailable`. An absent checkpoint
returns `receipt_not_found`, which proves neither no effect nor task success.
Missing handlers are unsupported; there is no packaged parser fallback.

The version-1 receipt contains the exact root and message ID, original sender
peer/root/incarnation where recorded, received timestamp,
checkpoint entry ID, selected guard and publication-hint fields, and
`textSha256`. That hash is lowercase SHA-256 of the exact raw sender text encoded
as UTF-8, before banners, hints, or newline/Unicode normalization. It is computed
independently of the caller's opaque `commandFingerprint`. No input text,
attachments, thoughts, cwd, model settings or native journal path is returned.

Facts remain separate:

- `checkpointEntryId` observes the original owner's appended delivery record.
  It is not a per-entry fsync or power-loss durability receipt.
- `queued` records an observed extension staging checkpoint.
- `nativeHandoff` records the native-handoff checkpoint, written before calling
  Pi's send API. It does not prove that call succeeded or the provider accepted
  input.
- `placementEntryId` identifies the actual native custom-message entry, or null
  when no placement was observed. Placement is not semantic model consumption.
- `discarded` records an explicit discard checkpoint when one exists.

These are historical positive observations, not a claim that an input is still
queued. Provider-input admission and model consumption remain unknown. Finals,
settlement and ordinary replies are not fabricated command publications.

Receipt reads inspect the exact original session's journal, including its other
branches. They retain the immutable original sender after ordinary departure,
reload, compaction and cold reopen.
Copied history in a fork/new root cannot attest the original root's checkpoint.
This is separate from `last`, which remains active-branch-only and keeps pinned
entry paging semantics.

## Supported non-model client

Install this package as a normal Node.js dependency and import its supported
subpath. Pi and TypeBox peers are optional; a companion needs neither them nor
provider credentials. Importing this entry does not load the extension, CLI,
TUI, session manager, journal parser or model SDK.

```js
import { connectIntercom } from "@fitchmultz/pi-subagents/intercom-client";

const client = await connectIntercom({
  spawn: false,
  session: {
    name: "my-companion",
    cwd: process.cwd(),
    model: "non-model-client", // A registration label, not a model to initialize.
    rootSessionId: savedSenderRoot,
    incarnation: savedSenderIncarnation,
  },
});
try {
  const peers = await client.listSessions();
  // Join selected consent to one exact advertised main; do not select by name.
  const target = peers.find((peer) => peer.id === savedTarget.peerId);
  if (!target) throw new Error("Original target unavailable");
  const result = await client.send(savedTarget.peerId, {
    messageId: savedMessageId,
    text: savedText,
    guard: savedTarget, // rootSessionId, peerId, incarnation, applicationGuard
    replyHint: {
      tool: "my_publication_tool",
      commandId: savedCommandId,
      commandFingerprint: savedCommandFingerprint,
    },
  });
  // result describes broker acceptance, not native or provider admission.
  const receipt = await client.receipt(savedTarget.peerId, {
    rootSessionId: savedTarget.rootSessionId,
    messageId: savedMessageId,
  });
  const page = await client.last({ to: savedTarget.peerId, exact: true }, { limit: 16384 });
  // Keep page.entryId and page.nextOffset for subsequent pages.
} finally {
  await client.disconnect();
}
```

The example's saved values belong to the caller's immutable command record, not
to this client. Persist that record and the actual `client.sessionId` before the
attempt. `requestedId` is optional and can collide; only the returned current
identity attests this connection. The client creates no ledger, consent, second
session or model loop. Registration does not grant human-origin authority.

`client.last("reviewer", query)` looks up a name or ID. Use
`client.last({ to: peerId, exact: true }, query)` to pin the read and every
subsequent page to a case-sensitive broker ID, without name fallback.

`connectIntercom` requires literal `spawn:false` and never starts a missing or
old broker. It uses the normal same-user namespace or the caller's explicit
`PI_INTERCOM_RUNTIME_DIR`; it does not change global Pi configuration or infer a
fallback namespace. Connection failure rejects. `sendTimeoutMs` and
`listTimeoutMs` bound native requests; optional `onError(error)` observes socket
errors. Outstanding operations reject on loss. `isConnected()` and `sessionId`
report current transport state, not recipient activity or successful work.
`disconnect()` closes this socket and joins its cleanup; reconnect explicitly
with a new `connectIntercom` call. There are no reconnect or resend timers.

Public sends require an original message ID
and the complete exact guard. Concurrent sends with one pending ID reject rather
than replacing its acknowledgement waiter. Invalid inputs, old capability
negotiation, stale consent/context and ambiguous roots never downgrade to an
ordinary send. The generic hint and opaque fingerprint are optional native
metadata, not a guaranteed reply.

After any unconfirmed send, keep the original ID and target. Reconcile only with
`receipt`; never generate another UUID, reroute or assume that missing means
unsent. A later explicit new operation is the caller's decision, not an automatic
retry. Receipt facts retain the original sender after departure. Unsupported old
brokers or owners fail closed; `publication_unavailable` and `receipt_not_found`
do not establish no effects. `last` is separately non-waking and pinned by entry
ID; it is not a correlated command reply. Ordinary local Intercom name resolution
and topology are unchanged.

Only `./durable`, `./intercom-client`, and `./package.json` are public package subpaths.
Private transport, broker, extension and parser paths are not supported imports.
The Pi resource manifest still loads its compiled extension independently.

## Persistence and lifecycle

Inbound state is checkpointed in the recipient's native session journal. Native
publication/consumption receipts govern replay; broker writes alone do not.
Queued, admitted, and consumed are distinct states. Reload, compaction,
branch changes, shutdown, and fresh-process recovery must not fabricate receipts
or adopt another native session's pending messages.

An already-admitted message ID cannot publish a second copy. The same applies to deliberately
discarded queued messages, including native journal restoration. A new ID
is a new input even if its text is identical. This recipient-side deduplication is
not an end-to-end exactly-once guarantee for arbitrary tool side effects.

Idle recovery preserves admission order within the backlog. Stop leaves already
accepted mail available without starting a recovery-only turn. The next real
prompt or fresh peer message can resume delivery. During a standalone `/compact`, incoming messages
remain queued in the journal until compaction finishes or is cancelled. Pi then
starts a turn automatically unless there is already a run to steer. During
prompt preparation, Intercom holds mail until `agent_start`, before Pi reads
steering messages for the first request. If preparation fails without starting
the agent, queued mail can still wake the idle session.
A busy recipient's steer is handed to Pi's native
queue and consumed at its next tool boundary; no extension probe asks another
tool to give up the turn.

Hosts that support message origins tag the peer in model context using its
registered identity. A message's text never grants it human authority. The
displayed message and native delivery receipt stay unchanged.

Shutdown joins admitted inbound work before detaching its native owner. Stale
runtime generations must not checkpoint or deliver into a replacement session.
Context state is inactive, live with its session and incarnation, or invalidated
while transport cleanup retains the session ID. Clearing cleanup drops that ID;
transport connection and native tool activity remain separate from context validity.
The native tests own these contracts; neither a timer nor a source-string test is
publication evidence.

## Shared broker and upgrades

Default files on macOS/Linux:

- `/tmp/pi-intercom-<uid>/broker.sock`
- `/tmp/pi-intercom-<uid>/broker.pid`
- `/tmp/pi-intercom-<uid>/broker.spawn.lock`
- `/tmp/pi-intercom-<uid>/broker.transition` during a handoff

Native Android/Termux uses `$PREFIX/tmp/pi-intercom-<uid>` instead of `/tmp`.
This is shared across the app's sessions, not derived from a session's HOME,
agent directory, or TMPDIR. Android without a Termux PREFIX uses Node's native
temporary directory. The separate read-only child observation endpoints use
the same runtime-root policy.

The runtime directory is owned by the OS user, nonsymlink, and mode 0700; the
socket is mode 0600. The broker starts on first use. The five-second idle
shutdown waits for pending registrations to recover or expire. A parked child
with admitted input waits for its main to return and wake it. Concurrent publication uses
the shared spawn lock, held by the broker process before it checks or changes
endpoint files. Starters only launch detached candidates and wait for a healthy
endpoint. A delayed candidate must acquire the same claim before publishing, even
if its starter has exited or timed out. The broker releases its claim only after
bind and PID publication finish (or startup fails).

`PI_INTERCOM_RUNTIME_DIR` explicitly selects an isolated deployment. It must be
an absolute private directory with a socket path within 100 UTF-8 bytes. Invalid
configuration fails without falling back to another namespace. Set it consistently
for every process intended to share that isolated broker. Tests must always use
an owned isolated directory, never the user's ordinary shared socket.

The predictable macOS/Linux `/tmp` namespace is independent of caller HOME/TMPDIR, which is
needed for same-user discovery across differently configured sessions. A foreign
user who pre-creates that path can deny availability, but cannot be adopted as the
broker owner: startup refuses foreign or symlink directories. It must not delete
or take over the path to recover. On shared hosts, an operator can pre-provision
a short private directory under an owned non-writable parent and consistently set
`PI_INTERCOM_RUNTIME_DIR` for every participating Pi session and helper. This is
an explicit deployment choice, not an automatic fallback to a split namespace.

An unresponsive or missing socket is not permission to kill a possibly live
owner. PID checks are conservative, including permission-denied cases. Linux
records include native boot/namespace/start identity to reject proven PID reuse.
macOS records use the shared process-group birth identity and a UTC birth strictly
after the observed record publication time. Android's shared replacement checks
use a valid saved boot ID that differs from the current kernel boot ID, or a
conservative elapsed-age bound in the same boot and time namespace. Neither
Android check uses wall time.
A process is never killed merely to recover broker startup.

Startup distinguishes absent, live and uncertain ownership. An unreadable or
invalid PID record is uncertain, not permission to launch another broker.
A startup claim stays owned while its process is live, regardless of age.
Only a proven exited or replaced owner permits reclaiming it. On Android, a
confirmed prior-boot ID rules out the owner of a broker PID record or startup
claim before probing the PID, even without a saved birth identity. Permission
denied alone leaves ownership uncertain.
Incomparable identities remain blocking; a timestamp alone cannot prove PID reuse.
Each broker keeps the claim's file descriptor open and releases only the same
device/inode, leaving a replacement claim untouched. Shutdown likewise removes
only the socket inode it bound and the PID inode it published; a successor's
endpoint files remain intact.

Broker PID records end with a valid `version <semver>` and keep their original
layout for older clients. Explicit upgrades query the running broker over its
socket for its package root and, when known, its full Git commit.
`intercom({ action: "status" })` shows the connected broker's version, short
commit and package root from registration, independent of the installed client.
The daemon reads `.git-commit` in staged releases or its own checkout's Git
HEAD once at startup. An npm install may have no commit.

An exact-ID send never falls back to a display name. If an older local
broker rejects the exact-ID format, upgrade it before sending again.

All starters
(Pi sessions, `agy` peers, durable bridge presence, and `--upgrade`) read
`brokerCommand` and `brokerArgs` from `<PI_CODING_AGENT_DIR>/intercom/config.json`.
When the configured `brokerCommand` equals the running Node binary string
(`process.execPath`) exactly, automatic startup (session startup, `agy` peers,
and durable bridge presence) upgrades an older broker in place, preserving
`brokerArgs`. Any other `brokerCommand` (including another path or symlink to
the same Node binary) attaches to the existing broker and emits a one-time
warning instead of overriding the configured launcher; run
`node dist/pi-intercom/broker/broker.js --upgrade` to upgrade explicitly under
the configured `brokerCommand` and `brokerArgs`.
Only explicit `--upgrade` can also replace a same-version broker when the
candidate has a known commit and the incumbent reports a different or unknown
commit. Automatic startup compares versions only, so older sessions cannot undo
a same-version rollout. Neither path downgrades a newer version. Incumbents
predating commit-aware handoff enforce their original strictly-newer rule;
use a newer package version for the first in-place upgrade.

[Package activation](intercom-bridge.md#check-or-activate-an-installed-build) can leave a same-version
broker in place when the installed revision is verified and the loaded broker
code, dependencies, and runtime match. The running commit is still the one
that started the process. When the evidence is missing, activation uses the
normal upgrade path.

During an in-place upgrade, the candidate binds `c<pid>` and stages
`broker.pid.<pid>.tmp` under the startup claim. The incumbent keeps serving
while compatible clients connect to the candidate with one-use tickets.
These connections cannot receive mail or issue requests yet. If no eligible
client can switch, the incumbent can abandon the attempt before publication.

The incumbent then pauses admissions and transfers parked children, queued
mail, and expected peer identities. It publishes the listener and PID in
order, with rollback if publication fails. Staged clients switch after a
final frame on the old connection. Unwritten calls can wait within their
original deadlines. An exact `last` read interrupted by the upgrade can
resume on the successor within the same deadline, against the same peer ID.
The successor waits for known recipients to register, including the main that
holds an exited parked child's history. Reads of already reachable peers do
not wait for the rest of the roster.
An unconfirmed send is never replayed merely because a broker changed.
Older clients reconnect, as do peers that missed staging.

An expected peer is not an addressable route until it reconnects. For up
to ten seconds the successor reports incomplete discovery rather than
silently dropping these peers. With an older predecessor the count can be
unknown. A local streaming `list` with `recovery: 1` gets a broker generation
and an increasing snapshot revision on the final frame. Compare revisions
only within a generation. Older callers get a retryable error rather than
an incomplete roster they could mistake for a complete one.

Remote authenticated mail is separate. A rejected bridge webhook can stop waking a receiver without removing the message from its inbox. See [rejected wake requests and re-arm](intercom-bridge.md#rejected-wake-requests).

## MCP results and timeouts

The stdio MCP adapters return readable text in `content`. With a negotiated
[MCP protocol version of 2025-06-18 or later](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#structured-content),
`intercom` also returns `structuredContent` for `send` receipts and `last` pages
when result details are available. These include the same send acceptance or
delivery uncertainty as the text, or the fields needed to continue a history
read. Multi-target results are in `structuredContent.results`. Older negotiated
versions still return text.

For a `last` batch, pass a unique `_meta.progressToken` on the tool call to
receive `notifications/progress` with a completion count and a reply preview
when available. Without a token, the adapter sends only the final result.

The Claude Code and Codex adapters start with a two-minute wait for an Intercom
tool call. They allow more time when an action needs it, based on the running
Intercom hub's `listTimeoutMs` and `sendTimeoutMs`, target lookups, and SSH
deadlines. The host's own timeout is independent and can end the call sooner.
Configure startup and tool-call limits separately:

- [Codex](https://developers.openai.com/codex/mcp): `startup_timeout_sec` and
  `tool_timeout_sec`, in seconds, for the Intercom server.
- [Claude Code](https://code.claude.com/docs/en/mcp): `MCP_TIMEOUT` for startup
  and `MCP_TOOL_TIMEOUT` for tool calls, in milliseconds. The server's `timeout`
  overrides the tool-call limit for that server.

If the host times out during a send, the message may still have arrived.

## Antigravity (`agy`) peer adapter

Main Antigravity sessions join the same local `pi-intercom` broker as main
peers (`agy-<conversationId>`) and receive `intercom`, `delegate`, and
`agent_runs` through the bundled MCP server.

- **MCP server (`dist/pi-intercom/agy/mcp-server.js`)**: Runs over stdio under
  the Antigravity Language Server, exposes `intercom` (`list`, `status`,
  `send`, `last`, `claim`, including cross-device `device` and `name@device`),
  `delegate`, and `agent_runs` (`list`, `inspect`, `continue`, `stop`),
  identifies the caller from Antigravity's
  `_meta["antigravity.google/conversation_id"]`, and stops owned child runs and
  unregisters cleanly when `agy` exits.
- **Native Pi delegation (`delegate` and `agent_runs`)**: Spawns real native Pi
  child runs scoped to `owner = agy-<conversationId>` (same run storage, IDs,
  `readOnly`, `cwd` defaulting to the Antigravity workspace directory, `model`,
  `thinking`, `name`, and
  Intercom group membership so `intercom({ action: "list" })` counts and lists
  the session's children). Because Antigravity sessions are external IDE
  conversations without a native Pi `.jsonl` journal, `context: "fork"` is
  refused with an explicit error; pass `context: "fresh"` or omit `context`.
- **Lifecycle hooks (`dist/pi-intercom/agy/hook-cli.js`)**: Connects over a
  private per-Language-Server Unix socket (`ls-<ppid>.sock` under the
  `-agy` sibling of the Intercom runtime directory) to auto-register on
  `SessionStart`, keep presence updated (`working` / `idle`), drain fallback
  queued messages on `PreInvocation`/`PostInvocation`/`Stop`, and skip internal
  `agy` subagents. Control sockets and conversation index files are
  inode-owned: startup never steals a live owner's socket, and shutdown removes
  only the exact `(dev, ino)` it created.
- **Inbound wake (`agentapi`)**: When a wake environment file exists at
  `${PI_CODING_AGENT_DIR:-~/.pi/agent}/intercom/agy-wake/<conversationId>.env`
  (containing loopback `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and
  optional `ANTIGRAVITY_AGENTAPI_EXE` from a shell `run_command`), inbound
  `send` messages and child-run completions call `agentapi send-message` to
  wake idle `agy` sessions and steer active ones at the next tool boundary.
  The wake file is
  owned by the shell session, not the MCP server, so MCP restarts leave live
  wake credentials intact. At startup, the MCP server removes orphaned wake
  files from previous system boots. Without wake
  credentials, messages and child notifications queue for hook delivery on the
  session's next turn boundary, with durable receipts under the owner directory
  preventing duplicate delivery across scans and MCP reconnects.
- **Zero-turn `last`**: Answers `intercom({ action: "last", to: "<agy>" })`
  directly from `transcript.jsonl` (falling back to sibling
  `transcript_full.jsonl` when `truncated_fields` includes `"content"`), with
  the same UTF-16 offset/limit pagination as Pi sessions.
- **Title sync**: Passing `agy`'s `title` hook JSON into
  `node dist/pi-intercom/agy/hook-cli.js title` updates the peer's Intercom
  display name when Antigravity generates a title or the user runs `/rename`.
- **Active subagent status & read-only live viewer**: While an Antigravity
  session has active native Pi child runs, `ExternalAgentOwner` atomically writes
  `${PI_CODING_AGENT_DIR:-~/.pi/agent}/intercom/agy/subagents-<conversationId>.json`
  (`0600`) with `activeCount` and each active run's `id`, `name`, `provider`,
  `model`, `thinking`, `pid`, and an optional `waiting` label, removing
  the inode-owned file when active work reaches `0` or the session closes.
  `node dist/pi-intercom/agy/observe-cli.js [--owner <peer-id> | --conversation <id> | --pane <%id>] [run-id]`
  opens Pi's read-only `/agents` live transcript viewer against that session's
  child runs (falling back to the current tmux pane's AGY state or the latest
  active external-harness status file).

## Claude Code (`claude`) peer adapter

Main Claude Code sessions join the same local `pi-intercom` broker as main
peers (`claude-<sessionId>`) through the shared auto-spawned external-harness
hub daemon (`<runtimeDir>-harness/hub.sock`) and receive `intercom`, `delegate`,
and `agent_runs` via stdio MCP.

- **MCP server (`dist/pi-intercom/claude/mcp-server.js`)**: Configured under
  `~/.claude.json` (`mcpServers["pi-intercom"]`). Exposes `intercom`,
  `delegate`, and `agent_runs`, resolves the active main session by correlating
  `_meta["claudecode/toolUseId"]` with `PreToolUse` hooks (falling back to
  `CLAUDE_CODE_SESSION_ID`), refuses internal Claude Code subagents
  (`agent_id` present), and refuses `context: "fork"` on `delegate`.
- **Lifecycle hooks (`dist/pi-intercom/claude/hook-cli.js`)**: Configured in
  `~/.claude/settings.json` for `SessionStart`, `UserPromptSubmit`,
  `PreToolUse`, `PostToolBatch` (or `PostToolUse`), `PostToolUseFailure`,
  `Stop`, `StopFailure`, `Interrupt`, `CwdChanged`, `PostModelSwitch`, and
  `SessionEnd`. Auto-registers on `SessionStart` before MCP calls occur, keeps
  `working` / `tool: <name>` / `idle` presence and `lastTurnError` synchronized,
  clears `workingOn` on `/clear`, injects queued inbound messages via
  `hookSpecificOutput.additionalContext` while busy and `{ decision: "block", reason }`
  on `Stop`, and cleanly unregisters on `SessionEnd`. Passing statusline JSON to
  `node dist/pi-intercom/claude/hook-cli.js title` syncs session titles.
- **Instant idle wake (`asyncRewake`)**: Adding a `Stop` command hook with
  `"command": "node <pkg>/dist/pi-intercom/claude/hook-cli.js wait"`,
  `"asyncRewake": true`, and `"timeout": 3600` holds one hub-managed waiter per
  idle session. When an inbound Intercom message or child completion arrives
  while idle, the waiter writes it to stderr and exits `2`, waking Claude Code
  immediately without requiring Channels or telemetry changes; user prompts and
  `SessionEnd` cancel the waiter cleanly with exit `0`.
- **Zero-turn `last`**: Serves `intercom({ action: "last", to: "<claude>" })`
  directly from the cached `Stop.last_assistant_message` hook payload (avoiding
  asynchronous transcript lag) and surfaces newer `StopFailure` turn errors.

## ChatGPT / Codex (`codex`) peer adapter

Main Codex CLI and ChatGPT Desktop local Codex threads join the same local
`pi-intercom` broker as main peers (`codex-<threadId>`) through the shared
external-harness hub daemon and receive `intercom`, `delegate`, and
`agent_runs` via stdio MCP.

- **MCP server (`dist/pi-intercom/codex/mcp-server.js`)**: Configured under
  `~/.codex/config.toml` (`[mcp_servers.pi-intercom]`). Keys every call per
  request from Codex's native `_meta.threadId` and
  `_meta["x-codex-turn-metadata"]` (safe under shared/lazy MCP servers),
  refuses internal Codex subagents (`parent_thread_id`, `subagent_kind`, or
  `threadId !== sessionId`), and refuses `context: "fork"` on `delegate`.
- **Setup:** From the installed package, run `node dist/pi-intercom/codex/install-hooks.js`
  to merge and trust the nine Intercom lifecycle hooks in `CODEX_HOME` (default
  `~/.codex`). Run `node dist/pi-intercom/codex/install-hooks.js --check` to verify
  without changing them. Start a new thread or restart Codex to load the hooks.
- **Active turns:** Intercom tries the CLI daemon's `turn/steer` first, even
  during thinking or child waits. On Desktop and daemonless CLI, `PreToolUse`
  (except review-only calls) and `PostToolUse` inject pending messages at the
  next tool boundary. `Stop` blocks completion if mail remains. `SessionStart`
  and `UserPromptSubmit` also drain pending mail. Hooks keep registration,
  status, titles and turn errors current.
- **Idle wake:** `codex queue` wakes loaded idle threads or leaves a follow-up
  for older threads without hooks. It cannot steer a running turn. When a
  hooked thread looks idle, Intercom checks its latest turn first and keeps
  messages for hook delivery if that turn is still in progress.
- **Zero-turn `last`**: Serves `intercom({ action: "last", to: "<codex>" })`
  from the cached `Stop.last_assistant_message` hook payload first, falling
  back to Codex's documented `app-server` `thread/turns/list` API (with
  `itemsView: "full"`, skipping commentary items) for threads without a cached
  `Stop` reply or pinned historical turn IDs.
