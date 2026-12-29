# pi-subagents

Ask [Pi](https://pi.dev) to review a change in one session while you work on it in another. You can watch the review, send a correction, or pick up the same conversation later.

Intercom also lets you message other Pi sessions, including those on another device. With the [optional adapters](https://github.com/fitchmultz/pi-subagents/blob/main/docs/intercom.md#antigravity-agy-peer-adapter), you can talk to Claude Code, Codex, and Google Antigravity. Those sessions are messaging peers; Pi runs delegated work in its own child sessions.

## Install and try it

Use official Pi or [Fitch Pi](https://github.com/fitchmultz/pi) 1.9.0 or later with Node.js 26.13.1+, which is tested and supported. Node 24 installs are not blocked, but Node 24 has no support guarantee and zero Node 24 CI testing.

```sh
pi install npm:@fitchmultz/pi-subagents
pi
```

In Pi, ask:

> Delegate a read-only review of this branch to a child named checkout-review. Look for payment failures the tests miss. While it works, explain how the checkout page handles retries.

Open `/agents` to watch the review. You’ll get the result in your main session when the child finishes. Keep that session running; you don’t need to keep asking for status.

## Working with other sessions

- **Continue a task.** Ask Pi to send checkout-review a follow-up. It can steer an active child, continue a saved conversation, or stop a run. Only main sessions can delegate.
- **Watch without interrupting.** Open `/agents` for a live split workbench with filter tabs (`Active`, `Attention`, `All` via `Shift+Tab` or `1`/`2`/`3`), `/` live search, `[` / `]` or `←` / `→` in-place child switching, `a` to jump to attention runs, `z` to zoom, `Ctrl+T` to toggle thinking, and `i` / `Ctrl+P` for an inline Details drawer. Click a running child in fullscreen mode or use `/agents <run-id>` to revisit a saved run; `Enter` or `Ctrl+O` expands a card.
- **Send a message.** Ask Pi to list connected sessions and send questions to several at once, even on the same remote device. Intercom shows the exact address for replies. Sending wakes an idle peer. Reading a local peer’s last reply does not.
- **Add review checkpoints.** Use `/overseer on` for the current branch or `/overseer global on` for new sessions only. Overseer reviews child diffs, high-impact shell commands, and delegation calls against your instructions and standing rules. When Pi identifies quoted replies, Overseer keeps each answer with its quotation. Only your own words count as instructions. All child completions, escalations, and Overseer notes (blocking and non-blocking) are delivered as steering messages; non-blocking heads-ups steer the parent without pausing the child. Blocking findings can pause a child or stop a command. Reviews use additional model calls. See [Overseer mode](https://github.com/fitchmultz/pi-subagents/blob/main/docs/reference.md#overseer-mode).

## Compatibility and limits

Supported host configurations form a 2x3 matrix across Official Pi (`earendil-works/pi`) and [Fitch Pi](https://github.com/fitchmultz/pi) (`fitchmultz/pi`). Both upstream `earendil-works/pi` and the `fitchmultz/pi` fork ship their own matching `@earendil-works/pi-durable` and `@earendil-works/pi-roam` packages:

- **Base (1.9.0+):** coding-agent extension (`@fitchmultz/pi-subagents`), registering `delegate`, `agent_runs`, and `intercom` on both Official Pi and Fitch Pi.
- **`+ @earendil-works/pi-durable`:** `@fitchmultz/pi-subagents/durable` entry point exposing the Durable-native subagent and Intercom engine on Official and Fitch Pi Durable.
- **`+ @earendil-works/pi-roam`:** the `fitchmultz.subagents` Chord plugin under `roam/` for Official and Fitch Pi Roam, coexisting with Roam's built-in `pi.subagents` and `pi.agent-to-agent` plugins.

Apple Silicon macOS, Linux, and Android/Termux are supported. Windows support is best-effort; please report issues or send a PR. Intercom requires Unix user IDs and Unix sockets, so it won’t run on native Windows. Other devices need [remote messaging setup](https://github.com/fitchmultz/pi-subagents/blob/main/docs/intercom.md#main-sessions-on-other-devices).

Children use Pi’s tools and your machine’s permissions. Read-only mode disables file-editing tools but doesn’t sandbox shell commands. Don’t install the separate `pi-intercom` package alongside this one: both register the `intercom` tool.

## More docs

- [Delegation, controls, saved runs, and host integrations](https://github.com/fitchmultz/pi-subagents/blob/main/docs/reference.md)
- [Intercom, external agents, and the Node client](https://github.com/fitchmultz/pi-subagents/blob/main/docs/intercom.md) · [Remote bridge](https://github.com/fitchmultz/pi-subagents/blob/main/docs/intercom-bridge.md)
- [Development](https://github.com/fitchmultz/pi-subagents/blob/main/docs/development.md) · [Upgrades](https://github.com/fitchmultz/pi-subagents/blob/main/docs/reference.md#installation-and-upgrade)
- **For AI agents:** the [built-in tool descriptions](https://github.com/fitchmultz/pi-subagents/blob/main/src/agent/tool-help.ts) explain delegation and messaging in Pi and MCP. See [AGENTS.md](https://github.com/fitchmultz/pi-subagents/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.

## License

[MIT](https://github.com/fitchmultz/pi-subagents/blob/main/LICENSE).
