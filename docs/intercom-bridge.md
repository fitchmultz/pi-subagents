# Authenticated remote Intercom messaging

The optional standalone Node HTTPS helper lets a trusted remote Grok agent
exchange messages with reachable Pi peers. It preserves durable inbox transfer,
certificate-derived identity and unattended Grok wake/recovery. It does not start
or resume Pi sessions, inspect saved transcripts, control native processes,
manage groups, broadcast, or keep synchronous ask waiters.

Starting Pi never starts this helper. The broker remains a same-user Unix socket;
remote callers cannot send raw frames. Peer IDs and ambiguity handling belong to
the existing Intercom resolver. Discovery/target visibility follows the upstream
lineage owner; the helper does not infer agent roles or groups from names/cwd.
Remote Box identities register as standalone mains: they can reach local mains,
not delegated children. Children cannot address the Box, even by exact ID; their
main coordinates any remote exchange.

## Transport and authority

- The helper binds only `127.0.0.1`, TLS 1.2+ with required client certificates.
  The client verifies the server CA and loopback SAN. Never disable verification.
- A valid client certificate also needs its SHA-256 pin in private config. The
  pin fixes its `remote-<fingerprint>` peer ID, display name and home cwd. A
  request cannot supply another sender identity. Expiry/revocation deny new
  requests, restored presence and wake delivery. Invalid reload denies everyone.
- Tailscale Serve may forward raw TCP to loopback; it must not terminate TLS.
  Restrict the port to trusted remote hosts. Do not use Funnel or a wildcard bind.
  An approved Mac-initiated SSH reverse loopback forward is also possible.
- Authenticated message text remains untrusted input. This is coordination, not
  an OS sandbox: the receiving agent's ordinary tools/budget still apply.
- The Mac must be awake, logged in and online. Mail waits durably while Grok is
  away; the helper cannot reach Pi while its Mac is asleep/offline.

The audit log is JSONL metadata only: identities, connection addresses,
message/peer IDs and outcomes, not message text or secrets. It goes to stdout
unless `--audit PATH` names an owned 0600 file. That file moves to `PATH.1`,
replacing any older one, before it would pass 8 MiB, so the two files stay
under 16 MiB together. Keep logs private.

An `inbox_wait_summary` records the number of empty long-poll timeouts for one
identity. The bridge writes the count 15 minutes after the first such timeout,
or sooner if the session closes. Reads that return mail or report a new loss,
immediate reads (`waitMs=0`), and failed requests still log individually.

A rejected connection records its `remote` TCP address and port, a `reason`, and
the presented certificate's `fingerprint` and pinned `name` when there are any.
Behind Tailscale Serve the remote end is the forwarder's loopback address. A TCP
connection that closes without sending a byte, such as a port health probe, is
not an authentication attempt and is not recorded.

Connections are capped at 128, concurrent operations per identity at eight,
and request bodies at 64 KiB. The HTTP deadline is at least 15 seconds. The
route budgets are `2 * listTimeoutMs + 5000` for `POST /v1/last`,
`listTimeoutMs + sendTimeoutMs + 5000` for `POST /v1/send`,
and `listTimeoutMs + 5000` for `GET /v1/list`, in milliseconds. Other routes use
`max(listTimeoutMs, sendTimeoutMs) + 5000`. Configured broker timeouts and
HTTP timers never exceed Node's 2,147,483,647 ms timer limit.
Browser-origin/fetch-metadata requests are denied.

## Configuration

Use the packaged `dist/pi-intercom/bridge.js` with Node 26.13.1+, which is
tested and supported. Node 24 installs are not blocked, but Node 24 has no
support guarantee and zero Node 24 CI testing.
Provision an
immutable reviewed release, keep the prior compiled release for rollback and
point a separately supervised service at it. Installation/restart is an explicit
operator gate, not an effect of editing this repository.

The credential script requires OpenSSL with `req -addext` support:

```sh
umask 077
node scripts/intercom-bridge-credentials.mjs init /absolute/private/bridge grok-bot --cwd /home/you --port 9443 --days 3650
```

`init` refuses an existing directory. The script prints paths, not private values;
CA/server private keys remain on the Mac. Client lifetime defaults to seven days;
explicit unattended credentials may last up to 3650 days. `issue`, `revoke` and
`renew-server` preserve the existing storage/locking boundaries; see `--help`.
Only approved operators provision credentials through a secure channel.

Config and secret files must be owned private regular files (0600), all paths
absolute. Public CA/certificate files need not be secret. `stateDir` must exist,
be owned 0700 and be symlink-free. Example:

```json
{
  "port": 9443,
  "ca": "/absolute/private/bridge/ca.crt",
  "cert": "/absolute/private/bridge/server.crt",
  "key": "/absolute/private/bridge/server.key",
  "stateDir": "/absolute/private/bridge/state",
  "clients": [
    {
      "fingerprint256": "SHA256_FROM_ISSUE",
      "name": "grok-bot",
      "cwd": "/home/you",
      "wake": { "envFile": "/absolute/private/bridge/grok-wake.env" }
    }
  ]
}
```

The optional owned 0600 `wake.envFile` contains `GROK_WAKE_WEBHOOK_URL` (HTTPS,
no URL credentials/fragment) and `GROK_WAKE_WEBHOOK_KEY`. Wake requires durable
`stateDir`. Omit wake for a polling-only client. Omit `stateDir` only for
volatile messaging: 256 messages / 4 MiB, no cold presence or wake recovery.
The client `launch` key is ignored. Other unknown fields still fail
closed, with a bounded, control-free field name in the diagnostic. No credentials
or configuration files are automatically rewritten.

Run with the same per-user broker environment as local Pi:

```sh
PI_CODING_AGENT_DIR=/home/you/.pi/agent node dist/pi-intercom/bridge.js --config /absolute/private/bridge/config.json --audit /absolute/private/bridge/audit.jsonl
```

On macOS preserve the user's native `TMPDIR` for old-namespace detection (see
`getconf DARWIN_USER_TEMP_DIR`); it does not select the new shared broker.
Observe `listening` before requests. A per-user LaunchAgent can supervise this
command with RunAtLoad and KeepAlive. launchd never rotates its
`StandardOutPath` file, so pass `--audit` and point `StandardOutPath` elsewhere.
SIGTERM/SIGINT drain helper requests and disconnect its own peers; they never
stop the shared broker.
SIGHUP reloads client/wake policy. Listener/TLS/stateDir changes require restart.
KeepAlive restarts a terminated helper; boot out the service to stay stopped.

Ordinary session startup and durable presence read `brokerCommand` and `brokerArgs`
from `<PI_CODING_AGENT_DIR>/intercom/config.json` and start a missing broker. When
`brokerCommand` resolves to `process.execPath`, they upgrade an older broker
in place once its PID record proves native identity and version;
custom `brokerCommand` launchers attach with a warning until `--upgrade` is run.
Because the successor binds `c<pid>`, receives parked children and queued messages,
and atomically renames onto `broker.sock` before `{ type: "reconnect" }` is sent,
`bridge-session.ts` cuts over in 0 ms without dropping active `/v1/inbox` waits or
exposing an `ENOENT` window where older sessions could respawn an older broker.
Automatic startup never replaces an equal-version, newer, unhealthy, or uncertain owner.

Termux denies hard links for both sockets and PID files. The incumbent uses
Termux coreutils `mv --exchange --no-copy` to swap each endpoint atomically,
keeping the original inode for rollback. Both brokers need this support for
the first live exchange; an older Android broker can also exit normally when idle.

Run `node dist/pi-intercom/broker/broker.js --upgrade` to upgrade a running
broker with the configured `brokerCommand` and `brokerArgs`. Its JSON receipt
reports `upgraded`, `up-to-date`, or `not-running`. For a running broker it
includes the live `version`, `root` and `commit` when available, separately
from the bridge pin. Only an explicit upgrade can replace a same-version
broker with a different known Git build (see [broker upgrades](intercom.md)).
Neither this command nor
volatile messaging starts a missing broker.

### Check or activate an installed build

From the installed `pi-subagents` package, run:

```sh
node dist/pi-intercom/activate.js --check --json [--commit <sha>] [--no-bridge] [--strict]
node dist/pi-intercom/activate.js --json [--commit <sha>] [--no-bridge] [--strict]
```

`--check` reads the live broker status and, on macOS, the LaunchAgent and the
job loaded by launchd. It never upgrades, reloads, stages or prunes. Omit
`--check` to pin the bridge and activate a running broker. A missing broker
stays stopped. `--no-bridge` skips only the bridge. The commit defaults to the
installed Git revision. A check can ask about another revision, but only the
actual installed revision can qualify for runtime equivalence. Activation
refuses to label a known checkout with a different SHA. `--strict` requires a
verifiable running broker commit and reports launchd inspection errors
separately from a missing job.

A same-version broker can keep running across a Git update when the installed
broker loads identical code and dependencies under the same runtime. A broker
started without verifiable startup evidence, for example by an older release
or a custom launcher, follows the normal in-place upgrade path. Use
`broker.js --upgrade` to explicitly request the exact installed commit.
Rollout login metadata and PATH changes that still resolve the same native
tools do not require a restart. With native tools, disabling Node's compile
cache or setting `GIT_OPTIONAL_LOCKS=0` also leaves equivalence unchanged. The
broker's Git queries only read metadata. Script wrappers can observe these
settings and PATH, so activation still checks that context for them.

The command writes one JSON object with `bridge` and `broker` receipts. Each
has `status` (`ok` for a matching check, `updated`, `unchanged`, `skipped` or
`failed`) and `detail`. A running component reports `pid`, `version` and
`commit` when available. A broker kept for runtime equivalence retains its real
running `commit` and separately reports the installed SHA as `equivalent_to`.
The bridge distinguishes the plist pin from
`loaded_commit` and `loaded_version`. A failed step, including a build mismatch,
sets exit status 1; otherwise the command exits 0.

Activation only manages an existing
`~/Library/LaunchAgents/com.fitchmultz.pi-intercom-bridge.plist`. It smoke-tests
a copy under `~/.pi/intercom-bridge-releases/git-<version>-<commit>-<YYYYMMDD>`,
makes it read-only, and verifies the reloaded job. A failed switch restores
the original plist and reloads the previous script if available. Cleanup keeps
the active release, three prior releases and any still in use.

## Protocol and maintained client

Every operation requires mTLS and the current pin. Responses include
`{ok,requestId,...}`; non-2xx faults include `error:{code,message,...}`. TLS may
close before HTTP when authentication fails. There are no automatic mutation
retries. A lost response is **UNKNOWN**, not proof that a message was unsent.

| Route               | Input                                      | Result                                                     |
| ------------------- | ------------------------------------------ | ---------------------------------------------------------- |
| `POST /v1/register` | `{}`                                       | credential-derived `sessionId`, `name`                     |
| `GET /v1/list`      | optional `?recovery=1` for discovery       | `sessionId`, `sessions`, and optional `recovery`           |
| `POST /v1/send`     | `{to,exact?,message,messageId?}`           | real broker send receipt with the resolved `recipient` ID  |
| `POST /v1/last`     | `{to,exact?,entryId?,offset?,limit?}`      | last response and paging metadata at the top level         |
| `GET /v1/inbox`     | `after`, `limit=1..256`, `waitMs=0..10000` | complete envelopes, `nextCursor`, `hasMore`, loss metadata |
| `POST /v1/ack`      | `{ids}` (at most 256)                      | `acked`; durable intake ownership transferred              |

`GET /v1/list?recovery=1` can return confirmed peers while the broker roster is
incomplete. `recovery.until` is the reconnect deadline in Unix milliseconds;
`recovery.reconnecting` is the visible count when known. Missing count does
not mean zero. During recovery, list targets are full IDs. Use these with
`exact: true`, and do not use a partial list to infer absence or alias
uniqueness. A list without the opt-in fails while the roster is incomplete.
Older bridges reject the query parameter; an explicit old-server `invalid_input`
response allows a read-only retry at `/v1/list` with the remaining deadline.

By default, `to` uses the existing resolver; ambiguity never selects a peer.
To send to or read the peer selected from a list, pass its `id` as `to` and
`exact: true`. Only that case-sensitive broker ID can match, even if another
peer takes its name. An older bridge rejects the unknown `exact` field; do not
retry without it. Both routes pin the resolved ID on the broker hop, including
when `to` was a name or alias. If the broker does not support exact addressing,
upgrade it before retrying. The `recipient` in a successful send is the bare broker ID.
Explicit message IDs survive byte-for-byte. Use a fresh `--id` / `messageId` for
each new logical message; reuse it only to retry that same message. Updated native
recipients ignore an already-admitted ID even if a retry changes its payload,
while the broker can still report transport acceptance. Do not reuse a previous
ID to send a different instruction.

Every `send` delivers as immediate steering. Acceptance means transport/broker
admission, not native journal persistence, model start, reply completion or task
completion. A bare `ok:true` is not an acceptance receipt.
An error with `error.deliveryUnknown: true` means the send may have reached the
peer; `error.id` is its message ID. A lost HTTP response has the same uncertainty.
An acknowledgement or server HTTP deadline ends only that request. A client
disconnect during an admitted send can retire the bridge session.
Unknown legacy JSON fields on `POST /v1/send` are ignored for backwards
compatibility with older remote helpers and delivered as steering sends.

`last` reads a visible main's completed response without starting a turn.
It accepts only the listed fields, uses UTF-16 offsets, and limits pages to
1–16,384 code units. To continue on the same peer, pass `session.id` as `to`,
`exact: true`, the returned `entryId`, and `nextOffset` as `offset`.
The response has the same `session`, `entryId`, `text`, `offset`, `totalLength`,
and optional `nextOffset` and `latestTurnError` fields as a native last result
(or a string `error` from the reader). Target failures are `404 peer_offline`,
`409 ambiguous_target`, or `400 self_target`. Broker timeouts and outages are
`504 list_timeout` and `503 broker_unavailable`. Cancelling a list or history
read ends only that request, without retiring the authenticated bridge session
or interrupting its other operations. Listing rows and history session metadata
may carry `repoKey`, a lowercase 64-hex Git origin key.

The maintained client is `scripts/intercom-remote.mjs`. Copy it unchanged with
only the CA, client certificate and private key to a private remote directory.
Set `INTERCOM_BRIDGE_URL` to the local forwarder HTTPS origin and
`INTERCOM_BRIDGE_CA/CERT/KEY` to the appropriate files. The helper's HTTP
deadline defaults to 25 seconds. Set `INTERCOM_BRIDGE_TIMEOUT_MS` to an integer
from 1 to 2,147,483,647 to override it. It accepts only
`register`, `list`, `send`, `last`, `inbox` and `ack`; run `--help` for arguments.

```sh
node intercom-remote.mjs list
node intercom-remote.mjs last --to EXACT_ID --exact --limit 4096
node intercom-remote.mjs last --to SESSION_ID --exact --entry-id ENTRY_ID --offset NEXT_OFFSET --limit 4096
node intercom-remote.mjs send --to EXACT_ID --exact --id REQUEST_ID --message 'Status?'
node intercom-remote.mjs send --to ORIGINAL_SENDER_ID --exact --message 'Answer'
```

For a continuation, copy `session.id`, `entryId`, and `nextOffset` from the prior
page. `--exact` keeps the read or send tied to that full, case-sensitive peer ID,
even if another peer takes the same name. Omit `--exact` for ordinary name or ID
prefix lookup.

Replies are ordinary steering sends. The consumer must fsync the **complete
sender/message envelope** before ACK. ACK
tombstones all payloads. Pending work
and reply duties belong to the durable consumer mailbox after transfer; there
is no server `retained` ask or synchronous HTTP waiter. Failed/offline replies
must leave that local duty pending. Exact-ID tombstones prevent replay
resurrection. Cursor pages are bounded by count and 4 MiB; long-waits observe
post-commit changes and never consume messages. Durable reads/ACKs remain
available while the broker is unavailable.

## Wake and cold recovery

Authenticated presence is durably recorded and restored only for current,
unexpired pins. A restored identity stays connected without polling the broker or
renewing an idle lease. After a disconnect, the helper retries after one second
and doubles the delay on failure, up to 15 seconds. Expiry or allowlist removal
stops retries. Each private SQLite mailbox uses the proven FULL-sync owner.
Mailbox commits schedule fallback after a short durable postcommit ACK grace
(target two seconds), independent of consumer polling. Pure `FYI` / `ACK` /
`DUP-ACK` / `NOTE` / `RECEIPT` / `NOWAKE` prefixes without a question or request suppress
wakes; actionable messages wake dormant peers subject to the 20/hour cap.
ACK retires notification intent; webhook HTTP acceptance alone does not.

Wake reservations persist before POST. One shared Mac ledger covers all
fingerprints/URLs: at most 20 attempts per sliding hour with persisted backoff,
uncertain-attempt recovery and clock-rollback protection. A live owner never
ages out an open attempt. Cold recovery conservatively retains a full hour for
an uncertain stopped owner. Invalid/unreadable state fails closed, never resets
usage. Separate state directories are independent budgets, not a way to multiply
an installation's allowance. Preserve quota/history through upgrades.

### Rejected wake requests

A rejected webhook never acknowledges mail. The consumer can still poll its
inbox, reply using the original sender and message ID, and ACK after intake.

| Receiver response                                                                     | What the helper does                                                                                                                                          |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recognized invalid payload, non-temporary 413, or recognized 422 idempotency conflict | Retires only that notification. Later mail on the same URL remains eligible.                                                                                  |
| Disabled automation, 410, or 405                                                      | Holds the URL across restarts, including other clients that use it.                                                                                           |
| 401 or recognized 403 IP denial                                                       | Holds only the affected identity and credential on that URL.                                                                                                  |
| Unknown 4xx                                                                           | Retries with backoff. After five unclassified rejections of the same notification it logs `parked_unclassified` and advances to later mail.                   |
| 408, 429, 5xx, temporary 413, or unconfirmed transport                                | Leaves the notification pending. A valid `Retry-After` (seconds or HTTP date) sets a minimum delay for that URL, even after ACK, new mail, reload or restart. |

After repairing an endpoint or key, send **SIGHUP to the bridge helper**. A
successful config reload clears receiver and credential holds and re-arms
parked notifications for its active authorized mailboxes, even at the same URL.
It does not revive retired notifications, reset quota, or shorten a receiver's
retry deadline. Restart alone preserves holds and parking.

The `wake_delivery` audit event keeps `result: "http_rejected"`, the status,
fixed `reason`, `scope` and `disposition`, and the delay when supplied. It
does not copy the receiver's response body, URL, or key.

The companion Box worker independently ingests each profile, fsyncs before ACK,
deduplicates and recovers from cursor zero. Its wake owner separately tracks
accepted versus consumed/failed mail. This is bounded at-least-once notification,
not exactly-once model execution. Multiple Macs and slow ACKs can duplicate wakes.

## Paired upgrade gate

Qualify this source and `grok-pi-bridge` together. Its bundled client must be
byte-identical to this maintained client; use real broker/mTLS tests as well as
mailbox/filesystem checks. Never pin a nonexistent future SHA. Select the actual
reviewed immutable upstream commit only after publication; an older pin/client
is not evidence for the new reply/ACK protocol.

The cutover is a coordinated boundary, not a rolling mixed-protocol upgrade:

1. Obtain deployment GO; inventory the participating Pi sessions/agent directories,
   helper services and both Box workers, including external wake/health routines.
   Stop admission of new remote work and pause every worker starter. Checkpoint or
   finish old synchronous asks and remotely owned work before changing versions.
2. Preserve native journals, SQLite/presence/quota state and Box STORE ledgers, plus
   the prior compiled helper, extension and client/worker pair. On each Box, run
   the companion's offline `mail reconcile` dry run, review the exact obligations,
   explicitly apply safe unambiguous scoped receipts, and verify the pending set.
   Ambiguous IDs remain pending. Follow its RUNBOOK for old open wake reservations;
   they are not completion evidence and must not be reset to obtain fresh budget.
3. Load the approved extension in **every participating Pi session on each Mac**
   before restarting helper traffic. Old and new namespaces cannot see or forward
   to each other. The startup warning covers the current agent directory only;
   neither `list` nor the warning inventories every OS process. Verify the expected
   exact peer IDs from the new main sessions and the helper before proceeding.
4. Swap the reviewed helper and Box client/worker pair while starters remain
   paused. Update saved bot prompts/routines: remote `spawn`, `resume`, `sessions`,
   `transcript`, groups and broadcast are retired; replace `ask`/`reply` with
   correlated `send`. An existing client `launch` config is ignored, not a startup
   blocker. Verify per-Box pending duties and authenticated discovery/delivery,
   then resume starters. Do not leave an old worker reading new-client receipts.

The companion must pin the **final immutable upstream revision selected for
rollout**, with green paired CI; a merge/squash that changes the selected revision
requires refreshing that pin and qualification before deployment. A doc-only
change does not itself change the protocol, but it is still a different reviewed
source identity. Neither PR is permission to merge or activate the pair.

For rollback, pause starters/traffic again and enumerate transferred Box reply
duties from its durable mailbox. Complete and verify those replies before restoring
old server-owned reply tooling; receipt reconciliation is not proof that a reply
was sent. If duties cannot be resolved, retain the new pair rather than pretending
the old helper can recover already-ACKed payloads. The Box's newer-code guard
intentionally rejects ordinary downgrade copies. Reinstating prior behavior needs
a separately reviewed, version-aware paired recovery (for example, a qualified
forward-versioned recovery release), not falsifying version stamps or using normal
bootstrap to force old code. Preserve mail/quota/history throughout. Never reset
history, fabricate consumption or resurrect mail. No source check installs/restarts
a runtime or proves provider execution.
