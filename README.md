# pi-subagents

One unified Pi extension for child delegation (`delegate`, `agent_runs`) and
steering-only peer-to-peer messaging (`intercom`) across local Pi sessions,
other devices, Google Antigravity (`agy`), Claude Code (`claude`), and
ChatGPT/Codex (`codex`). Three tools, one agent type, no
profile bodies, and no additional package needed for `intercom`.

```bash
pi install npm:@fitchmultz/pi-subagents
```

A main session supplies the child's complete assignment:

```js
delegate({
  prompt:
    "Inspect the authentication changes. Return concrete defects with file and line evidence. Do not edit files.",
  name: "auth-review",
  thinking: "low",
});
```

Delegation is always asynchronous: tools return a receipt and the completion
arrives later as a notification. Do other work or end the turn; do not poll.

A child can investigate and fix an issue in one assignment. For related work,
continue the same child to reuse its conversation. If a report-only child needs
to edit, wait for completion and use
`agent_runs({ action: "continue", id, readOnly: false, prompt })`.
Keep the same effort when possible on ChatGPT sign-in: changing `thinking`
can cause a cache miss even though the conversation is preserved.

`context: "fresh"` is the default (use for independent parallel lanes or fresh
cross-family review); `context: "fork"` copies the parent transcript for a short
same-model follow-up that needs it (and can reuse a warm prompt cache; never fork
across models). There is no hidden role
prompt, report-writing suffix, profile selection, or model fallback catalog.
Optional `thinking` sets the child's effort without changing the parent. Omit it
to inherit parent effort. Pi clamps the request to the child's model capabilities.
Live guidance keeps the child's active settings; continuing a settled run inherits
them by default and can override `readOnly`, `thinking`, and `cwd`.

```js
agent_runs({ action: "list" });
agent_runs({ action: "inspect", id: "<run-id>" });
agent_runs({
  action: "continue",
  id: "<run-id>",
  prompt: "Now inspect the refresh-token path. Do not edit.",
});
agent_runs({ action: "continue", id: "<run-id>" });
agent_runs({ action: "stop", id: "<run-id>" });
```

## Overseer mode (opt-in)

Toggle `/overseer` (or pass `--overseer`) to add natural milestone check-ins and a grounded code
skeptic to `delegate` (`model` defaults to `inherit`, preserving normal `delegate` model/thinking
inheritance unless configured via `/overseer-model` or `subagents.overseer` in settings). When
off, `delegate` and `agent_runs` behave identically to default mode.

When enabled:

- No file-glob contracts or contract amendments are required. Pass `readOnly: true` for research,
  audit, review, or the recon phase of a lane to disable file-editing tools (and skip git worktree
  snapshots while still catching tool-error loops); promote the same warm child with `readOnly: false`
  on `agent_runs continue` when moving into implementation. Editing children work freely in plain
  English (prefer isolated worktrees).
- Checkpoint notices show what changed in the child's active Git worktree since entry or the
  parent's last checkpoint there. By default (`subagents.overseer.structuralCheckpoints: false`),
  children pause only on actionable issues:
  1. **Grounded skeptic (mid-flight & pre-ship):** a fast reasoning model (`claude-haiku-5-5:low` →
     `gpt-6-luna:medium` → `gemini-3.8-flash:medium` → `gemini-4-hydrogen:medium` on `auto`, or
     any `provider/model[:thinking]` via `/overseer-judge`) scans new diffs mid-run and the full
     change before settlement against the owner's intent, child task, and guidance. If
     `branch.<branch>.gh-merge-base` is set, the full change starts at its merge base with `HEAD`;
     otherwise the comparison starts at worktree entry. Every finding is validated in code against
     the real diff (`file` + literal `excerpt`); ungrounded findings are dropped automatically so
     content-free pauses cannot happen. Blocking findings pause the child; non-blocking findings
     send a quiet FYI note while it runs.
  2. **Tool-error loops & unreadable pre-ship diffs:** three consecutive turns with finalized tool
     errors pause the child, and an unacknowledged unreadable pre-ship diff still pauses with
     `final_diff` so pruned snapshots are never silently skipped.
  3. **Optional structural checkpoints (`subagents.overseer.structuralCheckpoints: true`):**
     adds an early **shape check** on the first mutating turn and routine **pre-ship final diff**
     pauses on readable diffs even when the skeptic is clean or disabled.
- **Parent-side skeptic (main session):** before `delegate`, `agent_runs({ action: "continue", prompt })`,
  or high-impact shell commands (`gh pr merge`, `git push`, `git commit --no-verify`,
  `git reset --hard`, `git clean -f`, `git branch -D`, `npm`/`pnpm`/`yarn publish`,
  `wrangler deploy`, `chezmoi apply`), the skeptic
  checks the proposed action against your chronological owner conversation, including completed
  `ask_question` answers. The judge also receives bounded evidence from the active branch:
  tool results, watcher verdicts, child reports, and recent assistant updates. Peer Intercom
  messages appear separately with their native sender. Only your instructions can lift an owner
  hold or waive a rule you set. If you require checks and review before merging, the latest
  failure or pending result for the exact PR head can block the merge.
  `contradicts_owner` and `dropped_constraint` findings must quote
  verbatim both an owner instruction (from your chat messages or completed `ask_question` answers,
  never assistant text) and the offending text in the proposed action; `bypass_protection`
  findings (unauthorized `gh pr merge --admin`, `git commit --no-verify` / `-n`, or
  `git push --no-verify`) require only the verbatim bypass text in the proposed action
  (`ownerExcerpt` is optional). Blocking findings stop the tool call; non-blocking findings send
  a quiet FYI note without blocking.
- Completed skeptic calls count toward model usage in the session that made the call.
  Delegated runs already record their own model usage in their child sessions.
- Answer any pause with `agent_runs({ action: "continue", id })` (omit `prompt` to approve and
  resume, or pass `prompt` to steer with corrections) or `agent_runs({ action: "stop", id })`.

## Talk to agents

```js
intercom({ action: "list" });
intercom({ action: "send", to: "auth-review", message: "Focus on token rotation." });
intercom({ action: "last", to: "auth-review" });
```

`send` wakes idle peers and steers busy peers at their next tool boundary. `last` reads the peer's last completed assistant response
without waking it; large responses are paged, not silently truncated. Discovery
works across project directories and Pi agent directories under the same OS user.
Main sessions can also list and message main sessions on other devices (`device`
and `name@device`) and standalone Antigravity (`agy`), Claude Code (`claude`),
and ChatGPT/Codex (`codex`) sessions.
`send` resolves `name@this-device` locally. Forwarded notices show the
bridge mailbox to send back to, or say when there is no Intercom reply address.
See [device addressing and forwarding](docs/intercom.md#main-sessions-on-other-devices).

A main and its children form one group:

- Every pair within that group can discover and communicate with each other.
- Main sessions can discover, message, and read other mains.
- Children cannot discover or address another group's agents—even by exact ID.
- Only mains can delegate. There is one child level, not recursive spawning.

These are coordination rules, not an OS sandbox against same-user code. A peer
list contains connected, eligible sessions, not every Pi process on the machine.

Non-model Node.js companions can import
`@fitchmultz/pi-subagents/intercom-client` for discovery, exact guarded sends,
pinned last-response pages and original-message receipts. The
[supported client API](docs/intercom.md#supported-non-model-client) connects only
to an existing broker; it loads no Pi SDK, model, TUI or conversation journal.

Antigravity (`agy`), Claude Code (`claude`), and ChatGPT/Codex (`codex`)
sessions can also join the same local Intercom broker as standalone main peers
via the bundled stdio MCP servers and lifecycle hook helpers
(`dist/pi-intercom/{agy,claude,codex}/{mcp-server,hook-cli}.js`); see
[Cross-harness adapters](docs/intercom.md#antigravity-agy-peer-adapter).

## Bundled skills

This single `pi-subagents` extension ships all three tools (`delegate`,
`agent_runs`, and `intercom`) together with two skills that match tool
availability (do not install the unrelated third-party `npm:pi-intercom`
package alongside `@fitchmultz/pi-subagents`, as both claim the `intercom` tool
and `pi-intercom` skill names):
[`pi-subagents`](skills/pi-subagents/SKILL.md) covers `delegate` and `agent_runs`,
which only main sessions receive. [`pi-intercom`](skills/pi-intercom/SKILL.md)
covers peer-to-peer `intercom` messaging across local, cross-device, and
Antigravity sessions, which every session has (including children and mains that
never delegate). Load either with `/skill:pi-subagents` or `/skill:pi-intercom`.

## Watch agents without prompting them

In interactive Pi, an above-editor widget names individual children with circle
indicators. The widget lists active work (and unreadable runs) only and disappears
once a full scan finds none. The `/agents` picker hides completed runs; failed,
stopped, interrupted, and unavailable runs remain visible there.
Click a named row in fullscreen mode to watch it; `/agents` remains the keyboard
path. Long result/message cards are collapsed and use Pi's native expansion
(Ctrl+O by default). Inside `/agents`, Enter or Ctrl+O expands the selected tool card and Ctrl+P (`app.session.togglePath`) toggles assignment/journal details. Use `/agents <run-id>` to watch
any saved run, including a completed child's native published text, tool calls and results.
This is read-only: it neither spends a model turn nor dispatches, steers or stops
work. Unpublished provider token deltas are not a journal stream. Agents still
own delegation and communication; human observation is not a second workflow UI.

## What stays explicit

Completions steer an active parent at the next tool boundary. An idle completion
backlog is published in order and starts one parent turn, not one turn per result.

Launch acceptance is not completion. Broker acceptance is not recipient journal
persistence or a reply. A stop request is not proof of process exit. Saved run
inspection reports these states separately, and does not invent a successful
result when a process disappears.

Children use native Pi sessions and the selected host's SDK, resources, tools,
project instructions, and model configuration. Optional `cwd` and `model`
overrides belong to a launch; ordinary continuation reuses its saved conversation
and launch configuration. No user agent Markdown files are edited or consulted
as profiles. On a fitchmultz/pi fork with the `toolExposure` setting,
[`subagents.toolExposure`](docs/reference.md#tools-a-child-declares) keeps tools
that children rarely need out of their requests.

## Migration and documentation

This rebuild deliberately removes the profile editor, workflow/chain/fanout DSL,
Claude Code backend, custom agent overlays, supervisor-question revival protocol,
and remote launch/control/catalog APIs. Grok bots retain messaging but lose remote
spawn/resume/session/transcript/group/broadcast access; those retired commands are
not bridge-outage symptoms. Update saved bot prompts/routines to correlated
`send` before cutover.

Existing installations must finish in-flight work and reload **every participating
Pi session** onto the same approved version before resuming remote traffic. Old
and new brokers do not forward across namespaces. Keep the prior package and saved
state for rollback; qualify the helper and Box client/worker as an immutable pair,
with the companion's offline receipt-reconciliation gate. This repository change
does not deploy or restart anything.

Upgrades leave the retired SQLite history index in place. The packaged opt-in
[offline archive command](docs/retired-history-maintenance.md) preserves its complete
recovery set after owner-enforced quiescence and observable safety checks.
It never runs during startup/install, deletes data, or reclaims disk space.

- [Tools and lifecycle](docs/reference.md)
- [Local messaging and broker migration](docs/intercom.md)
- [Authenticated remote messaging / Grok companion](docs/intercom-bridge.md)
- [Development and qualification](docs/development.md)

Supports official Pi and the maintained `fitchmultz/pi` fork; see the [Pi requirements](docs/reference.md#installation-and-upgrade).
The two hosts are qualified separately, including native Android/Termux. Node.js
is required; see [development prerequisites](docs/development.md). Source
installs on Android also need an Android-native `tsgo` on PATH; the prebuilt npm
package does not need a compiler. See
[native Android/Termux](docs/development.md#native-androidtermux).

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) support is best-effort, without Windows CI or VM testing. Intercom requires Unix user IDs and Unix domain sockets. If you encounter a Windows issue, please file an issue or open a PR.

MIT licensed.
