# Active-child viewer real-PTY acceptance

Opt-in driver (`test/support/active-child-viewer-pty.ts`) exercising `/agents` across a real `tmux` PTY, real Pi CLI, deterministic observe fixture, and detached child runner (complementing `test/integration/agent-observe-{native,cache,workbench}.test.ts`).

## Usage

Run with Node 26.13.1+, which is tested and supported. `package.json#engines.node` also admits Node 24 installs without support or CI testing. `--output` must not exist yet; keep it outside any directory tree containing `node_modules/@earendil-works/*`.

```sh
node test/support/active-child-viewer-pty.ts \
  --source /path/to/pi-subagents \
  --host /path/to/pi-coding-agent \
  --output /tmp/pi-viewer-pty-fullscreen \
  --mode fullscreen
```

Flags:

- `--mode fullscreen|regular`: select fullscreen mouse+keyboard TUI or regular keyboard-only TUI. Qualify official Pi and `fitchmultz/pi` separately via `--host`.
- `--managed`: pack the repository tarball, install runtime-only dependencies into an isolated Pi home, and launch with package discovery instead of `-e` (verifying `dist/agent/observe-screen.js` resolves `@earendil-works/pi-tui` from the host rather than local `node_modules`).
- `--refresh` (with `--managed`): start from a full lockfile install, run `npm install --omit=dev --legacy-peer-deps --no-audit --ignore-scripts` while live to strip dev peers, then open `/agents` to verify host-module fallback (#265).
- `--adopt <candidate-dir>` (with `--refresh`): observe baseline viewer import failure first, overwrite `dist/agent/observe-*.js` from the packed candidate, and verify in-session recovery without `/reload`.

## Scenario and artifacts

The driver delegates `watch-child 雪`, opens `/agents` (Live Split Workbench), checks live streaming, 4 s live-split vs paused `zoom-roster` (`z`) idle CPU (`<= +0.6 s`) and terminal output (`<= 8 KiB`), suspended-follow scroll anchoring, top-of-history paging without blank frames, `46x18` narrow-split resize, `Ctrl+P` inline details drawer without hijacking the follow strip, truthful `Completed · end of transcript` settlement without `Awaiting journal publication` or `Following live`, single-`Escape` close back to the editor, and request-count audit (`report.json`, `identity.json`, `terminal.raw`, `sessions.jsonl`, `requests.jsonl`).
