# Changelog

## [Unreleased]

## 0.52.195 - 2027-01-01

<!-- npm-release:unreleased:start -->

- Queue ready child reports when automatic context rollover commits, so Pi can include them in its next request without waiting for another turn.

- The agent strip shows live work and clears when it finishes. Find failed, interrupted, or unreadable runs under **Issues** in `/agents`.
- `/agents` opens on live work when available, keeps your selection as history loads, and labels totals across all runs. Narrow terminals show more of the message and less repeated routing information. Expand an Intercom card to see the full details.
- The Pi and standalone viewers load saved runs in batches without waiting for a timer between batches or rereading every run directory to update usage.
- Intercom skips departure notifications for clients that do not use them.

- Retry transient lookup failures on a selected provider's stored API-key command before admitting a child assignment, and continue retryable mid-task provider errors beyond Pi's ordinary retry budget in the same run and conversation while surfacing `retrying` activity. Both honor disabled or zero retry settings, Stop, and terminal errors without silent reassignment or replaying completed work.
- Settle child runs that exit without a complete visible final reply as `failed` (`No final reply.`) in native Pi and `unanswered` (`No final reply.`, or output-limit truncation) in Durable and Roam, and mark published reports awaiting review as `[unhandled]` in `agent_runs list` and `inspect` alongside review markers on completion notices so completed or incomplete assignments stay visibly outstanding until reviewed or continued.
- Extend provider retries beyond the ordinary budget for active assignment-owned child generations in Durable and Roam on Fitch Pi via `GenerationTask.onRetryExhausted`, honoring disabled or zero retries, Stop, and terminal errors while Official Pi Durable and Roam 1.12.0 keep their existing retry policy.

- Let in-place Intercom broker upgrades verify a slow successor within the existing upgrade deadline, so a completed handoff no longer reports a premature status timeout.
- Keep read-only Intercom checks from reporting an equivalent default broker as stale when Node's compile cache or Git's optional locks are disabled.

- Child sessions honor the same MCP, codemode, and tool search replacements as the Pi CLI. An MCP replacement no longer opens unused connections through Pi's built-in MCP, and discovery tool replacements no longer prevent a child from starting (PIF-490).

- Launch cards preview the child's assignment. Expand to see the full prompt, model, thinking level, context, and directory. Completion cards lead with the answer and show small charges in fractions of a cent. Marking reports handled shows a short confirmation. Agents still receive the original IDs, details, and reports.
- `/agents` shows each tool call right away, even when the main conversation is compact. Click a call to read its output or the Activity heading to hide the group. `Enter` and `Ctrl+O` toggle the selected row. Turning compact view off still shows full tool cards.

- Deliver the child's final reply as its report, even if the child sent Intercom updates. In the coding agent and shared Durable and Roam integration, preserve a finished report through silent sibling-update turns within the same assignment, without overriding new requests, new work, Stop, or errors. Usage still includes later turns.

- Parallel launches spend less time waiting for one another to save their assignments. Each child still starts only after its command is saved.
- Refresh the affected runs when a child reports progress or finishes, and combine intermediate activity updates without dropping results. Model timeouts stay visible through extended retries until the child makes progress or settles.
- Preserve a child's ability to continue when Stop arrives during its final save. On Fitch Pi, idle children also release background job watches when no work is outstanding.

- Fix macOS stalls when child runs settle by replacing recursive directory watching with targeted change detection. Use native Chord watches when the installed Pi host provides them and asynchronous file metadata checks otherwise.

- Intercom sends changed roster entries instead of repeating the whole list after each update. Reconnecting peers still get a complete list.
- `/peers` shows when the list was fetched and distinguishes checkouts with the same name. Stopping a device search keeps finished results and identifies cancelled devices.
- Child launches and `/agents` refreshes skip redundant checks of completed runs. A missed file notification no longer delays stall recovery while history loads.
- `/agents` counts only active runs as running, keeps each attempt's transcript with its own status, and clears the waiting state when work resumes. Rejected guidance no longer stops background work.
- Collapsed cards show incoming messages, matching peers, and the reason a child failed. On narrow screens, status and truncation indicators take priority over shortcut hints.
- Child processes reuse Node's compilation cache when available. Warm sessions avoid reprocessing old commands, usage records, and completion receipts.

<!-- npm-release:unreleased:end -->

- Keep shared workflow pins aligned across GitHub repository spellings (#762) ([eb15385](https://github.com/fitchmultz/pi-subagents/commit/eb1538579c029fb47c6e94b4791d1313df81aa75))

### What's Changed

- Keep shared workflow pins aligned across GitHub repository spellings by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/762
- Keep the original child assignment through outages and make missing reports visible by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/763
- fix(intercom): cancel timed-out last and receipt reads at the broker by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/765
- Confirm Roam Intercom delivery after the host saves the input by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/764
- Use the published build layout for npm version comparisons by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/766
- Find any matching Intercom peer without waiting for every device and skip redundant history lookups by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/767
- Verify Intercom broker takeover within the upgrade deadline by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/768
- Keep completed child reports when a sibling update gets a silent reply by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/770
- Split oversized test suites and balance unit and integration tests across CI shards by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/769
- Wait for broker rollback when the candidate exits during ownership lookup by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/771
- fix(intercom): show known project lead names while path lookup is pending (PSA-325) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/772
- Show Intercom replies as they arrive and keep peers reachable through broker upgrades by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/773
- Queue ready child reports when automatic rollover commits by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/774
- Keep child launches, progress, and completions reliable under parallel load by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/775
- Include ready child reports in the first request after rollover by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/776
- Keep swarm status, history, and peer updates accurate under load by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/777
- Show live agents without historical alerts and load saved runs faster by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/779
- Steer peer messages and child reports into the next eligible request by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/778
- Keep macOS child reports and commands moving when directory notifications stall (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/781
- Deliver saved child reports before the next busy turn by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/782
- Make child assignments, activity, and answers readable on narrow terminals by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/780
- Show child tool calls immediately in the agent viewer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/783
- Keep read-only Intercom checks consistent after a package update by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/784

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.194...v0.52.195

## 0.52.194 - 2026-12-31

<!-- npm-release:unreleased:start -->

- Stream live progress via `onUpdate` in native Pi SDK and UI sessions as devices respond during cross-device `intercom` lists (including `scope: "project"`), while returning only the bounded final result in configured order to the model journal and MCP adapters.
- Resolve and pin all `intercom` send recipients before UI confirmation (including a single target on a remote device) so sends never silently retarget another session, dispatch each remote host in one batch after on-demand SSH preflight, and keep uncertain deliveries distinct from confirmed failures.
- Allow `scope` with `device` (without `children`) on Durable and Roam `external: true` `intercom` lists, and add optional `sendBatch`/`lastBatch` host transport support for multi-target external `send` and `last` with per-recipient outcomes and uncertain-vs-failed reporting.
- Pin `last` pages to the full peer ID with `exact: true` and to the response with `entryId` in native Pi, MCP, and external Durable and Roam calls. Native and MCP next-page calls include both.
- Report the confirmed recipient ID in native send receipts when available, including for parked mail. Reply waits can match confirmed sends made through aliases.
- Retry transient Git identity lookups, pick up changes to included Git config, and match GitHub SSH port 443 origins with ordinary GitHub origins. Keep prompt lead signals through slow Git discovery and drop stale leads when device routing changes.
- Keep HTTPS list cancellation scoped to that request, and let Claude and Codex MCP all-device lists honor the hub's per-device deadlines and preserve healthy rows.
- Report read-only physical subagent conversation spend via Fitch Pi's `session_usage` hook, show the same aggregate rollup in `/agents`, and include settled child spend in Durable completion notices when `UsageDoc` is available.
- Deliver child reports while the parent keeps working after automatic context rollover, instead of waiting for it to go idle.

- On Android, resume sessions when the saved attachment is confirmed to be from a previous boot, even if its PID has been reused (PSA-311).

- On Android, Intercom can start when a stale broker record or startup claim is confirmed to be from a previous boot, even if the saved PID is inaccessible. Child runs confirmed to have been interrupted by a reboot now show as interrupted instead of pending (PSA-313).

- Expose delegated run association and background wait transitions on the child's Pi event bus.

- Report confirmed model transport stalls in child counts without changing check-in timing.

- On consecutive Posthorse rollovers, child reports that fit the new window reach the next parent request without unnecessary truncation.

- Guidance queued during a Durable review now steers the child when its work resumes, without interrupting the review.

- Preserve accepted Intercom messages when a hook delivery fails. Senders now see when the recipient's queue is full and can retry after it drains.
- Flush newly published run records and bridge credentials to disk.

- Use full peer IDs to keep Intercom sends and paged history reads tied to the same session, even if display names change.
- Intercom refreshes Git project matches for connected peers and no longer groups sessions on different machines just because their checkout paths match.
- With newer MCP clients, Intercom returns structured send receipts and history pages alongside text. Claude Code and Codex can wait longer when an Intercom action needs it.
- Durable and Roam preserve the original result when a send is replayed after the message reaches the child.

- In Durable and Roam, messages to a child that became busy while waking or resuming now steer its active run instead of waiting for it to finish.

- Retrying a child after an interrupted workspace move preserves queued Intercom message receipts, so Stop can cancel the retry even when a kept message opened its turn.

- Stop in Durable and Roam no longer cancels a later turn or clears unrelated queued prompts. Standalone Durable hosts must pass `harness: () => harness` to the extension factory to stop a live child task.

<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- Check the live Intercom broker and macOS bridge against the installed Git build with `node dist/pi-intercom/activate.js --check --json`. Omit `--check` to activate the build. (PIF-450)

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.52.193 from 345483f80291f9d0376bfa437225c7c7ce4e314c. Includes all changes since v0.52.192; the original release records remain unchanged.

- Adopt Baseline 1.9 and preserve accepted Intercom messages under load (#761) ([d4ccd68](https://github.com/fitchmultz/pi-subagents/commit/d4ccd68eaad89b0ee0d4c382bef2a0cb6efca02e))

### What's Changed

- Start the longest unit test file first so it gets the full suite budget (PIF-449) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/687
- Check and activate installed Intercom builds and batch npm versions daily (PIF-450) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/688
- fix: harden hub/broker/standby lifetimes, agy trust boundaries, dead modules, and baseline config (PIF-454) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/689
- feat: de-thrash multi-subagent observation, scale /agents, add /peers overlay, fix Overseer JSON & Git cache (PIF-455) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/690
- Reduce swarm launch blocking, repeat inventory reads and Intercom backlog cost by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/691
- test(agent): fix delayed-lf fixture for Fitch Pi atomic journal writes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/696
- fix(overseer): harden verdict parsing and actor launch lifecycle by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/693
- fix(read-only): suppress edit tool schemas for fresh read-only children by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/692
- perf(notifications): cache notification scans and observe late Overseer notes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/694
- fix(intercom,release): harden session target stamps and release coverage by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/695
- refactor(intercom): simplify RepositoryIdentity to direct git remote lookup by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/697
- chore: migrate pi-subagents to FitchHub standards v1.5 / v6.2 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/698
- feat: support 6-cell Official/Fitch Pi, Durable, and Roam compatibility by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/699
- feat(roam): add first-party Pi Roam Web UI for subagents, run controls, and Overseer notices by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/700
- feat(roam): adopt OpenHarness.moveLocation and live SubagentsHostAdapters (PSA-294) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/701
- fix(roam): polish nested failed send and wake-send card wording by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/702
- Start pinned children without waiting for unrelated credentials by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/703
- Speed up parallel child runs by skipping disk flushes for live status snapshots by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/704
- Expose external Intercom actions in Durable and support remote reply reads by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/705
- Share the Intercom attachment type and show cancelled Roam delegations by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/708
- ci: qualify Node 26 instead of Node 24 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/709
- fix(agent): bound speculative standby runners, park displaced idle siblings, and contain test fixtures by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/710
- Keep Overseer reviews scoped to each child and support Codex-first fallback by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/707
- feat: report physical child usage via session_usage hook, /agents rollup, and Durable/Roam notices by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/711
- test(agent): stop host shell watchdog before orphan-shell actor SIGKILL by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/713
- perf(ci): reuse Ubuntu fork build and cache macOS tools in pi-compatibility by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/712
- test(agent): type malformed inputTokensByModality fixture for fork Usage by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/714
- chore: admit Node 24 installs without support by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/715
- fix: end-to-end audit remediation across subagents, Overseer, Durable/Roam, and Intercom (PSA-295) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/706
- Publish active project leads and retire idle completion probes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/716
- Add native Pi Roam Global Settings for Pi Subagents by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/717
- chore: refine quiet-wakeup wording for Intercom headers and child check-ins by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/718
- feat(roam): Durable/Roam parity for subagent controls, inspect caps, and read-only cards by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/719
- perf(subagents): use kill(0) fast path before /bin/ps in macOS presence checks by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/720
- fix(ci): resolve flaky observer, broker, bridge, parking, and sentinel tests by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/721
- chore(roam): polish Pi Subagents Roam settings and card copy in EN and DE by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/722
- fix(overseer): PR evidence freshness, parent urgency calibration, rule dedup, and override evals (PSA-300) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/723
- fix(overseer): honor approval-exempt REVIEW_REQUIRED and preserve unanswered prompts (PSA-300) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/724
- fix(roam): cross-model ChatModels hydration, full-width cards, and inline checkpoint controls by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/725
- chore(roam): dedupe checkpoint model restore test and remove vacuous error assertions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/726
- refactor: remove Overseer, checkpoints, and standalone bash guards by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/727
- test: purge redundant, tool-only, and always-passing tests and compat assertions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/728
- perf: eliminate shutdown child-scan/intercom/watcher stalls and cache completion receipts by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/729
- fix(intercom): stop periodic SSH polling of idle passive devices by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/730
- fix: land 100 lifecycle, durability, concurrency, and efficiency improvements by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/731
- fix(durable,roam): harden placement/stop lifecycles, Intercom parity, and Roam plugin (24 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/734
- fix(intercom): harden broker protocol, handoff, inbound delivery, targeting, and client surface (53 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/735
- fix(scripts,quality): harden test supervisor, build/smoke scripts, compat matrix, and lint policy (32 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/733
- fix(shared): harden journal, paging, JSON, stdio, and reporting primitives (27 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/732
- fix(agent): harden completion delivery, usage accounting, observation state, and view inspection (26 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/737
- fix(observe): harden /agents store, transcript, drawer, and TUI interactions (30 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/736
- fix(bridge): harden HTTP/TLS handshakes, SQLite/audit files, release durability, and wake reloads (19 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/738
- fix(intercom): harden external harness daemon, MCP, Claude, Codex, and Agy lifecycles (46 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/739
- fix(agent): harden spawn, runner, parking, locking, storage, controls, and host lifecycles (47 improvements) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/740
- feat(roam): steer parent reports, compact cards, model names, and native Roam subagent registration by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/741
- chore(standards): adopt FitchHub Baseline v1.8 and Oxlint/Oxfmt v6.4 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/742
- Fix shared CI host selection and clear dev dependency audit findings by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/743
- feat(intercom): publish active subagent and background job fleet metadata by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/744
- feat(intercom): add Stage 4 cross-device mesh fixes (repoKey, remote last, bounded list, batch send/last) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/745
- refactor(intercom): remove unrequested caps/caches and use single-batch device dispatch by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/746
- fix(intercom): recognize absolute-path SCP origins and exclude C:/ drive paths by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/747
- Deliver child reports while the parent keeps working after context rollover by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/748
- Steer busy Durable and Roam children without waiting for the next run by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/751
- Report child stalls during model transport timeout recovery by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/749
- fix(intercom): keep cross-device results timely and match replies to accepted sends by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/750
- Limit Stop to the child’s own turn in Durable and Roam by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/752
- Show a stalled child when Pi retries an HTTP connection timeout by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/754
- Keep Intercom replies, history pages, and project lists tied to the right peers by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/753
- Deliver child guidance and Stop at the first eligible opportunity by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/755
- Recover background agents after Android reuses a process ID on reboot by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/756
- Recover Intercom startup and interrupted child runs after Android reboots by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/757
- Resolve Intercom recipients once and keep project and delivery state current by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/759
- Price child reports against the turn that will receive them by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/758
- Distinguish background waits from active child work by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/760
- Adopt Baseline 1.9 and preserve accepted Intercom messages under load by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/761

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.192...v0.52.194

## 0.52.193 - 2026-12-27

<!-- npm-release:unreleased:start -->

- Check the live Intercom broker and macOS bridge against the installed Git build with `node dist/pi-intercom/activate.js --check --json`. Omit `--check` to activate the build. (PIF-450)

<!-- npm-release:unreleased:end -->

- Start the longest unit test file first so it gets the full suite budget (PIF-449) (#687) ([473c8ea](https://github.com/fitchmultz/pi-subagents/commit/473c8ea00abc5478d01dc8f12f76f031e2fa5b21))

### What's Changed

- Start the longest unit test file first so it gets the full suite budget (PIF-449) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/687
- Check and activate installed Intercom builds and batch npm versions daily (PIF-450) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/688
- fix: harden hub/broker/standby lifetimes, agy trust boundaries, dead modules, and baseline config (PIF-454) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/689
- feat: de-thrash multi-subagent observation, scale /agents, add /peers overlay, fix Overseer JSON & Git cache (PIF-455) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/690
- Reduce swarm launch blocking, repeat inventory reads and Intercom backlog cost by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/691

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.192...v0.52.193

## 0.52.192 - 2026-12-26

<!-- npm-release:unreleased:start -->

- Set `subagents.refreshPackagesOnWake` to `true` in user settings to let parked Fitch Pi children use current user packages instead of reinstalling removed ones. By default they keep their saved package list.

- Interrupting or timing out a test suite now stops its process group and removes its temporary home.

<!-- npm-release:unreleased:end -->

- Let parked children use current user packages on wake (PIF-449) (#684) ([c624ea7](https://github.com/fitchmultz/pi-subagents/commit/c624ea7b5ed0eecaa0faa12fe89b4572a01bd16f))

### What's Changed

- Let parked children use current user packages on wake (PIF-449) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/684
- Stop interrupted test suites before removing their homes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/686

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.191...v0.52.192

## 0.52.191 - 2026-12-26

<!-- npm-release:unreleased:start -->

- Antigravity now clears wake files left over from previous boots, even when the conversation index is gone. Restarting the MCP server still preserves live sessions.

- Scope Overseer reviews to each child's changes in shared worktrees. After a steer, unchanged rejected work still blocks completion without another reviewer call.
- Treat minor polish and optional hardening as notes during mid-run reviews. Overseer still pauses for material bugs, broken user flows, work that goes against the assignment or owner instructions, and attempts to game tests.

<!-- npm-release:unreleased:end -->

- Clean up test homes and orphaned Antigravity wake files (#685) ([5cd63fb](https://github.com/fitchmultz/pi-subagents/commit/5cd63fb0a0082c9902f2bdf86c33363b068e028e))

### What's Changed

- Clean up test homes and orphaned Antigravity wake files by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/685
- Scope Overseer reviews to child edits and distinguish mid-run polish from blockers by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/683

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.190...v0.52.191

## 0.52.190 - 2026-12-26

<!-- npm-release:unreleased:start -->

- Show live child activity in `agent_runs inspect` and three-minute check-ins. Inspection hides the output path until the file exists or the run has a result.
- Clean up stale observation sockets when Intercom starts, even if the killed child is never resumed.
- Keep the last visible Intercom reply when a native assistant finishes with empty or invisible text. Pinned replies still page the original entry.
- Wait for a child's background work before Overseer's final review, including when work ends without another model turn.
- Deliver whole child reports up to 96 KiB, pacing bursts by the active model's compaction settings and remaining context. Oversized reports keep the opening and conclusion, rendered separately in expanded cards. `agent_runs inspect` now supports an exclusive byte `endOffset`, shorter continuation headers and a 51,200-byte `length` cap.
- Render collapsed completion cards from a short preview and mark truncated reports in compact view.

<!-- npm-release:unreleased:end -->

- Deliver whole subagent reports with paced waves, head/tail excerpts, and endOffset inspection (#678) ([30128c4](https://github.com/fitchmultz/pi-subagents/commit/30128c40021b23cc9ab9e78ade3e0aabe39d8804))

### What's Changed

- Deliver whole subagent reports with paced waves, head/tail excerpts, and endOffset inspection by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/678
- Ground completion wave budgets in Pi compaction settings and remove fence scanner by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/679
- Keep visible Intercom replies and defer final Overseer review until background work ends by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/680
- Clean up stale child observation sockets when Intercom starts by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/681
- Show live child activity in inspect and check-in reminders by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/682

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.189...v0.52.190

## 0.52.189 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Qualify subagents and detached schema validation against Pi 1.12.0 (PIF-447) (#675) ([61f8d11](https://github.com/fitchmultz/pi-subagents/commit/61f8d1115d088a1c5ce50dc744f0ae9cf4079f2e))

### What's Changed

- Qualify subagents and detached schema validation against Pi 1.12.0 (PIF-447) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/675

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.188...v0.52.189

## 0.52.188 - 2026-12-25

<!-- npm-release:unreleased:start -->

- Overseer child reviews now attach bounded, non-groundable snapshot evidence (`fileStats`, pre/post-hunk enclosing context, and overlapping sibling task hints) outside prompt-cache prefixes and shed it before compacting patches.
- Calibrated Overseer causal verification and severity rules, promoted `gpt-6.2-sol:low` and `gpt-6.1-terra:low` ahead of `claude-haiku-5-5:medium` and `google/gemini-helium:medium` in `auto` reviewer resolution, separated blocking and note counts in shadow receipts, and added the dev-only `evals/overseer/` replay harness with first-class `--fork` support.

<!-- npm-release:unreleased:end -->

- Improve Overseer child evidence, calibration, default reviewer chain, and replay harness (#677) ([f1e593d](https://github.com/fitchmultz/pi-subagents/commit/f1e593d438b9301666e9f0b97b4df403b15c3efd))

### What's Changed

- Improve Overseer child evidence, calibration, default reviewer chain, and replay harness by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/677

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.187...v0.52.188

## 0.52.187 - 2026-12-25

<!-- npm-release:unreleased:start -->

- Intercom `last` keeps the previous visible reply when a Stop hook or an agy transcript contains only invisible characters or terminal formatting.

<!-- npm-release:unreleased:end -->

- Keep visible Intercom replies when external assistants return invisible text (#676) ([fd99d6f](https://github.com/fitchmultz/pi-subagents/commit/fd99d6f590de83fb0e62c9457033d391462ae583))

### What's Changed

- Keep visible Intercom replies when external assistants return invisible text by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/676

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.186...v0.52.187

## 0.52.186 - 2026-12-25

<!-- npm-release:unreleased:start -->

- `delegate` can fork through a specific session entry with `forkEntryId`. Pass a separate worktree as `cwd` to try an alternative without editing the main checkout.
- Opt in to `subagents.overseer.shadowJudge` to compare a second judge on live reviews without blocking actions or changing review decisions. Comparisons stay local and contain only metadata.

<!-- npm-release:unreleased:end -->

- Support historical fork entries and optional shadow Overseer judges (#674) ([61857c6](https://github.com/fitchmultz/pi-subagents/commit/61857c62be9de580941ed252bfe5216a77ca62a1))

### What's Changed

- Support historical fork entries and optional shadow Overseer judges by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/674

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.185...v0.52.186

## 0.52.185 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: align reference and tool help with runtime behavior (#673) ([405739d](https://github.com/fitchmultz/pi-subagents/commit/405739dc99b94d6a053a7e1990ffe281cdf847ae))

### What's Changed

- docs: align reference and tool help with model inheritance, persistent, and SSH intercom behavior by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/673

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.184...v0.52.185

## 0.52.184 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Reuse shared Anthropic review instructions across child tasks (#672) ([9270342](https://github.com/fitchmultz/pi-subagents/commit/9270342cf64c05102d48221a37c1f52c6bc3b4ce))

### What's Changed

- Reuse shared Anthropic review instructions across child tasks by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/672

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.183...v0.52.184

## 0.52.183 - 2026-12-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: refresh model examples to public gpt-6.3-astra routes (#671) ([25b827b](https://github.com/fitchmultz/pi-subagents/commit/25b827b2fa75198fdd5b36b2b61dd0afa5718fc9))

### What's Changed

- docs: refresh model examples to public gpt-6.3-astra routes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/671

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.182...v0.52.183

## 0.52.182 - 2026-12-24

<!-- npm-release:unreleased:start -->

- When an important user flow changes and the outcome is still unverified, Overseer prompts the main agent to have a fresh child try it end to end.

<!-- npm-release:unreleased:end -->

- Give important user flows an independent check when the outcome is unproven (#670) ([9b1a335](https://github.com/fitchmultz/pi-subagents/commit/9b1a335c3836693148340be997ff2da3c57a627f))

### What's Changed

- Give important user flows an independent check when the outcome is unproven by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/670

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.181...v0.52.182

## 0.52.181 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Overseer now uses results from `watch-pr` and `watch-run` just as it does for their `.mjs` scripts, so a completed check need not be repeated.

<!-- npm-release:unreleased:end -->

- Let Overseer recognize completed checks from watch-pr and watch-run (#669) ([839b4f1](https://github.com/fitchmultz/pi-subagents/commit/839b4f182d189e43b955702c2d8fc78f5b5650c3))

### What's Changed

- Let Overseer recognize completed checks from watch-pr and watch-run by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/669

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.180...v0.52.181

## 0.52.180 - 2026-12-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore: adopt stable tsrs and refresh dependency and CI pins (#668) ([874d8e6](https://github.com/fitchmultz/pi-subagents/commit/874d8e60c87705870d3f287a2e9dfd07b6825ad2))

### What's Changed

- chore: adopt stable tsrs and refresh dependency and CI pins by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/668

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.179...v0.52.180

## 0.52.179 - 2026-12-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Emit sibling roster deltas and clarify Intercom device help text (#667) ([46e65c1](https://github.com/fitchmultz/pi-subagents/commit/46e65c17bf86cea835feb47a6db6b98f2c01cc63))

### What's Changed

- Emit sibling roster deltas and clarify Intercom device help text (PIF-434) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/667

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.178...v0.52.179

## 0.52.178 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Show already-active siblings on a child's first request even when Intercom is still registering the child. (PSA-290)

<!-- npm-release:unreleased:end -->

- Join in-flight Intercom registration before looking up siblings (#666) ([4c9a4ba](https://github.com/fitchmultz/pi-subagents/commit/4c9a4ba255f50de9bc8a4da90ee5bda005f2bc83))

### What's Changed

- Show active siblings on the first request during registration (PSA-290) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/666

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.177...v0.52.178

## 0.52.177 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Show children their active siblings, task labels and claims so they can coordinate directly. (PSA-290)
- Show active Pi mains working on the same hosted repository or explicitly related work across projects and configured devices, without waiting for remote lookups or waking idle sessions. (PSA-290)
- Keep child reports available individually as they finish. Pi mains can list outstanding reports with `agent_runs` and mark them handled. Posthorse can carry their references across rollovers. (PSA-290)

<!-- npm-release:unreleased:end -->

- Show related work and keep child reports actionable across rollovers (PSA-290) (#665) ([a092080](https://github.com/fitchmultz/pi-subagents/commit/a0920800320e885207282e69a5ad82e617dbf020))

### What's Changed

- Show related work and keep child reports actionable across rollovers (PSA-290) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/665

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.176...v0.52.177

## 0.52.176 - 2026-12-24

<!-- npm-release:unreleased:start -->

- Retire `/skill:pi-subagents`. `agent_runs` now explains which IDs to use and what to check before continuing an interrupted run in Pi and MCP. (PSA-289)

<!-- npm-release:unreleased:end -->

- Fold run-ID and interrupted-run hints into tool descriptions and retire pi-subagents skill (PSA-289) (#664) ([15e3f21](https://github.com/fitchmultz/pi-subagents/commit/15e3f210c6c3c75931489e2bfff6aa6db6cd8972))

### What's Changed

- Fold run-ID and interrupted-run hints into tool descriptions and retire pi-subagents skill (PSA-289) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/664

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.175...v0.52.176

## 0.52.175 - 2026-12-23

<!-- npm-release:unreleased:start -->

- Send Intercom messages in parallel, even to different sessions on the same remote device. Each send keeps the sender’s identity and gets its own result.
- Reply using the exact address in each incoming Intercom message. One-way notices say when no reply is possible.
- Intercom guidance now lives in the `intercom` tool on Pi and MCP. The separate `/skill:pi-intercom` command is retired.

<!-- npm-release:unreleased:end -->

- Allow concurrent Intercom sends and give each message an exact reply address (PSA-287) (#662) ([00dd233](https://github.com/fitchmultz/pi-subagents/commit/00dd2337b91ce9d16804b6ab178e383fa0ab36f8))

### What's Changed

- Allow concurrent Intercom sends and give each message an exact reply address (PSA-287) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/662

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.174...v0.52.175

## 0.52.174 - 2026-12-23

<!-- npm-release:unreleased:start -->

- Live child turn counts and costs now update before tools run and when turns end, even if filesystem notifications are missed.

<!-- npm-release:unreleased:end -->

- Refresh live child telemetry at native tool and turn boundaries (PSA-288) (#663) ([3fa5d5f](https://github.com/fitchmultz/pi-subagents/commit/3fa5d5f5fd5c82b63f9866031991d7896b430b90))

### What's Changed

- Keep child progress current during long tools and background waits (PSA-288) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/663

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.173...v0.52.174

## 0.52.173 - 2026-12-23

<!-- npm-release:unreleased:start -->

- Overseer now reviews user experience in child diffs and parent coordination messages.

<!-- npm-release:unreleased:end -->

- Have Overseer advocate for the person using the product (PSA-286) (#661) ([6317be2](https://github.com/fitchmultz/pi-subagents/commit/6317be2ffd47324e5dffed68448e3697365a4337))

### What's Changed

- Have Overseer advocate for the person using the product (PSA-286) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/661

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.172...v0.52.173

## 0.52.172 - 2026-12-22

<!-- npm-release:unreleased:start -->

- Active Pi mains in the same local Git repository see one another and relevant tracked paths before coordinating over Intercom.
- Overseer follows changes to the effective standing rules between model requests in the same run.

<!-- npm-release:unreleased:end -->

- fix(observe): place esc close hint on far left of footer (#657) ([a48d507](https://github.com/fitchmultz/pi-subagents/commit/a48d507c4db947fd06a7353a9517a25d7008d8d5))

### What's Changed

- fix(observe): place esc close hint on far left of footer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/657
- Show active project leads before dividing work and keep reviews current by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/659
- Preserve a ready child’s model when the launcher publishes late by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/658
- Qualify subagents and detached schema validation against Pi 1.11.0 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/660

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.171...v0.52.172

## 0.52.171 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(agent): support model override on settled continue (#656) ([f73fddd](https://github.com/fitchmultz/pi-subagents/commit/f73fddd934914baa65ac8b00bc5339675d5b9402))

### What's Changed

- feat(agent): support model override on settled continue by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/656

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.170...v0.52.171

## 0.52.170 - 2026-12-21

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(preflight): suppress initial-model network discovery in headless workers (#655) ([5c9d1ae](https://github.com/fitchmultz/pi-subagents/commit/5c9d1aef8380062b31262100f7945a53ca9aef1b))

### What's Changed

- fix(preflight): suppress initial-model network discovery in headless workers by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/655

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.169...v0.52.170

## 0.52.169 - 2026-12-21

<!-- npm-release:unreleased:start -->

- Overseer excludes incorporated upstream changes from child reviews after merges and rebases, while keeping local commits and pending edits visible.

<!-- npm-release:unreleased:end -->

- Keep incorporated upstream changes out of Overseer child reviews (#654) ([4e5a558](https://github.com/fitchmultz/pi-subagents/commit/4e5a55845b2155c849e07b2d61eee42ba7d27424))

### What's Changed

- Keep incorporated upstream changes out of Overseer child reviews by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/654

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.168...v0.52.169

## 0.52.168 - 2026-12-21

<!-- npm-release:unreleased:start -->

- Intercom reports the running broker's package root and Git revision. Explicit `--upgrade` can switch commits at the same package version without older sessions switching it back.

<!-- npm-release:unreleased:end -->

- feat(intercom): expose running broker commit/root and allow same-version commit upgrades (#653) ([9683f40](https://github.com/fitchmultz/pi-subagents/commit/9683f405b776d2692fa021374423bdb786e9d687))

### What's Changed

- feat(intercom): expose running broker commit/root and allow same-version commit upgrades by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/653

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.167...v0.52.168

## 0.52.167 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent): stop watchdog check-ins for dead or interrupted unfinished runs (#652) ([32b9c6a](https://github.com/fitchmultz/pi-subagents/commit/32b9c6a6ad1bda1da8a9eb92b9860d944b2d2c3a))

### What's Changed

- fix(agent): stop watchdog check-ins for dead or interrupted unfinished runs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/652

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.166...v0.52.167

## 0.52.166 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Let Git resolve Intercom branches and keep unchanged HEAD refreshes cheap (#651) ([8187e01](https://github.com/fitchmultz/pi-subagents/commit/8187e010cfd7efa1ae114682909bb5b8640cb393))

### What's Changed

- Let Git resolve Intercom branches and keep unchanged HEAD refreshes cheap by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/651

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.165...v0.52.166

## 0.52.165 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Register Intercom sessions faster without launching Git in ordinary checkouts (#650) ([1d4f260](https://github.com/fitchmultz/pi-subagents/commit/1d4f2609ba8e0cd1ceae8cfe63633ac119206460))

### What's Changed

- Register Intercom sessions faster without launching Git in ordinary checkouts by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/650

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.164...v0.52.165

## 0.52.164 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(overseer): force short cache retention and add OpenAI Responses prefix caching (#649) ([c30cc0f](https://github.com/fitchmultz/pi-subagents/commit/c30cc0f0798ef77fc9899e01a3d280fe0f113996))

### What's Changed

- fix(overseer): force short cache retention and add OpenAI Responses prefix caching by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/649

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.163...v0.52.164

## 0.52.163 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Start subagents faster and skip unnecessary work during streamed turns (#648) ([cad391c](https://github.com/fitchmultz/pi-subagents/commit/cad391c021a9a263f9fcf9ec6634cd1cbc0dee40))

### What's Changed

- Start subagents faster and skip unnecessary work during streamed turns by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/648

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.162...v0.52.163

## 0.52.162 - 2026-12-20

<!-- npm-release:unreleased:start -->

- Native Pi mains now get a three-minute check-in on active children without a separate timer or polling.

<!-- npm-release:unreleased:end -->

- feat(agent): add native 3-minute active-child watchdog check-in (PSA-275) (#647) ([54fc8c6](https://github.com/fitchmultz/pi-subagents/commit/54fc8c6b5db123570013e96ab3f0138d02c751fa))

### What's Changed

- feat(agent): add native 3-minute active-child watchdog check-in (PSA-275) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/647

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.161...v0.52.162

## 0.52.161 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: polish /agents selected row bg, tool card chrome, scrollbar, and split labels (#646) ([6b2540f](https://github.com/fitchmultz/pi-subagents/commit/6b2540f9b1fde290933753ecf4b0177d9b39d302))

### What's Changed

- fix: polish /agents selected row bg, tool card chrome, scrollbar, and split labels by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/646

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.160...v0.52.161

## 0.52.160 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: redesign /agents viewer as persistent live split workbench (#645) ([669f4b5](https://github.com/fitchmultz/pi-subagents/commit/669f4b54756f89072e12b9156f549b05f717b637))

### What's Changed

- feat: redesign /agents viewer as persistent live split workbench by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/645

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.159...v0.52.160

## 0.52.159 - 2026-12-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Improve Overseer parent evidence, child diff scoping, pause calibration, and telemetry (#644) ([13937e2](https://github.com/fitchmultz/pi-subagents/commit/13937e2dae87f33b473c8b330ad2560b842101f5))

### What's Changed

- Improve Overseer parent evidence, child diff scoping, pause calibration, and telemetry by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/644

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.158...v0.52.159

## 0.52.158 - 2026-12-18

<!-- npm-release:unreleased:start -->

- Delegation waits for Pi to finish closing the temporary session used to select a model.

<!-- npm-release:unreleased:end -->

- fix: await Pi session cleanup before finishing delegation preflight (#643) ([bf88722](https://github.com/fitchmultz/pi-subagents/commit/bf887220556524abe8220b58865cb6c026fd1f53))

### What's Changed

- Wait for session cleanup before finishing delegation preflight by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/643

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.157...v0.52.158

## 0.52.157 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: keep live steering available in mains and delegated sessions (#642) ([eccb9d9](https://github.com/fitchmultz/pi-subagents/commit/eccb9d99488846ad0abc771da5d3d6381891dcce))

### What's Changed

- Keep live steering available in mains and delegated sessions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/642

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.156...v0.52.157

## 0.52.156 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.155 from 7d00521665df1842fbcb1ba07576a8d9e2b18344. Includes all changes since v0.52.154; the original release records remain unchanged.

- Keep Overseer reviews tied to the completed prompt for each run (#641) ([789233c](https://github.com/fitchmultz/pi-subagents/commit/789233c64cd17ecc4b83dcb65155ae895bc6dbff))

### What's Changed

- Keep user decisions, project checks and queued agent results with the right work by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/640
- Keep delayed reviews tied to the instructions for the triggering run by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/641

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.154...v0.52.156

## 0.52.155 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep user decisions, project checks and queued agent results with the right work (#640) ([1640301](https://github.com/fitchmultz/pi-subagents/commit/164030157e24cb716803d5fe718f0238a3283494))

### What's Changed

- Keep user decisions, project checks and queued agent results with the right work by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/640

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.154...v0.52.155

## 0.52.154 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep instructions, check results and senders clear across agent handoffs (#639) ([69f052e](https://github.com/fitchmultz/pi-subagents/commit/69f052e29567d896d35bb5adec44175b9f7f596f))

### What's Changed

- Keep instructions, check results and senders clear across agent handoffs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/639

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.153...v0.52.154

## 0.52.153 - 2026-12-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Hold actor startup until the stop-before-admission fixture queues both commands (#637) ([0ccd258](https://github.com/fitchmultz/pi-subagents/commit/0ccd258b7cd89a96c7f01a557cfe7206be65d746))

### What's Changed

- Verify Stop before prompt admission without racing actor startup by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/637
- Keep owner decisions and checkpoint corrections in order in Overseer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/638

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.152...v0.52.153

## 0.52.152 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Android ARM64 development checkouts use the pinned TypeScript compiler from npm. Git installs without development dependencies still use native `tsgo`.

<!-- npm-release:unreleased:end -->

- Adopt Strict Oxlint and Oxfmt v6 and use pinned TypeScript on Android ARM64 (#636) ([c516d17](https://github.com/fitchmultz/pi-subagents/commit/c516d177aa449aab5aa2bd4a205d74871b340bf2))

### What's Changed

- Adopt Strict Oxlint and Oxfmt v6 and use pinned TypeScript on Android ARM64 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/636

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.151...v0.52.152

## 0.52.151 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep each quoted reply paired with its answer in Overseer reviews (#635) ([0d3bc6d](https://github.com/fitchmultz/pi-subagents/commit/0d3bc6dff5608b1e719796faa2c404dd4db50ea8))

### What's Changed

- Keep each quoted reply paired with its answer in Overseer reviews by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/635

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.150...v0.52.151

## 0.52.150 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer keeps local edits in review without blaming a child for upstream changes when a new topic rebases directly onto a fetched commit.

<!-- npm-release:unreleased:end -->

- Keep fetched changes out of Overseer reviews after a topic rebase with autostash (#634) ([2173354](https://github.com/fitchmultz/pi-subagents/commit/21733542c03a21f1c1245717749d6a3fc60916e6))

### What's Changed

- Keep fetched changes out of Overseer reviews after a topic rebase with autostash by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/634

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.149...v0.52.150

## 0.52.149 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer keeps recent check results with their PR and commit when several checks compete for space in a parent review.

<!-- npm-release:unreleased:end -->

- Keep recent check results and their targets together in Overseer reviews (#633) ([085e95b](https://github.com/fitchmultz/pi-subagents/commit/085e95bee105dce3ea694e1e25c68ae46438f7eb))

### What's Changed

- Keep recent check results and their targets together in Overseer reviews by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/633

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.148...v0.52.149

## 0.52.148 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Keep quoted replies separate from owner instructions in Overseer (#632) ([1f5653a](https://github.com/fitchmultz/pi-subagents/commit/1f5653a2d3119067b23aca2aa8aa4ced00fa42be))

### What's Changed

- Keep quoted replies separate from owner instructions in Overseer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/632

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.147...v0.52.148

## 0.52.147 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer no longer attributes verified upstream fast-forwards in a shared checkout to a child or mistakes them for lost work after linked checkout removal.

<!-- npm-release:unreleased:end -->

- Ground Overseer reviews in branch-matched steered question answers (#630) ([dad0d6e](https://github.com/fitchmultz/pi-subagents/commit/dad0d6e2e2cd5ed7900613c1fb4c75bc565c7248))

### What's Changed

- Include steered question answers in Overseer reviews by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/630
- Keep verified upstream fast-forwards out of Overseer child reviews by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/631

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.146...v0.52.147

## 0.52.146 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Skip identical Overseer retries when Responses rejects an oversized input field (#629) ([9b34917](https://github.com/fitchmultz/pi-subagents/commit/9b34917ca6fb86b5c1ebc7b7711e164b928a215b))

### What's Changed

- Skip identical Overseer retries for oversized Responses input fields by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/629

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.145...v0.52.146

## 0.52.145 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Child agents start faster and use less memory on Fitch Pi by skipping the interactive interface.

<!-- npm-release:unreleased:end -->

- perf: start child agents with the headless SDK on Fitch Pi (#628) ([d0bf661](https://github.com/fitchmultz/pi-subagents/commit/d0bf6618f555512217d458c572f5176e4161df96))

### What's Changed

- perf: start child agents with the headless SDK on Fitch Pi by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/628

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.144...v0.52.145

## 0.52.144 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(overseer): cache the reviewer prefix across Anthropic effort messages (#627) ([e9d786b](https://github.com/fitchmultz/pi-subagents/commit/e9d786b58bd23e8b8041dd44c3cc2ad6b1b517cb))

### What's Changed

- fix(overseer): cache the reviewer prefix across Anthropic effort messages by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/627

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.143...v0.52.144

## 0.52.143 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(subagents,overseer): demand-driven child prewarm, parallel diff/lazy patch, fast oversized fallback, and prompt caching (#626) ([9f31da1](https://github.com/fitchmultz/pi-subagents/commit/9f31da1ebc135ab022805495c8abd69d55b88dd8))

### What's Changed

- perf(subagents,overseer): demand-driven child prewarm, parallel diff/lazy patch, fast oversized fallback, and prompt caching by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/626

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.142...v0.52.143

## 0.52.142 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer keeps global instructions and owner messages ahead of large repository `AGENTS.md` files when space is tight.

<!-- npm-release:unreleased:end -->

- Keep global instructions and owner chat intact in Overseer reviews of large repositories (#625) ([861ebc6](https://github.com/fitchmultz/pi-subagents/commit/861ebc684ea39bc14e4e1f9d89380e71874aa7f7))

### What's Changed

- Keep global instructions and owner chat intact in Overseer reviews of large repositories by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/625

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.141...v0.52.142

## 0.52.141 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer keeps filenames relative to the removed worktree even when its parent path includes a symlink.
- Intercom upgrades wait for the running broker to recover when a replacement crashes before confirming the handoff.

<!-- npm-release:unreleased:end -->

- Keep removed worktree paths relative and let Intercom upgrades recover after a crash (#624) ([269ad6e](https://github.com/fitchmultz/pi-subagents/commit/269ad6e856a3bd5244d3abbcd6c82bd79c1ba5f9))

### What's Changed

- Keep removed worktree paths relative and let Intercom upgrades recover after a crash by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/624

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.140...v0.52.141

## 0.52.140 - 2026-12-17

<!-- npm-release:unreleased:start -->

- Overseer reviews committed changes after a clean linked worktree is removed without asking the parent to inspect a missing diff (PSA-273).

<!-- npm-release:unreleased:end -->

- Keep Overseer reviewing committed changes after clean linked worktree removal (#623) ([9b33558](https://github.com/fitchmultz/pi-subagents/commit/9b3355821ef2629129c4ee4cf222a43ef6ad2c6f))

### What's Changed

- Keep Overseer reviewing committed changes after clean linked worktree removal by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/623

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.139...v0.52.140

## 0.52.139 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: read Overseer restore status across both Pi event types (#622) ([e536fde](https://github.com/fitchmultz/pi-subagents/commit/e536fde6541d0d4e39a908548fdac46b054e9c68))

### What's Changed

- Fix Overseer restore detection lint on Fitch Pi by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/622

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.138...v0.52.139

## 0.52.138 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: prewarm single-use child runners and reduce snapshot and inventory I/O (#621) ([8714b0c](https://github.com/fitchmultz/pi-subagents/commit/8714b0c7ce113dad5acfee5337dfbfcd0912710c))

### What's Changed

- perf: prewarm single-use child runners and reduce snapshot and inventory I/O by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/621

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.137...v0.52.138

## 0.52.137 - 2026-12-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: cut Intercom broker wait and child boot latency (#620) ([ace2a95](https://github.com/fitchmultz/pi-subagents/commit/ace2a959b885919a496a95ad036e03c4b7b86f30))

### What's Changed

- perf: speed up cold Intercom broker startup and subagent child boot by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/620

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.136...v0.52.137

## 0.52.136 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(overseer): call getHeader directly and drop arbitrary history/baseline caps (#619) ([f0a6c65](https://github.com/fitchmultz/pi-subagents/commit/f0a6c65b35cda2c2b066cd9660fac859c0ed076b))

### What's Changed

- refactor(overseer): call getHeader directly and drop arbitrary history/baseline caps by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/619

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.135...v0.52.136

## 0.52.135 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: deduplicate agent/intercom journal text and add missing-cwd sibling hints (#618) ([d6164b8](https://github.com/fitchmultz/pi-subagents/commit/d6164b8ebbdbfa8e1665423d73889319929ac722))

### What's Changed

- perf: deduplicate agent/intercom journal text and add missing-cwd sibling hints by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/618

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.134...v0.52.135

## 0.52.134 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): add global on/off toggle for new sessions (#617) ([e36088e](https://github.com/fitchmultz/pi-subagents/commit/e36088e86d3e188b47d645d819ab5eb796a6b8ce))

### What's Changed

- feat(overseer): add global on/off toggle for new sessions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/617

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.133...v0.52.134

## 0.52.133 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.132 from 2a43f57f97cc30ea7f55d89caf9356de2fad9813. Includes all changes since v0.52.130; the original release records remain unchanged.

- fix(ci): run npm publish after covered release qualification (#616) ([1de607c](https://github.com/fitchmultz/pi-subagents/commit/1de607c33a9e85f53af900333093c5d537fd3bcb))

### What's Changed

- perf: optimize child launch, run inventory, receipts, and Intercom efficiency by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/613
- fix: resolve CI flakes, drop pre-0.52.130 compat, and streamline CI/integration suite by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/615
- fix(ci): run npm publish after covered release qualification by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/616

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.130...v0.52.133

## 0.52.132 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.131 from 6eb00b6d8d0c43aec8423d3d293c8c5bd64fe8cc. Includes all changes since v0.52.130; the original release records remain unchanged.

- fix: resolve CI flakes, drop pre-0.52.130 compat, and streamline CI/integration suite (#615) ([7c8c1a2](https://github.com/fitchmultz/pi-subagents/commit/7c8c1a246428e99f67abab2c9d5e370d32a2b31e))

### What's Changed

- perf: optimize child launch, run inventory, receipts, and Intercom efficiency by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/613
- fix: resolve CI flakes, drop pre-0.52.130 compat, and streamline CI/integration suite by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/615

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.130...v0.52.132

## 0.52.131 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: optimize child launch, run inventory, receipts, and Intercom efficiency (#613) ([082472e](https://github.com/fitchmultz/pi-subagents/commit/082472e4ad9d4632b731d566bfa86d170af6b16f))

### What's Changed

- perf: optimize child launch, run inventory, receipts, and Intercom efficiency by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/613

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.130...v0.52.131

## 0.52.130 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.129 from 266518dfa844502dd0549caa4f58bc026b54c06c. Includes all changes since v0.52.126; the original release records remain unchanged.

- test(cleanup): guard teardown SIGKILL against ESRCH and Linux zombie reaping (#614) ([0109e0a](https://github.com/fitchmultz/pi-subagents/commit/0109e0a76e8c3b2787161ece6111383d3ef29c31))

### What's Changed

- fix(agent,intercom): always deliver all subagent and Overseer messages as steering by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/610
- test(overseer): write polled fixture files atomically by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/611
- test(overseer): use write-file-atomic for non-empty polled fixture writes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/612
- test(cleanup): guard teardown SIGKILL against ESRCH and Linux zombie reaping by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/614

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.126...v0.52.130

## 0.52.129 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.128 from 946f98535b66b02413c0d51ed49e69a6a99da9ec. Includes all changes since v0.52.126; the original release records remain unchanged.

- test(overseer): use write-file-atomic for non-empty polled fixture writes (#612) ([0262ad0](https://github.com/fitchmultz/pi-subagents/commit/0262ad049d423358ae8bed3cfe1cf05f1a1d3a13))

### What's Changed

- fix(agent,intercom): always deliver all subagent and Overseer messages as steering by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/610
- test(overseer): write polled fixture files atomically by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/611
- test(overseer): use write-file-atomic for non-empty polled fixture writes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/612

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.126...v0.52.129

## 0.52.128 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.127 from 0853872a024c4cdeaf464894bda777c38538289b. Includes all changes since v0.52.126; the original release records remain unchanged.

- test(overseer): write polled fixture files atomically (#611) ([83e26a5](https://github.com/fitchmultz/pi-subagents/commit/83e26a5ae8aaf9d7a4058cd1782aa9adc7e05dbf))

### What's Changed

- fix(agent,intercom): always deliver all subagent and Overseer messages as steering by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/610
- test(overseer): write polled fixture files atomically by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/611

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.126...v0.52.128

## 0.52.127 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent,intercom): always deliver all subagent and Overseer messages as steering (#610) ([6f56fbb](https://github.com/fitchmultz/pi-subagents/commit/6f56fbb934b2010aba1297c820d49a4df92787c0))

### What's Changed

- fix(agent,intercom): always deliver all subagent and Overseer messages as steering by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/610

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.126...v0.52.127

## 0.52.126 - 2026-12-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): reviewer memory, completion notes, shared-worktree scoping, and transient retry (#608) ([2bbd9f6](https://github.com/fitchmultz/pi-subagents/commit/2bbd9f6b99f71289b6b94ca9692d574c0b5010d6))

### What's Changed

- feat(overseer): reviewer memory, completion notes, shared-worktree scoping, and transient retry by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/608
- fix(intercom): steer active Codex sessions instead of queueing follow-ups by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/609

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.125...v0.52.126

## 0.52.125 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): wake idle parents on non-blocking heads-up notes (#607) ([78d26f4](https://github.com/fitchmultz/pi-subagents/commit/78d26f4bf9532b687dfb9fa18f7ff8913cd3ce0f))

### What's Changed

- feat(overseer): wake idle parents on non-blocking heads-up notes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/607

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.124...v0.52.125

## 0.52.124 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent): restore explicit parallel-children batch trigger in delegate and Overseer (#606) ([ff65a96](https://github.com/fitchmultz/pi-subagents/commit/ff65a9670b85795f86ec656ad61e0266ab54226b))

### What's Changed

- fix(agent): restore explicit parallel-children batch trigger in delegate and Overseer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/606

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.123...v0.52.124

## 0.52.123 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- docs: rewrite README around delegation and Intercom workflows and map architecture in AGENTS.md (#605) ([1048d92](https://github.com/fitchmultz/pi-subagents/commit/1048d927a0783b57e4e3a773d22da986db32212a))

### What's Changed

- docs: rewrite README around human delegation and Intercom workflows and map architecture in AGENTS.md by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/605

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.122...v0.52.123

## 0.52.122 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): redesign reviewer model, async swarm review, standing rules, and fenced checkpoints (#604) ([ff28d31](https://github.com/fitchmultz/pi-subagents/commit/ff28d31f0f4047ddc0e3a65b94b020cb3a9d5a2d))

### What's Changed

- feat(overseer): redesign reviewer model, async swarm review, standing rules, and fenced checkpoints by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/604

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.121...v0.52.122

## 0.52.121 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: align Overseer judge prompts, Intercom last paging hints, and naming contracts (#603) ([d2cc66f](https://github.com/fitchmultz/pi-subagents/commit/d2cc66f4f76e12566335eb6518919a71193fcf6f))

### What's Changed

- fix: align Overseer judge prompts, Intercom last paging hints, and naming contracts by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/603

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.120...v0.52.121

## 0.52.120 - 2026-12-15

<!-- npm-release:unreleased:start -->

- Parents receive one interruption notice when an admitted child exits without saving a result. Continuing the conversation retires the old wait. (PSA-253)
- Guidance sent during child startup reaches the delegated turn after input and authentication checks. (PSA-254)
- Children stop if their owner dies during startup, even inside a stalled extension hook. (PSA-255)
- A damaged run appears as unavailable without hiding healthy siblings from the run list or background work. (PSA-256)
- Fitch Pi SDK sessions with different agent directories keep child settings and run records separate. (PSA-257)
- Run inspection pages fit 50 KiB and 2,000 lines, report out-of-range offsets, and let scripts read failed children alongside successful ones. Stop receipts omit output, cancelled stops do nothing, and retry guidance reflects whether a child is alive. (PSA-258)

- Intercom queues messages during manual compaction and wakes Pi afterward, even if compaction is cancelled. A failed bridge mailbox no longer blocks other peers' wakes.
- Cross-device messages include the sender's exact reply target. Cancelling before dispatch stops a local send, malformed sends identify the field to fix, and uncertain deliveries keep their original message ID.
- Intercom marks peers without a last-response reader, explains action-specific arguments and local-only reads, reports the valid range past the last page, and refreshes idle peers after `/cwd`.

- Claude Code, Codex, and Antigravity keep queued messages and child completions when a hook disconnects. Reconnecting a main wakes parked children with pending mail, and closing during startup releases ownership cleanly.
- Antigravity waits for the next invocation to deliver quiet notes. Codex wakes for queued work after a failed request, refreshes missing Stop replies from history, and stops paging before the broker times out.
- Claude Code keeps reply pages tied to the same Stop across reconnects and reads only transcript updates when refreshing titles.

- Overseer reviews edits made through codemode and background commands, including edits in worktrees the child has left. (PSA-230)
- Parent checks cover high-impact background commands and retry the preferred judge on the next action after a temporary failure. (PSA-230)
- Child reviews accept only changed lines from the named file, even with custom Git settings or non-ASCII paths. Patches over 64 MiB require manual review. (PSA-230)
- Switching Overseer back on leaves cancelled reviews cancelled. Continuing a settled child uses the current branch’s owner instructions. (PSA-230)
- Non-blocking notes reach the parent once even when the child finishes before the next scan. (PSA-230)

<!-- npm-release:unreleased:end -->

- fix: resolve Overseer, delegation lifecycle, Intercom delivery, and external harness audit defects (PSA-230, PSA-253–270) (#602) ([711b96b](https://github.com/fitchmultz/pi-subagents/commit/711b96b0d698412e1e6cfd71b1070f04b55560db))

### What's Changed

- fix: resolve Overseer, delegation lifecycle, Intercom delivery, and external harness audit defects (PSA-230, PSA-253–270) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/602

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.119...v0.52.120

## 0.52.119 - 2026-12-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(intercom): use Codex app-server API, Stop-cached last, and native AbortSignal sockets (#601) ([a7ee30b](https://github.com/fitchmultz/pi-subagents/commit/a7ee30bee416b7bb33a7e8c5f85901fdeeb6e2e3))

### What's Changed

- refactor(intercom): use Codex app-server API, Stop-cached last, and native AbortSignal sockets by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/601

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.118...v0.52.119

## 0.52.118 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(intercom): native cross-harness interoperability for Antigravity, Claude Code, and Codex (#600) ([bde468b](https://github.com/fitchmultz/pi-subagents/commit/bde468b0bc35e489060df15e98865a2283c6e854))

### What's Changed

- feat(intercom): native cross-harness interoperability for Antigravity, Claude Code, and Codex by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/600

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.117...v0.52.118

## 0.52.117 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: lazy subagent attachment, shared bridge SQLite pool, WASM fast-path, broker/presence dedup, and agy leak fixes (#599) ([c9449cd](https://github.com/fitchmultz/pi-subagents/commit/c9449cd479d01eeedd82b9bbbfa35f4e50c10d7a))

### What's Changed

- perf: lazy subagent attachment, shared bridge SQLite pool, WASM fast-path, broker/presence dedup, and agy leak fixes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/599

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.116...v0.52.117

## 0.52.116 - 2026-12-14

<!-- npm-release:unreleased:start -->

- Children respect `-builtin:tool-search` and use scripts for direct tools when `codemode.mode` is `"only"`. (PIF-362)
- `/overseer off` and `/overseer-judge off` cancel pending parent checks so a late verdict cannot block an action after you turn checks back on. (PIF-362)

<!-- npm-release:unreleased:end -->

- Honor child tool settings and cancel pending reviews when Overseer is turned off (PIF-362) (#598) ([da857fc](https://github.com/fitchmultz/pi-subagents/commit/da857fc9f18ef6b35cd1a3324b3b24e8d0284b7e))

### What's Changed

- Honor child tool settings and cancel pending reviews when Overseer is turned off (PIF-362) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/598

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.115...v0.52.116

## 0.52.115 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- On Fitch Pi, reading a complete child report directly with `agent_runs inspect` no longer wakes the parent again for the same report.

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.52.114 from cc51d7685baca08d14dda148e98a1aeb1002d5be. Includes all changes since v0.52.113; the original release records remain unchanged.

- test(agent): distinguish unread siblings from inspected reports (PIF-360) (#597) ([e3dbeaf](https://github.com/fitchmultz/pi-subagents/commit/e3dbeafecd2cab69a21840c03531cb5550b1f8fe))

### What's Changed

- Skip a duplicate wake after the parent reads a complete child report by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/596
- Keep both reports unread in the queue ordering test (PIF-360) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/597

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.113...v0.52.115

## 0.52.114 - 2026-12-14

<!-- npm-release:unreleased:start -->

- On Fitch Pi, reading a complete child report directly with `agent_runs inspect` no longer wakes the parent again for the same report.

<!-- npm-release:unreleased:end -->

- Skip a duplicate wake after the parent reads a complete child report (#596) ([bf586e4](https://github.com/fitchmultz/pi-subagents/commit/bf586e4364e5c97bf6483a536c097a8757adf114))

### What's Changed

- Skip a duplicate wake after the parent reads a complete child report by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/596

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.113...v0.52.114

## 0.52.113 - 2026-12-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent,intercom): model thinking defaults, claim resets, prefix IDs, warm status, and followUp completions (#595) ([e339da9](https://github.com/fitchmultz/pi-subagents/commit/e339da96ca814fc5acf4384be84b744bae064d1c))

### What's Changed

- fix(agent,intercom): model thinking defaults, claim resets, prefix IDs, warm status, and followUp completions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/595

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.112...v0.52.113

## 0.52.112 - 2026-12-13

<!-- npm-release:unreleased:start -->

- Children keep hosted reasoning deadlines when compaction retains messages and clear them on a full reset. New workers use Fitch Pi’s current Git package after updates.

<!-- npm-release:unreleased:end -->

- Align hosted Persistent deadlines and Git package resolution with Fitch Pi (#742) (#594) ([ab08912](https://github.com/fitchmultz/pi-subagents/commit/ab08912fcd035070b8f63ec69d834b96f8f60970))

### What's Changed

- Align hosted Persistent deadlines and Git package resolution with Fitch Pi (#742) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/594

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.111...v0.52.112

## 0.52.111 - 2026-12-13

<!-- npm-release:unreleased:start -->

- Failed children no longer replay their prompts on wake. Resuming after a project move or Pi update keeps the correct project, model and installed package.
- Hosted reasoning deadlines now report failure on expiry. Continuing the child in persistent mode renews its deadline.

<!-- npm-release:unreleased:end -->

- Harden child continuation fencing, parked mode handoffs, and multi-update runtime recovery (#593) ([6fa1ff9](https://github.com/fitchmultz/pi-subagents/commit/6fa1ff96817143393daa10db4038e3b38fe90d6a))

### What's Changed

- Harden child continuation fencing, parked mode handoffs, and multi-update runtime recovery by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/593

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.110...v0.52.111

## 0.52.110 - 2026-12-13

<!-- npm-release:unreleased:start -->

- `/agents` shows one loading message while it opens a child's history instead of one per entry.

<!-- npm-release:unreleased:end -->

- Show one loading line while /agents opens child history (#592) ([f38e64d](https://github.com/fitchmultz/pi-subagents/commit/f38e64df9338083f4a9d74293a55c32e83d772e5))

### What's Changed

- Show one loading line while /agents opens child history by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/592

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.109...v0.52.110

## 0.52.109 - 2026-12-13

<!-- npm-release:unreleased:start -->

- Running sessions can launch and resume children after `pi update`. Retrying a failed wake recovers a parked child if it never became ready and its saved state is intact.

<!-- npm-release:unreleased:end -->

- Keep child launches and parked conversations working across Pi updates (#591) ([cdda97b](https://github.com/fitchmultz/pi-subagents/commit/cdda97b79408e23e1ebc4f0bd1e861d7100fe290))

### What's Changed

- Keep child launches and parked conversations working across Pi updates by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/591

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.108...v0.52.109

## 0.52.108 - 2026-12-13

<!-- npm-release:unreleased:start -->

- Any parent model can delegate a persistent GPT-6.3 Astra child on Fitch Pi. `agent_runs`, the widget and `/agents` show its mode and elapsed time.

<!-- npm-release:unreleased:end -->

- Let any parent delegate and monitor persistent GPT-6.3 Astra children (#589) ([d105960](https://github.com/fitchmultz/pi-subagents/commit/d10596003617ab0f8cfd682221ad7d126d46a276))

### What's Changed

- Let any parent delegate and monitor persistent GPT-6.3 Astra children by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/589

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.107...v0.52.108

## 0.52.107 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Start Intercom through symlinked installs and test the selected Pi host (#588) ([67f4b7b](https://github.com/fitchmultz/pi-subagents/commit/67f4b7bc8540f19b92ffdd04056c49c8f91b6c89))

### What's Changed

- Start Intercom through symlinked installs and test the selected Pi host by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/588

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.106...v0.52.107

## 0.52.106 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Register macOS child shells without starting another Node process (#586) ([cdf8f70](https://github.com/fitchmultz/pi-subagents/commit/cdf8f70fbdf66dc051fc861728466c4c543f34a5))

### What's Changed

- Register macOS child shells without starting another Node process by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/586
- Resolve and batch Intercom session lists without repeated history scans by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/587

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.105...v0.52.106

## 0.52.105 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Check live macOS launchers without spawning ps every second (#585) ([1a30702](https://github.com/fitchmultz/pi-subagents/commit/1a30702dce4fc3cd1cb0251d1b574efa23aa21a5))

### What's Changed

- Check live macOS launchers without spawning ps every second by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/585

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.104...v0.52.105

## 0.52.104 - 2026-12-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Deliver healthy completions when a sibling result is unreadable (#584) ([aa719e4](https://github.com/fitchmultz/pi-subagents/commit/aa719e4b3f7f130c111a9ceba4d8ecbec7e74f69))

### What's Changed

- Deliver healthy completions when a sibling result is unreadable by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/584

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.103...v0.52.104

## 0.52.103 - 2026-12-12

<!-- npm-release:unreleased:start -->

- Forks and continuations now warn when switching Claude thinking on or off can invalidate the prompt cache. The requested change still goes through.

<!-- npm-release:unreleased:end -->

- Warn when disabling or re-enabling Claude thinking changes the cached prefix (#583) ([2094b24](https://github.com/fitchmultz/pi-subagents/commit/2094b24cc46ae7189fa09a072bb976d05359ad71))

### What's Changed

- Warn when Claude thinking toggles affect fork and continuation caching (PSA-246) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/583

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.102...v0.52.103

## 0.52.102 - 2026-12-12

<!-- npm-release:unreleased:start -->

- Keep Intercom mail and existing connections through broker upgrades on Termux, where Android denies hard links. The first upgrade from an older broker takes effect when that broker exits.

<!-- npm-release:unreleased:end -->

- Keep Intercom broker upgrades working on Termux without hard links (PSA-246) (#582) ([c0cdaaa](https://github.com/fitchmultz/pi-subagents/commit/c0cdaaac6e0d866e57c7b7f1bfa3731757d66cf8))

### What's Changed

- Keep Intercom broker upgrades working on Termux without hard links (PSA-246) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/582

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.101...v0.52.102

## 0.52.101 - 2026-12-12

<!-- npm-release:unreleased:start -->

- Require Pi 1.9.0 or later and preserve parent tool declarations in forked conversations on Google AI Ultra (PEA-243).

- Keep long-running Intercom brokers upgradable on macOS when overnight cleanup removes old files from `/tmp`.

- Continuing a child with an explicit working directory now resets the child's `change_dir` selection even in its original checkout. On Fitch Pi, waking a child after a move restores the working state it parked in the new directory.

<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.100 from 3a7bf053bce5e30799685ad2b533d50d206be504. Includes all changes since v0.52.99; the original release records remain unchanged.

- Honor explicit working directories and restore parked children after a move (PSA-246) (#579) ([a9ad140](https://github.com/fitchmultz/pi-subagents/commit/a9ad140664105a3891057f9daf213f27cc26eeca))

### What's Changed

- chore(docs): audit, enforce, and ablate unstructured agent docs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/553
- test(intercom): derive newer broker version dynamically in spawn upgrade test by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/554
- fix(intercom): settle competing broker upgrades before retrying (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/555
- refactor(intercom): enforce claim-before-pid read ordering across broker spawn loops (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/557
- chore(deps): override transitive minimatch to 11.0.10 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/556
- test(subagents): exercise structured codemode hints in fork cache test by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/559
- feat(agy): publish active subagents status and add read-only observer CLI by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/561
- fix(agy): resolve observer action helpers from host pi-tui and handle symlinked observe-cli by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/562
- Support Google AI Ultra on Pi 1.9.0 and trim packaged scripts (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/563
- Preserve fork tool declarations on the Gemini fallback by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/564
- Declare OS targets and drop redundant Google AI Ultra mid-convo override (PEA-243) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/565
- Shut down the parent runtime in fork-cache tests (PSA-245) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/566
- Allow best-effort Windows installs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/567
- Fix cooperative Windows child shutdown by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/568
- Make overseer Git review asynchronous and cancellable by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/569
- Reduce subagents and Intercom session startup work by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/570
- refactor: require explicit replacement proof mode on observeChildProcessReplaced by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/572
- chore: upgrade Pi devDependencies to 1.9.1 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/573
- fix: serialize native wakes around git snapshots/finalization, kill git trees, restore terminal git timeout, and harden stop/attachment by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/574
- fix(parking): store journal-backed snapshots and prune stale/oversized parking files by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/575
- feat: promotable lane continuations, cwd-change race fix, fork cache guards, and skeptic-gated overseer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/576
- Let Node schedule native integration scenarios across existing workers by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/577
- Simplify child reuse guidance and warn on ChatGPT effort changes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/578
- Keep live Intercom brokers upgradable after macOS temporary-file cleanup (PSA-246) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/580
- Make the Intercom socket reclaim test deterministic on macOS (PSA-246) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/581
- Honor explicit working directories and restore parked children after a move (PSA-246) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/579

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.99...v0.52.101

## 0.52.100 - 2026-12-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(docs): audit, enforce, and ablate unstructured agent docs (#553) ([96c4bae](https://github.com/fitchmultz/pi-subagents/commit/96c4baee5b46a89c346825868042f6bcbdc5df6a))

### What's Changed

- chore(docs): audit, enforce, and ablate unstructured agent docs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/553

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.99...v0.52.100

## 0.52.99 - 2026-12-06

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(subagents): surface passive turns, compactions, and costUsd telemetry (2/2) (#552) ([83a6adf](https://github.com/fitchmultz/pi-subagents/commit/83a6adf696bac5272328b0265b899bfb0c2de889))

### What's Changed

- feat(subagents): surface passive turns, compactions, and costUsd telemetry (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/552

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.98...v0.52.99

## 0.52.98 - 2026-12-06

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent): omit details.result.contributions from agent-completion notices (PSA-242) (#551) ([ecb39a5](https://github.com/fitchmultz/pi-subagents/commit/ecb39a5aa36e91ea1d408c9eebc7d2f5d2694d37))

### What's Changed

- fix(agent): omit contributions from agent-completion notices (PSA-242) (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/551

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.97...v0.52.98

## 0.52.97 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(dev): mention /reload in warmup errors and add local test:fork runner (PSA-241) (#550) ([fc4535c](https://github.com/fitchmultz/pi-subagents/commit/fc4535c806c03f0b801bc21be0f558ca7656ca50))

### What's Changed

- feat(dev): mention /reload in warmup errors and add local test:fork runner (PSA-241) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/550

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.96...v0.52.97

## 0.52.96 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.95 from da1ca16213f5c7678ed6202b5099f6409634f6d8. Includes all changes since v0.52.94; the original release records remain unchanged.

- fix(intercom-broker): restore PID file before socket on rollback and await both inodes (#549) ([72c6816](https://github.com/fitchmultz/pi-subagents/commit/72c68162b7e80cedbac430109d0615511c969325))

### What's Changed

- test(single-agent): register change_dir in invalid cwd owner fixture by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/548
- fix: harden pre-readiness cancel, warm session modules, and bound fallback card preview (PSA-240) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/547
- fix(intercom-broker): restore PID file before socket on rollback and await both inodes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/549

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.94...v0.52.96

## 0.52.95 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- test(single-agent): register change_dir in invalid cwd owner fixture (#548) ([2818d7c](https://github.com/fitchmultz/pi-subagents/commit/2818d7cc5bd285729f36b7921d41b2048ddfa97a))

### What's Changed

- test(single-agent): register change_dir in invalid cwd owner fixture by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/548
- fix: harden pre-readiness cancel, warm session modules, and bound fallback card preview (PSA-240) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/547

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.94...v0.52.95

## 0.52.94 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent): preserve child tool schemas and avoid duplicate Codemode hints on forks (#546) ([c5fbbe3](https://github.com/fitchmultz/pi-subagents/commit/c5fbbe3b8104890b189374ec627ee4362501d11f))

### What's Changed

- fix(agent): preserve child tool schemas and avoid duplicate Codemode hints on forks by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/546

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.93...v0.52.94

## 0.52.93 - 2026-12-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor(agent): simplify fileless session handoffs (#545) ([3546260](https://github.com/fitchmultz/pi-subagents/commit/3546260241fdbdadab8c1014700d454bab62a160))

### What's Changed

- refactor(agent): simplify fileless session handoffs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/545

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.92...v0.52.93

## 0.52.92 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Preserve `ask_question` in `context: "fork"` child tool declarations when the parent declared it and the model cannot remove tools mid-conversation without invalidating the prompt cache, while blocking child `ask_question` execution and keeping `fresh` and mid-convo-capable fork children filtered (PSA-237).
- Limit `notes` to `list`, `read`, and `search` in `readOnly: true` children (PSA-237).
- Detach session ownership without killing active background child runs across `/new`, `/resume`, and `/fork`, and keep buffered `overseer-note` receipts isolated from dropped steering completions at `turn_end` (PSA-237).

<!-- npm-release:unreleased:end -->

- fix(agent): preserve fork tool declarations and retained child ownership (#542) ([b81d2cb](https://github.com/fitchmultz/pi-subagents/commit/b81d2cb52096d4709a05fac64c673008c416a79e))

### What's Changed

- fix(agent): preserve fork tool cache, guard readOnly notes, and retain runs across session switches (PSA-237) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/542

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.91...v0.52.92

## 0.52.91 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.90 from bec4b215d3220dbd1a65618a54c51557ad8ca520. Includes all changes since v0.52.88; the original release records remain unchanged.

- fix(agent): keep child SIGTERM/SIGINT handlers installed through runtime disposal (PSA-239) (#544) ([e6ae0b8](https://github.com/fitchmultz/pi-subagents/commit/e6ae0b8c0c04beb2b93c4ea1db3419607421a059))

### What's Changed

- perf(agent,intercom): make extension factory synchronous and defer heavy execution submodules (PSA-236) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/540
- fix(agent,intercom): resolve source runtime entry paths via fileURLToPath (PSA-238) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/543
- perf: read session entry metadata without hydrating archived images by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/541
- fix(agent): keep child SIGTERM/SIGINT handlers installed through runtime disposal (PSA-239) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/544

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.88...v0.52.91

## 0.52.90 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.89 from 739cde24f1d4b1ade9139a02fd52369281af8689. Includes all changes since v0.52.88; the original release records remain unchanged.

- fix(agent,intercom): resolve source runtime entry paths via fileURLToPath (PSA-238) (#543) ([a528699](https://github.com/fitchmultz/pi-subagents/commit/a528699c9ee6ee5074acb89f4b2ff33fb6b6b73d))

### What's Changed

- perf(agent,intercom): make extension factory synchronous and defer heavy execution submodules (PSA-236) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/540
- fix(agent,intercom): resolve source runtime entry paths via fileURLToPath (PSA-238) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/543

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.88...v0.52.90

## 0.52.89 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf(agent,intercom): make extension factory synchronous and defer heavy execution submodules (PSA-236) (#540) ([5786e9a](https://github.com/fitchmultz/pi-subagents/commit/5786e9a3dd3634c9277a662a2d19ab6eb1573e85))

### What's Changed

- perf(agent,intercom): make extension factory synchronous and defer heavy execution submodules (PSA-236) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/540

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.88...v0.52.89

## 0.52.88 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: standardize fleet automation refs and Node tooling (#538) ([5ee88ab](https://github.com/fitchmultz/pi-subagents/commit/5ee88abf8a7cd9c26acdd0ba2f77bc2b867a278c))

### What's Changed

- ci: standardize fleet automation refs and workflow naming by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/538
- feat(intercom): upgrade running broker in place with instant client cutover by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/539

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.87...v0.52.88

## 0.52.87 - 2026-12-04

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(smoke): pass --allow-net under --permission when Node supports it (#537) ([e6b4ffe](https://github.com/fitchmultz/pi-subagents/commit/e6b4ffe40b274d889dc7726f5f0706bba62d1e6f))

### What's Changed

- Pass --allow-net under --permission on Node 26 in native package smoke by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/537

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.86...v0.52.87

## 0.52.86 - 2026-12-04

<!-- npm-release:unreleased:start -->

- Reopen saved child sessions in their original run directory.
- Include final-turn Overseer and cache warming usage in child results. Attribute background usage that has no model or provider to the child's launch model and provider.

- Require Pi 1.8.0 or later, and record in-process Overseer skeptic and parent-skeptic model usage on the active session through `pi.appendUsage()` while keeping delegated child runs on their own session journals (PEA-241).
- Forwarded Intercom messages can advertise a verified durable bridge mailbox for replies.
  One-way notices say when they have no reply address. Device lists show bridge mailboxes,
  and `send` and `ask` resolve a target qualified with this device locally (PSA-220).
- The Intercom bridge stops retrying permanently rejected wakes and parks unknown rejections after five attempts without consuming unread mail. A policy reload re-arms held receivers and parked mail. Temporary failures honor the receiver’s retry deadline (PSA-216).

- Child Overseer follows the selected Git worktree. Its skeptic sees the full intended change
  alongside the incremental checkpoint, so a final docs edit does not hide earlier implementation
  or tests. Restacked branches use their configured comparison base (PSA-219).
- Overseer requests strict tool arguments for child and parent verdicts on supported routes.
  Malformed verdicts still fall back to the next judge (PSA-217).

<!-- npm-release:unreleased:end -->

- Supersedes unpublished 0.52.84 from a658cbd46ef865826665d1abe37dd494136c5f55. Includes all changes since v0.52.83; the original release records remain unchanged.

- fix(agent): validate and allow cwd override on agent_runs continue (PSA-234) (#536) ([29332b2](https://github.com/fitchmultz/pi-subagents/commit/29332b24b64c27b5c32a1c5d8d05e9ae26654933))

### What's Changed

- feat(host): load bundled ./sdk export and skip TUI cards in child runs (PIF-304) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/512
- fix(host): preserve pi-virtual: ./sdk URLs and keep resolved paths within root by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/513
- chore(smoke): use direct host package.json oracle in package-smoke by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/514
- Review the child’s active worktree and full intended change (PSA-219) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/516
- fix(overseer): give parent skeptic current check evidence (PSA-218) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/515
- Request strict tool inputs for Overseer verdicts (PSA-217) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/517
- Stop repeating rejected Intercom wakes without consuming mail (PSA-216) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/519
- fix(intercom): give forwarded PR feedback a return address (PSA-220) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/518
- Adopt Strict Oxlint and Oxfmt Standard v5.8 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/520
- fix(overseer): stop mid-turn pause loops during merge/rebase resolution and skip no-op commit amends (PSA-226) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/521
- fix: honor PI_PACKAGE_DIR SDK overrides, track overseer across change_dir, and preserve agy reply target by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/522
- fix(intercom): sync cwd, projectId, and git context across change_dir (PSA-229) (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/524
- refactor(intercom): remove blocking ask/reply/pending actions (PSA-227) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/525
- refactor(overseer): parse bash commands with sh-syntax AST and accurate wrapper unwrapping (PSA-228) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/523
- chore: bump Pi floor to 1.8.0 (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/526
- chore: call 1.8.0 appendUsage and getSessionFile directly (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/528
- chore: call modelRegistry.getAvailable() directly in launch.ts (PEA-241) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/529
- feat(intercom): enforce steering-only delivery and retire legacy temp scanner (PSA-231) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/527
- feat(agy): expose delegate and agent_runs over MCP for Antigravity sessions (PSA-232) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/530
- feat(agent): remove guarded parent tools on supported google-interactions forks (PSA-233) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/532
- refactor(agy,agent): share owner controls, isolate receipt pruning, and derive stop escalation budget (PSA-232) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/534
- fix(agent): surface headless provider refresh diagnostics without empty catch (PSA-233) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/535
- fix(agent): validate and allow cwd override on agent_runs continue (PSA-234) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/536

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.83...v0.52.86

## 0.52.84 - 2026-12-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(host): load bundled ./sdk export and skip TUI cards in child runs (PIF-304) (#512) ([f138649](https://github.com/fitchmultz/pi-subagents/commit/f1386495f2d574a9971f435ff51a47fd838622f1))

### What's Changed

- feat(host): load bundled ./sdk export and skip TUI cards in child runs (PIF-304) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/512

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.83...v0.52.84

## 0.52.83 - 2026-12-02

<!-- npm-release:unreleased:start -->

- Native bash registration uses one fewer `ps` call on macOS and Android, and none on Linux. Closed actor generations release confirmed dead shell witnesses. The [maintenance command](docs/reference.md#prune-shell-witnesses) can also reclaim older witnesses (PSA-225).

<!-- npm-release:unreleased:end -->

- Prune dead shell witnesses and reuse the shell group observation (PSA-225) (#511) ([163b808](https://github.com/fitchmultz/pi-subagents/commit/163b8088cbc8f062044c648e994c8238bc669400))

### What's Changed

- Prune dead shell witnesses and reduce native bash registration cost (PSA-225) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/511

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.82...v0.52.83

## 0.52.82 - 2026-12-01

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Quiet idle Intercom bridge connections and inbox audits (PSA-224) (#510) ([beaa485](https://github.com/fitchmultz/pi-subagents/commit/beaa4851df5ff1252009d2483280ac6beff9c371))

### What's Changed

- Quiet idle Intercom bridge connections and inbox audits (PSA-224) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/510

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.81...v0.52.82

## 0.52.81 - 2026-12-01

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Reduce subagent polling and share owner watches (PSA-223) (#509) ([16ec24a](https://github.com/fitchmultz/pi-subagents/commit/16ec24a59fd9d5f20fcf1bd08549951d6cbb6bb6))

### What's Changed

- Reduce subagent polling and share owner watches (PSA-223) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/509

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.80...v0.52.81

## 0.52.80 - 2026-11-27

<!-- npm-release:unreleased:start -->

- Raise the tested Pi floor and the locked development Pi packages and `pi-schema` dependency to 1.7.0.

<!-- npm-release:unreleased:end -->

- chore: raise Pi floor to 1.7.0 (PEA-240) (#508) ([4fde8e1](https://github.com/fitchmultz/pi-subagents/commit/4fde8e13aefd44c50df29d0403bcc695c864b290))

### What's Changed

- chore: raise Pi floor to 1.7.0 (PEA-240) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/508

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.79...v0.52.80

## 0.52.79 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: improve delegate, agent_runs, and intercom error recovery (#507) ([457f986](https://github.com/fitchmultz/pi-subagents/commit/457f986d193b855702e37882aecc01e15fac0271))

### What's Changed

- fix: improve delegate, agent_runs, and intercom error recovery by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/507

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.78...v0.52.79

## 0.52.78 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(subagents): preserve parent tools for forked google-interactions children (#506) ([6513468](https://github.com/fitchmultz/pi-subagents/commit/65134684d1014af40e9db3c6157c6bd7afa38cc3))

### What's Changed

- feat(subagents): preserve parent tools for forked google-interactions children by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/506

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.77...v0.52.78

## 0.52.77 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(intercom): restore 5s Agy reclaim fallback interval (PSA-215) (#505) ([08ff11e](https://github.com/fitchmultz/pi-subagents/commit/08ff11e51853183ccf25615f61a0e74d06536528))

### What's Changed

- fix(intercom): restore 5s Agy reclaim fallback interval (PSA-215) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/505

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.76...v0.52.77

## 0.52.76 - 2026-11-25

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(intercom): retain Agy socket reclaim notifications (#504) ([d0a98df](https://github.com/fitchmultz/pi-subagents/commit/d0a98df1f152de7c0ce5e0b86b631611c24c0f09))

### What's Changed

- Fix Agy control socket reclaim race by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/504

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.75...v0.52.76

## 0.52.75 - 2026-11-25

<!-- npm-release:unreleased:start -->

- Raise the tested Pi floor to 1.6.1.

<!-- npm-release:unreleased:end -->

- chore: enforce 2-day npm min-release-age cooldown (#502) ([cc68e72](https://github.com/fitchmultz/pi-subagents/commit/cc68e72719cd456e01e4520105270332fe8af9f5))

### What's Changed

- chore: enforce 2-day npm min-release-age cooldown by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/502
- chore: raise Pi floor to 1.6.1 (PEA-238) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/503

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.74...v0.52.75

## 0.52.74 - 2026-11-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(overseer): preserve chronological owner timeline, ask_question answers, and calibrated skeptic grounding (#501) ([cca5203](https://github.com/fitchmultz/pi-subagents/commit/cca52031963a77b3ca09c72982507ee01b68f3e9))

### What's Changed

- fix(overseer): preserve chronological owner timeline, ask_question answers, and calibrated skeptic grounding by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/501

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.73...v0.52.74

## 0.52.73 - 2026-11-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: migrate internal schemas and validation from TypeBox to pi-schema (#500) ([616a717](https://github.com/fitchmultz/pi-subagents/commit/616a7175cdeaae0307e20595332cb63f8c572ebe))

### What's Changed

- refactor: migrate internal schemas and validation from TypeBox to pi-schema by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/500

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.72...v0.52.73

## 0.52.72 - 2026-11-24

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(agent): preserve parent tool prefix on non-mid-convo-tool forks and add Gemini 4 Hydrogen skeptic fallback (PSA-214) (#499) ([d225855](https://github.com/fitchmultz/pi-subagents/commit/d22585538a3083598970fc5d9026a971a5319773))

### What's Changed

- fix(agent): preserve parent tool prefix on non-mid-convo-tool forks and add Gemini 4 Hydrogen skeptic fallback (PSA-214) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/499

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.71...v0.52.72

## 0.52.71 - 2026-11-23

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): add parent-side grounded skeptic for delegations and high-impact shell commands (PSA-207) (#498) ([f79cde9](https://github.com/fitchmultz/pi-subagents/commit/f79cde9680375f23b0b68e2877350070fbb3becc))

### What's Changed

- feat(overseer): add parent-side grounded skeptic for delegations and high-impact shell commands (PSA-207) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/498

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.70...v0.52.71

## 0.52.70 - 2026-11-23

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): replace contracts with checkpoints and grounded skeptic (PSA-209) (#497) ([5c05204](https://github.com/fitchmultz/pi-subagents/commit/5c05204ac0c0235406395573455eb92035265e85))

### What's Changed

- feat(overseer): replace contracts with checkpoints and grounded skeptic (PSA-209) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/497

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.69...v0.52.70

## 0.52.69 - 2026-11-23

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(intercom): add Antigravity (agy) peer adapter (PSA-213) (#496) ([e85e792](https://github.com/fitchmultz/pi-subagents/commit/e85e792740751b7ba8354ad394c18edc96abd486))

### What's Changed

- feat(intercom): add Antigravity (agy) peer adapter (PSA-213) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/496

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.68...v0.52.69

## 0.52.68 - 2026-11-22

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: rename /overseer-worker to /overseer-model (PSA-212) (#495) ([321e5c8](https://github.com/fitchmultz/pi-subagents/commit/321e5c80a6ef0a51bef671897c8b4391f5df1fa8))

### What's Changed

- refactor: rename /overseer-worker to /overseer-model (PSA-212) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/495

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.67...v0.52.68

## 0.52.67 - 2026-11-22

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat: add child role framing, scratch-dir /tmp rule, and strict delegate schema (PSA-211) (#494) ([0e0b388](https://github.com/fitchmultz/pi-subagents/commit/0e0b3882caa64b61480080e7b97b83b7bb822b65))

### What's Changed

- feat: add child role framing, scratch-dir /tmp rule, and strict delegate schema (PSA-211) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/494

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.66...v0.52.67

## 0.52.66 - 2026-11-21

<!-- npm-release:unreleased:start -->

- Overseer judge: record each evaluated judge checkpoint (`compliant`, `scope_violation`, `primitive_violation`, or `unavailable`) in `<run-dir>/judge-checkpoints.json` with the answering classifier and any failed candidate classifiers and reasons, and surface the latest 20 checkpoints in `agent_runs inspect`.

<!-- npm-release:unreleased:end -->

- Record overseer judge checkpoint evaluations in run directory (#493) ([c793ba8](https://github.com/fitchmultz/pi-subagents/commit/c793ba861e3fa266caba558ce12a62b18e93469b))

### What's Changed

- Record overseer judge checkpoint evaluations in run directory by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/493

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.65...v0.52.66

## 0.52.65 - 2026-11-21

<!-- npm-release:unreleased:start -->

- Overseer judge: when Google's decisions model fails, for example over a spending cap, the `auto` judge now asks GPT-6 Luna next, before Cloudflare Workers AI's `clef` models. It tries Luna through Cloudflare AI Gateway (`cloudflare-ai-gateway/gpt-6-luna`) first and then directly from OpenAI (`openai/gpt-6-luna`), and skips either one that Pi does not list as an available classifier (PSA-210).

<!-- npm-release:unreleased:end -->

- Ask GPT-6 Luna next when the overseer judge's Google model fails (#492) ([197b8d9](https://github.com/fitchmultz/pi-subagents/commit/197b8d9fcf8f692bb545cc885608fc9063001507))

### What's Changed

- Ask GPT-6 Luna next when the overseer judge's Google model fails by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/492

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.64...v0.52.65

## 0.52.64 - 2026-11-21

<!-- npm-release:unreleased:start -->

- Intercom bridge: a rejected connection records its remote address, a reason, and the presented certificate's fingerprint and pinned name when there are any. A client without a valid pinned certificate now completes the TLS handshake and is disconnected before any request. A TCP connection that closes without sending a byte, such as a port health probe, is no longer recorded as a TLS authentication failure (PSA-204).
- Intercom bridge: `--audit PATH` writes the JSONL audit to an owned 0600 file that moves to `PATH.1` before it would pass 32 MiB. The per-connection `connected` line is gone; each `request` line already names the authenticated identity (PSA-204).

<!-- npm-release:unreleased:end -->

- Attribute rejected bridge connections and bound the bridge audit log (#491) ([ca7ebdd](https://github.com/fitchmultz/pi-subagents/commit/ca7ebdddd261caac9ca8f1a33fc5e18eca5e2505))

### What's Changed

- Attribute rejected bridge connections and bound the bridge audit log by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/491

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.63...v0.52.64

## 0.52.63 - 2026-11-20

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

<!-- npm-release:carried:start -->

- `intercom` `action="reply"` accepts an optional `contract` amendment when a main session answers an owned child run's ask, validating ownership and persisting the contract update atomically before delivering the reply (PSA-203).
- `agent_runs` `action="review"` (`verdict="approved"`) accepts an optional `note` on running or paused children to record approval and queue a follow-up steering note atomically in one call while keeping `summary` review-only (PSA-203).

<!-- npm-release:carried:end -->

- Supersedes unpublished 0.52.62 from c72faff4cab91238d31fddf31efa9b6cd411dfc5. Includes all changes since v0.52.61; the original release records remain unchanged.

- ci: use release App for npm release tags (#490) ([f082cb4](https://github.com/fitchmultz/pi-subagents/commit/f082cb4c3a88bf5bf049a9bbdd71a481ba0040e0))

### What's Changed

- feat: atomic contract amendment on intercom reply and approval steering note (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/484
- chore: bump Pi floor to 1.6.0 and remove pre-1.6.0 render shims (PEA-222) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/486
- ci: refresh the shared automation pin to 1f78bd6 (PEA-225) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/487
- Reject oversized Intercom claims without replacing the previous note by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/488
- Validate child contract amendments before replying by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/489
- Use the release App for npm release tags by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/490

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.61...v0.52.63

## 0.52.62 - 2026-11-20

<!-- npm-release:unreleased:start -->

- `intercom` `action="reply"` accepts an optional `contract` amendment when a main session answers an owned child run's ask, validating ownership and persisting the contract update atomically before delivering the reply (PSA-203).
- `agent_runs` `action="review"` (`verdict="approved"`) accepts an optional `note` on running or paused children to record approval and queue a follow-up steering note atomically in one call while keeping `summary` review-only (PSA-203).

<!-- npm-release:unreleased:end -->

- feat: atomic contract amendment on intercom reply and approval steering note (1/2) (#484) ([6c1bf45](https://github.com/fitchmultz/pi-subagents/commit/6c1bf456a0acf01c94335e70f2290cca24c52f92))

### What's Changed

- feat: atomic contract amendment on intercom reply and approval steering note (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/484

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.61...v0.52.62

## 0.52.61 - 2026-11-20

<!-- npm-release:unreleased:start -->

- Enrich `intercom` `list` rows with each peer's Git repository and branch (or detached short SHA) when inside a Git repository or worktree, and add a non-waking `intercom` `claim` action to set or clear a 1-line `workingOn` presence note (PSA-203).

<!-- npm-release:unreleased:end -->

- feat(intercom): expose peer git repo/branch and non-waking workingOn claims (2/2) (#485) ([dfbacbb](https://github.com/fitchmultz/pi-subagents/commit/dfbacbb89efc8ead1cf4ec160f796d9d7b05f861))

### What's Changed

- feat(intercom): expose peer git repo/branch and non-waking workingOn claims (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/485

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.60...v0.52.61

## 0.52.60 - 2026-11-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(intercom): remove queue and passive delivery options from intercom tool (#483) ([66e5b7d](https://github.com/fitchmultz/pi-subagents/commit/66e5b7d796a594bac61aa370ee38a1f92383b939))

### What's Changed

- feat(intercom): remove queue and passive delivery options from intercom tool by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/483

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.59...v0.52.60

## 0.52.59 - 2026-11-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(overseer): sync live overseer and judge toggles to running children (#482) ([4c81589](https://github.com/fitchmultz/pi-subagents/commit/4c815897fae6c8f6d00524a63476d71ee8fae2fe))

### What's Changed

- fix(overseer): sync live overseer and judge toggles to running children by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/482

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.58...v0.52.59

## 0.52.58 - 2026-11-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(agent): report active subagent runs via background_work (#481) ([9e08778](https://github.com/fitchmultz/pi-subagents/commit/9e08778bbd5764ce0c73ac1ccb9968db419a76a4))

### What's Changed

- feat(agent): report active subagent runs via background_work by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/481

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.57...v0.52.58

## 0.52.57 - 2026-11-19

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(observe): wake TUI observer immediately on in-process run lifecycle updates (#480) ([9b4488d](https://github.com/fitchmultz/pi-subagents/commit/9b4488ddd5f6bd6538551eb268d0d4c89ec0bbaf))

### What's Changed

- fix(observe): wake TUI observer immediately on in-process run lifecycle updates by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/480

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.56...v0.52.57

## 0.52.56 - 2026-11-19

<!-- npm-release:unreleased:start -->

- `agent_runs` `continue` and `review` (`verdict: "changes_requested"`) accept an optional partial or full `contract` amendment to update `scope`, `verification`, `baseBranch`, `requiredPrimitives`, or `nonGoals` in place across live, paused, and successor runs, with durable amendment history in `agent_runs inspect` (OVR-207).
- Contracted child runs receive a private per-run scratch directory outside the repo (`PI_SUBAGENT_SCRATCH_DIR`) where edit tools are allowed for temporary files and scripts even under `scope: []`, shared across continuations and surfaced in `agent_runs inspect` (OVR-209).
- `delegate` `contract.scope` supports native POSIX glob patterns (`src/**`, `test/**/*.test.ts`, `{src,test}/**`, `*.ts`) alongside literal relative path prefixes, validating static leading directory prefixes at launch (OVR-206).

<!-- npm-release:unreleased:end -->

- feat: support native POSIX globs in contract.scope (OVR-206) (1/3) (#476) ([a44b186](https://github.com/fitchmultz/pi-subagents/commit/a44b18657e37d3157ff2c08a5e7ecbde9ccccfbf))

### What's Changed

- feat: support native POSIX globs in contract.scope (OVR-206) (1/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/476
- feat: add per-run scratch directory outside repo for contracted children (OVR-209) (2/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/477
- feat: allow amending delegation contracts on agent_runs continue (OVR-207) (3/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/478

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.55...v0.52.56

## 0.52.55 - 2026-11-19

<!-- npm-release:unreleased:start -->

- `delegate` rejects mismatched contract paths before starting a child and names the working directory and path to fix (PSA-202).

<!-- npm-release:unreleased:end -->

- fix: reject mismatched delegation scopes before launch (PSA-202) (#475) ([ca1dd1a](https://github.com/fitchmultz/pi-subagents/commit/ca1dd1aedab012f9d96b9efa83f21a52b15514f7))

### What's Changed

- fix: reject mismatched delegation scopes before launch (PSA-202) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/475

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.54...v0.52.55

## 0.52.54 - 2026-11-18

<!-- npm-release:unreleased:start -->

- A paused child sees the overseer's correction in its next model request (OVR-219).
- Completion notices point to the current review status instead of asking for an approval that may already be recorded (OVR-218).
- Approval receipts say when the summary was saved for review only and how to send instructions (OVR-208).
- Overseer classifier reviews use current task-owner guidance and show the new changes without treating a choice or confidence as evidence of a violation.

<!-- npm-release:unreleased:end -->

- fix: review classifier choices against current task guidance (OVR-217) (1/2) (#470) ([4d982e4](https://github.com/fitchmultz/pi-subagents/commit/4d982e4c8b7a120eb77c130fe183dafb1054c406))

### What's Changed

- fix: review classifier choices against current task guidance (OVR-217) (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/470
- fix: deliver overseer corrections before resuming (OVR-219, OVR-218, OVR-208) (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/472

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.53...v0.52.54

## 0.52.53 - 2026-11-18

<!-- npm-release:unreleased:start -->

- The agent observer transcript and compact message cards type-check against Pi hosts whose `Component.render()` and `truncateToVisualLines()` lines are `readonly string[]`, as well as Pi 1.5.2 (PIF-212).
- Overseer checks no longer credit a child for upstream fast-forwards on a tracking branch without `baseBranch`, or flag upstream files restored after a soft reset (OVR-211).

<!-- npm-release:unreleased:end -->

- fix(overseer): distinguish upstream movement from child work (OVR-211) (1/1) (#471) ([d4e07fe](https://github.com/fitchmultz/pi-subagents/commit/d4e07fee7f7b6429842c34b77edb46f7b8ca032f))

### What's Changed

- fix(overseer): distinguish upstream movement from child work (OVR-211) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/471
- fix(tui): accept readonly component render results (PIF-212) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/474

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.52...v0.52.53

## 0.52.52 - 2026-11-18

<!-- npm-release:unreleased:start -->

- Overseer tool-error reviews show which calls failed and which succeeded, even in the same turn. The notice names known repeated calls without showing arguments or logs. Prior steers no longer prompt advice to stop a worker. (OVR-215, OVR-216)

<!-- npm-release:unreleased:end -->

- fix(overseer): show tool outcomes without recommending stop (OVR-215, OVR-216) (1/1) (#469) ([0f601f2](https://github.com/fitchmultz/pi-subagents/commit/0f601f2a07b15935504fe0a6a071cd070b556f1d))

### What's Changed

- fix(overseer): show tool outcomes without recommending stop (OVR-215, OVR-216) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/469

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.51...v0.52.52

## 0.52.51 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(lint): adopt tsrs 7.1.0-beta.tsrs2 with oxlint 1.94.0 and oxfmt 0.79.0 (#468) ([b058734](https://github.com/fitchmultz/pi-subagents/commit/b058734355059e1385d51032399ce382cf0a803a))

### What's Changed

- chore(lint): adopt tsrs 7.1.0-beta.tsrs2 with oxlint 1.94.0 and oxfmt 0.79.0 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/468

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.50...v0.52.51

## 0.52.50 - 2026-11-18

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(cards,schemas,ci): per-card click toggle, strict intercom schema, and cached fork CI (#467) ([6a88504](https://github.com/fitchmultz/pi-subagents/commit/6a8850478107b78c89397c50d168e6bff8f58a10))

### What's Changed

- fix(cards,schemas,ci): per-card click toggle, strict intercom schema, and cached fork CI by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/467

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.49...v0.52.50

## 0.52.49 - 2026-11-17

<!-- npm-release:unreleased:start -->

- A failed overseer judge request no longer pauses the child. Before, a request that failed for a reason outside the child's work, such as a provider account without credit, paused the child with a `loop_violation` at every judge checkpoint, and the parent had to approve each pause. Now, with the judge on `auto`, the checkpoint asks the next classifier: the preferred ones first, then every other available classifier. For the rest of the run a classifier that gave no verdict is asked after the others. A configured judge (`provider/model`) is not replaced by another classifier. A response without a verdict counts as a failed request, not as a clean verdict. When no classifier gives a verdict, also because none is available, the child continues, the scope, branch and error-loop checks still pause it, and the next judge checkpoint asks again about all the unjudged work. A run that ends with such work says so once in its completion notice (`[Overseer judge unavailable: ...]`). Before, `auto` without an available classifier accepted the work without saying so. Cancelling the child's run now cancels its judge request. See [Which classifier judges, and when none answers](docs/reference.md#which-classifier-judges-and-when-none-answers).

<!-- npm-release:unreleased:end -->

- fix(overseer): try the next judge when a judge gives no verdict (OVR-214) (1/1) (#466) ([fa6f227](https://github.com/fitchmultz/pi-subagents/commit/fa6f227f1c0c6be8731c59f659ce7c476f1775b9))

### What's Changed

- fix(overseer): try the next judge when a judge gives no verdict, and do not pause for it (OVR-214) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/466

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.48...v0.52.49

## 0.52.48 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Name GPT-6.2 Astra in the real Pi smoke help example (DOT-214) (1/1) (#465) ([48e50bc](https://github.com/fitchmultz/pi-subagents/commit/48e50bc6533e1c2aa0fd97ff5e83d2df9da95146))

### What's Changed

- Name GPT-6.2 Astra in the real Pi smoke help example (DOT-214) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/465

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.47...v0.52.48

## 0.52.47 - 2026-11-17

<!-- npm-release:unreleased:start -->

- Overseer mode lists only the child's own changes. A checkpoint now saves the working tree as a Git tree object and compares trees, so three false alarms are gone: a commit or an edit in another worktree of the same repository is never listed; files that only upstream changed are not listed after a fast-forward or a merge of `origin/<baseBranch>`; and a clean checkout of an existing commit, such as the lower branch of a stack, lists nothing. A base branch that moves while another worktree has it checked out is no longer a `branch_violation` of the run. A commit the child made and then moved away from is still listed. The `changedFiles` of a completed run follow the same rules.
- An overseer approval now accepts the paused state for the rest of the run, not only that exact diff. Later pauses are raised for later changes only: an approved out-of-scope file is flagged again only when it changes again, an approved base-branch issue is not raised again, and committing approved work raises nothing. The judge sees the work since the last state that passed (approved, unchanged or found clean) instead of the whole diff since launch, and it is no longer asked on every turn about a flagged state that did not change. A pause lists the work since the overseer's last approval instead of the work since launch. See [Overseer mode](docs/reference.md#overseer-mode).
- An overseer pause notice now says what it covers. It states whether the listed work is measured from launch or from the overseer's last approval, gives the added and removed line counts of every changed file, names the files changed after the last clean check, names the files the overseer approved earlier in the run, and, when the 3000-character diff excerpt is cut, gives the `git diff` command that prints the whole diff. Before, the notice listed file names and an excerpt that could end before the files that mattered. The judge also receives the names of the files changed earlier in the run and is told to judge only the new diff. See [What a pause notice shows](docs/reference.md#what-a-pause-notice-shows).
- An approved overseer pause no longer counts against the run. A pause notice always offers steer, approve and stop. Only pauses the overseer answered with a correction (`continue`, or `review` with `changes_requested`) are counted toward the advice to stop, which appears from three corrections on. Before, the third pause of a run said "3rd strike: prefer stop" and dropped the steer option, even when both earlier pauses were approved. `agent_runs list`, `inspect` and the `/agents` observer show the pause number and the corrections, for example `paused: scope_violation #4, 2 corrections`. In `escalation.json`, `strikes` is the pause number and the new optional `corrections` is the count of corrections.
- The reply to `agent_runs` `action="review"` with `verdict="approved"` is two lines: the run, the verdict and the time, and what happens next. Before, it repeated the whole run record, including the child's final report that the completion notice had just delivered. See [What an approval replies](docs/reference.md#what-an-approval-replies).

<!-- npm-release:unreleased:end -->

- fix(overseer): attribute changes to the child's own work (OVR-211) (1/3) (#457) ([534de53](https://github.com/fitchmultz/pi-subagents/commit/534de53e935982ff82991ca5aa4bf6db7be3b3b8))

### What's Changed

- fix(overseer): attribute changes to the child's own work (OVR-211) (1/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/457
- fix(overseer): say what a pause notice covers (OVR-210) (2/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/459
- fix(overseer): count corrections, not approvals, and shorten the review receipt (OVR-204) (3/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/460

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.46...v0.52.47

## 0.52.46 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- chore(size): remove the 1 MiB size ceiling (OVR-213) (#458) ([94803a6](https://github.com/fitchmultz/pi-subagents/commit/94803a6090741c5f9ed5bd7a74d400295ed300bf))

### What's Changed

- chore(size): remove the 1 MiB size ceiling (OVR-213) (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/458
- ci: release through direct signed version commits (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/463

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.45...v0.52.46

## 0.52.45 - 2026-11-17

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(intercom): expose worker start age in session list (PIF-201) (1/2) (#452) ([9720eb1](https://github.com/fitchmultz/pi-subagents/commit/9720eb1d1f4bedb254da776581357945ff4aeb70))

### What's Changed

- feat(intercom): expose worker start age in session list (PIF-201) (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/452
- feat(intercom): surface failed peer turns in list and last (PSA-201) (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/453
- Use import.meta.dirname for broker paths by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/456

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.44...v0.52.45

## 0.52.44 - 2026-11-16

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix(overseer,observe): polish /agents UX and pre-settle steering (#450) ([a1a813a](https://github.com/fitchmultz/pi-subagents/commit/a1a813a8548e0072c2150ad2a13dddbe4cb0084a))

### What's Changed

- fix(overseer,observe): polish /agents UX and pre-settle steering by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/450

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.43...v0.52.44

## 0.52.43 - 2026-11-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): default worker to inherit and simplify footer status (#448) ([ac34970](https://github.com/fitchmultz/pi-subagents/commit/ac34970d6bcf9c339df64654340d99ae3ee6c546))

### What's Changed

- feat(overseer): default worker to inherit and simplify footer status by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/448

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.42...v0.52.43

## 0.52.42 - 2026-11-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat(overseer): default worker to google/gemini-4-hydrogen:xhigh (#446) ([a8579f3](https://github.com/fitchmultz/pi-subagents/commit/a8579f34f2de6740bd9d7f1ab099ded093f4220b))

### What's Changed

- feat(overseer): default worker to google/gemini-4-hydrogen:xhigh by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/446

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.41...v0.52.42

## 0.52.41 - 2026-11-15

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- feat/overseer contract (#441) ([ba7fc4b](https://github.com/fitchmultz/pi-subagents/commit/ba7fc4b82a3fa35857f0c804922aad842ea86711))

### What's Changed

- feat/overseer contract by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/441
- feat(agent): add mid-run overseer sentinel, pause gate, and escalation wake (2/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/442
- feat(agent): add overseer review gate, review action, and docs (3/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/444

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.40...v0.52.41

## 0.52.40 - 2026-11-14

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.2 and use StringEnum and crypto.hash (#439) ([dd0fb09](https://github.com/fitchmultz/pi-subagents/commit/dd0fb0932fd49590ad3bfc979d8f45b3aa6a093f))

### What's Changed

- Raise the Pi floor to 1.5.2 and use StringEnum and crypto.hash by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/439

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.39...v0.52.40

## 0.52.39 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: require patched Node security releases (#437) ([239b972](https://github.com/fitchmultz/pi-subagents/commit/239b9723886bfc8644f14bc9eb62f72dc4ce64ff))

### What's Changed

- fix: require patched Node security releases by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/437

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.38...v0.52.39

## 0.52.38 - 2026-11-12

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: stop admitted runs before their prompts (1/12) (#423) ([5e87a63](https://github.com/fitchmultz/pi-subagents/commit/5e87a638241b212a1a80bb074b892740791cfc62))

### What's Changed

- fix: stop admitted runs before their prompts (1/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/423
- fix: observe a failing run-task save (2/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/424
- fix: keep actor teardown whole when disposal rejects (3/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/426
- fix: bracket parking preparation with one rollback scope (4/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/427
- fix: pin the delegation cancellation handoff (5/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/428
- fix: refuse a second live main attachment (6/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/429
- fix: preserve remote sender identity on overlap (7/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/430
- docs: match observation and receipt ownership contracts (8/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/431
- fix: exit finished actors after native disposal (9/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/432
- fix: invalidate migrated native journal generations (10/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/433
- fix: identify broker process births on macOS (11/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/434
- fix: retain broker startup ownership through publication (12/12) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/435

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.37...v0.52.38

## 0.52.37 - 2026-11-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- ci: align shared automation pins and wire release supersession inputs (#409) ([5e8b6b7](https://github.com/fitchmultz/pi-subagents/commit/5e8b6b72e712927afa39689f9809a93a877253e8))

### What's Changed

- ci: align shared automation pins and wire release supersession inputs by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/409
- refactor: name run status and its waiting state (1/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/410
- refactor: name the child actor lifecycle (2/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/411
- refactor: name actor generation evidence on disk (3/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/413
- refactor: derive observer screen visibility (4/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/414
- refactor: name observation server and live-view phases (5/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/415
- refactor: name intercom transport and parking state (6/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/416
- refactor: hold broker capabilities in one registration (7/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/417
- refactor: name incoming ask attribution (8/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/418
- refactor: name completion scheduling and reader window (9/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/419
- refactor: decide cross-device outcomes once (10/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/420
- refactor: name remaining one-shot states (11/11) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/421

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.36...v0.52.37

## 0.52.36 - 2026-11-11

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Wake the version workflow only for release events (#407) ([846ec6c](https://github.com/fitchmultz/pi-subagents/commit/846ec6c5036be3ba7318712cb3dcd7edfd649660))

### What's Changed

- Wake the version workflow only for release events by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/407

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.35...v0.52.36

## 0.52.35 - 2026-11-11

<!-- npm-release:unreleased:start -->

- The session header of a `context: "fork"` child records `cacheSessionId`: the session id under which the copied conversation was sent to the provider. A fitchmultz/pi release that reads the field sends that id to providers, so the child's first request reads the copied conversation from the OpenAI prompt cache. Before, a fork child on an OpenAI route read almost none of it. A parent and its fork children now send their requests under one id.

<!-- npm-release:unreleased:end -->

- fix: record the cache session id in a fork child's session header (#405) ([1b842a9](https://github.com/fitchmultz/pi-subagents/commit/1b842a9850bac50ad65378da38f7d886ec9f5f49))

### What's Changed

- fix: record the cache session id in a fork child's session header by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/405

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.34...v0.52.35

## 0.52.34 - 2026-11-11

<!-- npm-release:unreleased:start -->

- A main session can send a message to, and ask a question of, a main session on another of the owner's devices: `intercom({ action: "send", to: "name@device", message })` and `intercom({ action: "ask", to: "name@device", message })`, with the names and IDs that a device list prints. The recipient reads the sender as `name@device` and answers an ask with `reply`; that name is also the target for a message back. One `ssh` command carries each message, and the command of an ask stays open for the reply up to `askTimeoutMs`. A failure says what happened: `Not sent to <device>: …` when the device was unreachable, has no session, or has a package without this command; `Delivery unknown: …` only when the connection was lost after the device had the request; and for an ask that arrived, that no reply came in time or that the connection was lost before the reply. When the asker times out, cancels or loses the connection, the question is retired on the recipient's device. A default ask of a busy main is refused; use `send` or `delivery: "steer"`. Only a main can use a `name@device` target, and `last` reads only the sessions of this device. See [Send to and ask a main on another device](docs/intercom.md#send-to-and-ask-a-main-on-another-device).
- A list row stops counting a pending ask as soon as its asker leaves. Before, `pending_asks` kept the old count until the recipient's next activity.

<!-- npm-release:unreleased:end -->

- feat: send to and ask the main sessions on the owner's other devices (3/3) (#403) ([1f3d8c9](https://github.com/fitchmultz/pi-subagents/commit/1f3d8c9c12f78188a18e04c4960d6072749a03ff))

### What's Changed

- feat: send to and ask the main sessions on the owner's other devices (3/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/403

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.33...v0.52.34

## 0.52.33 - 2026-11-11

<!-- npm-release:unreleased:start -->

- `intercom list` and `intercom status` print main sessions first, sorted by project and then by name, and then the child sessions of the caller's group as one line: how many, counted by state, and the call that prints their rows. `list` takes `children: true` to print one line per child, and `to` prints every child row it matches. Every child stays a valid target by name or ID. A real list of 87 sessions (11 mains, 76 children) went from 21.6 KB to 3.4 KB.
- A main session can list the main sessions on the owner's other devices: `intercom({ action: "list", device: "all" })`, or `device` with one device name. The answer has one block per device, with each session written `name@device` and the fields of a local main row. A device that does not answer is listed as unreachable with the reason; a device without a Pi session or without this command says so. The tool runs one `ssh` command per device, all at the same time, and the packaged `dist/pi-intercom/remote-cli.js` on the other device joins its running broker for the list and leaves. No broker, service or port is started. Device names come from two new keys in `intercom/config.json`: `device` (this device's SSH alias) and `otherDevices` (the SSH aliases of the others); without them, a `device` list names the file and the keys to set. Only a main can use `device`, and without it `list` contacts no other device. This is a list only: `send`, `ask` and `last` reach the sessions of this device. See [Main sessions on other devices](docs/intercom.md#main-sessions-on-other-devices).

<!-- npm-release:unreleased:end -->

- feat: list main sessions first and count child sessions in intercom list (#400) ([d28f3d8](https://github.com/fitchmultz/pi-subagents/commit/d28f3d8d3bea64654d06ebd8bcceb4cb1e1c4c0f))

### What's Changed

- feat: list main sessions first and count child sessions in intercom list (1/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/400
- feat: list the main sessions on the owner's other devices (2/3) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/401

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.32...v0.52.33

## 0.52.32 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Children can now get their own tool exposure. `subagents.toolExposure` in Pi's `settings.json` (user and trusted project file) is a `toolExposure` map for children only, on top of the child's own `toolExposure`. A tool set to `deferred` there is not declared in a child's requests and stays reachable: `tool_search` loads it and codemode scripts call it. This needs a fitchmultz/pi fork with the `toolExposure` setting and `tool_search` or `codemode` active in the child. Official Pi is unchanged: the key is not read there. Unset, nothing changes. See [Tools a child declares](docs/reference.md#tools-a-child-declares).

<!-- npm-release:unreleased:end -->

- feat: give children their own tool exposure from subagents.toolExposure (#398) ([5fe75a7](https://github.com/fitchmultz/pi-subagents/commit/5fe75a707ced61e3d83060843ad514f6dc3ac62c))

### What's Changed

- feat: give children their own tool exposure from subagents.toolExposure by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/398

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.31...v0.52.32

## 0.52.31 - 2026-11-10

<!-- npm-release:unreleased:start -->

- A child run now stays open while the child's own background work is pending, on a fitchmultz/pi fork whose sessions list that work (`AgentSession.getBackgroundWork()`). Children get the `background_command` tool there. A child can start a job or a codemode background script, end its turn and be woken by the result inside one run: the parent gets one completion, with the text the child wrote after the wake, instead of the interim text. `agent_runs list` marks a waiting run with `[waiting on "<description>"]`, `inspect` lists every item, `continue` on a waiting run guides it inside that run, and `stop` cancels the work before it aborts the child. A job that never ends keeps its run running until the job is cancelled or the run is stopped. Official Pi is unchanged: no `background_command` in children, and a run ends at the child's first idle.

<!-- npm-release:unreleased:end -->

- feat: keep a child run open while the child's background work is pending (#396) ([f98a41c](https://github.com/fitchmultz/pi-subagents/commit/f98a41c428e8c68ab1cadbbfd5b102a5a3f9d3cf))

### What's Changed

- feat: keep a child run open while the child's background work is pending by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/396

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.30...v0.52.31

## 0.52.30 - 2026-11-10

<!-- npm-release:unreleased:start -->

- Tell agents when not to send an Intercom message. The tool description, the `list` delivery hint, the `pi-intercom` skill and the Intercom guide now say: do not send acknowledgements, a send to an idle peer costs it a full model request, and `delivery:"passive"` is for receipts and FYI that need no action. Delivery modes and the steer default are unchanged.
- `agent_runs list` now gives the model one line per run (ID, status, end time, model, name) instead of every field as indented JSON, with running runs first and then the newest. A real page of 50 runs went from 66.8 KB to 6.7 KB. The tool details keep the complete summaries, and a codemode script still receives them as the same JSON string, in the new order. `inspect` now states every field of a run, including cwd, lineage, native session and output file.
- `intercom list` prints the delivery guidance once instead of under every peer, and `to` filters the list by name or ID. A real list of 46 sessions went from 18.4 KB to 11.7 KB.

<!-- npm-release:unreleased:end -->

- feat: say when not to send an intercom message; shorten the run and session listings (#394) ([88932aa](https://github.com/fitchmultz/pi-subagents/commit/88932aa023fad49222fcd82dfeb1415620b21747))

### What's Changed

- feat: say when not to send an intercom message; shorten the run and session listings by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/394

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.29...v0.52.30

## 0.52.29 - 2026-11-08

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- fix: reconcile observer visibility on resize (3/7) (#389) ([ffcdd47](https://github.com/fitchmultz/pi-subagents/commit/ffcdd47222106faac7e76f33107bb631dfa7ad6b))

### What's Changed

- fix: reconcile observer visibility on resize (3/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/389
- test: keep pinned parking intervals exact (1/1) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/391

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.28...v0.52.29

## 0.52.28 - 2026-11-08

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: name bridge wake and cancellation transitions (6/7) (#382) ([af59ed2](https://github.com/fitchmultz/pi-subagents/commit/af59ed29e421682bccad3eeb5985625d16f1e8c5))

### What's Changed

- refactor: name bridge wake and cancellation transitions (6/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/382
- fix: recover parent attachment after startup failure (2/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/387
- refactor: make owned child cleanup phases explicit (7/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/384
- fix: supersede replace deliveries across routing changes (1/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/386
- fix: restart parking eligibility after owned shell activity (4/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/385

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.27...v0.52.28

## 0.52.27 - 2026-11-08

<!-- npm-release:unreleased:start -->

- Group Intercom startup, backoff, in-flight acquisition, and shutdown into one private attempt state while preserving connection and retry policy.

<!-- npm-release:unreleased:end -->

- refactor: own Intercom connection acquisition phases (5/7) (#383) ([bd69ce3](https://github.com/fitchmultz/pi-subagents/commit/bd69ce3da7038a773399a31403b130a807fee34c))

### What's Changed

- refactor: own Intercom connection acquisition phases (5/7) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/383

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.26...v0.52.27

## 0.52.26 - 2026-11-08

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- test: preview with apply_patch now that the editor removed preview_patch (#380) ([b05c313](https://github.com/fitchmultz/pi-subagents/commit/b05c313dbf88416eb29621e283a474bbc31d1f1b))

### What's Changed

- test: preview with apply_patch now that the editor removed preview_patch by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/380

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.25...v0.52.26

## 0.52.25 - 2026-11-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: own observer hydration and card content phases (#377) ([169918e](https://github.com/fitchmultz/pi-subagents/commit/169918e78bfa54cc7d59525855f4e2104eb8287f))

### What's Changed

- refactor: own observer hydration and card content phases by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/377

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.24...v0.52.25

## 0.52.24 - 2026-11-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: name observation client and channel phases (#373) ([4d75ea6](https://github.com/fitchmultz/pi-subagents/commit/4d75ea6a2004b2ae30871346c2fee78aca7a3fe5))

### What's Changed

- refactor: make observer connection readiness explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/373
- refactor: preserve send uncertainty and ask ownership by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/371
- refactor: scope observer inventory to its attachment by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/375
- refactor: give observer reading one position owner by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/376

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.23...v0.52.24

## 0.52.23 - 2026-11-07

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- refactor: share saved run admission and continuation states (#363) ([3302b23](https://github.com/fitchmultz/pi-subagents/commit/3302b23cbfcda0892df7c7378540ba3ba472f5ee))

### What's Changed

- refactor: share saved run admission and continuation states by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/363
- refactor: centralize inbound message ownership states by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/367
- refactor: name mailbox payload and storage phases by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/365
- refactor: make bridge retirement outcomes explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/369
- refactor: bind wake attempts to parked broker peers by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/360
- refactor: name live observation publication states by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/372

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.22...v0.52.23

## 0.52.22 - 2026-11-07

<!-- npm-release:unreleased:start -->

- Bind each durable wake reservation to one POST and its required settlement, preserving retryable settlement failures and crash uncertainty.

<!-- npm-release:unreleased:end -->

- refactor: bind wake reservations to one settled attempt (#366) ([9bd60f9](https://github.com/fitchmultz/pi-subagents/commit/9bd60f92a4630ca9300ed9c4c06bc48758077a40))

### What's Changed

- refactor: bind wake reservations to one settled attempt by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/366

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.21...v0.52.22

## 0.52.21 - 2026-11-07

<!-- npm-release:unreleased:start -->

- Join broker socket acquisition during disconnect, share repeated close work, and make registration and parking acknowledgement ownership explicit.
- Make socket framing failures terminal and represent JSONL record parsing as blank, reading, or invalid without changing publication policies.
- Represent actor work as idle or running with its exact launch and task; validate command payloads by action.
- Name absent, launcher-only, live, exited, and uncertain actor claims while keeping shell evidence and signal-time birth checks separate.
- Give broker-staged replacement messages one timer owner and name recipient-side supersession before native handoff.
- Share explicit completion-delivery decisions between canonical and legacy results while keeping native file and memory receipts distinct.

<!-- npm-release:unreleased:end -->

- refactor: give staged replacement delivery one owner (#358) ([f292627](https://github.com/fitchmultz/pi-subagents/commit/f292627a357a5eb99cc9ad2e7a1e9b9622eaa082))

### What's Changed

- refactor: give staged replacement delivery one owner by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/358
- refactor: make actor work and command payload states explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/345
- refactor: share completion delivery decisions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/357
- refactor: make framing and JSONL record states explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/359
- refactor: share process claim inspection by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/364
- refactor: own socket acquisition through joined disconnect by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/362

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.20...v0.52.21

## 0.52.20 - 2026-11-07

<!-- npm-release:unreleased:start -->

- Give bridge wake and presence schedulers explicit timer, running, and stopped ownership while retaining durable wake policy.
- Centralize broker request settlement and close multipart snapshot readers after completion or failure.

<!-- npm-release:unreleased:end -->

- refactor: centralize request settlement and snapshot phases (#354) ([335c7e2](https://github.com/fitchmultz/pi-subagents/commit/335c7e269936467672f7e8d70cc67bf875a0a1c6))

### What's Changed

- refactor: centralize broker request settlement by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/354
- refactor: make bridge scheduler ownership explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/355

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.19...v0.52.20

## 0.52.19 - 2026-11-07

<!-- npm-release:unreleased:start -->

- Make post-exit pipe cleanup terminal across waiting, draining and closed phases so later pipe events cannot restart smoke child cleanup.
- Distinguish parked and failed actor exit outcomes; both have disposed the native runtime, exit the actor and permit no second ordinary disposal.
- Bind native intercom context identity to inactive, live or invalidated lifecycle state; invalidated transport cleanup retains the session ID until cleared, separate from transport connection and native tool activity.
- Bind parent attachment to explicit detached, waiting, attaching and attached phases; managed readiness attaches only its own still-current waiting binding and shutdown joins admitted publication before releasing the matching generation.
- Add optional `delegate.thinking` to select child effort independently of the parent on all supported hosts, including official Pi 1.5.0. Omission keeps inherited effort. Native model suffixes must agree with an explicit field. Pi still clamps effort to model capabilities; guidance and saved continuations retain the child's saved effort.
- Represent child accounting as unrecorded, verified, pending or unavailable while keeping execution status and saved result formats unchanged.
- Make directory-watch availability and the coalesced wake's single-owner contract explicit without changing polling fallback.
- Preserve stranded last-good builds until a complete replacement publishes, and report retained recovery paths when a later build fails.
- Give prepared topic transactions action-specific payloads while preserving validate-before-commit and stale-restore normalization.

<!-- npm-release:unreleased:end -->

- fix: preserve live and uncertain broker startup ownership (#342) ([f6147dd](https://github.com/fitchmultz/pi-subagents/commit/f6147dd7a31775e8499a6fd77b4185d6d918d646))

### What's Changed

- fix: preserve live and uncertain broker startup ownership by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/342
- refactor: make post-exit pipe cleanup terminal by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/346
- refactor: distinguish parked and failed actor exit outcomes by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/348
- refactor: bind intercom context identity to lifecycle state by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/351
- refactor: bind parent attachment to explicit lifecycle phases by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/349
- fix: preserve last-good builds across interrupted publication by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/343
- refactor: make child accounting outcomes explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/352
- refactor: make directory watch availability explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/350
- refactor: make prepared topic transactions explicit by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/353
- Add explicit child thinking to delegate by @tribble in https://github.com/fitchmultz/pi-subagents/pull/338

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.18...v0.52.19

## 0.52.18 - 2026-11-06

<!-- npm-release:unreleased:start -->

- Keep replied or retired asks out of reply attribution when their queued input reaches a later native turn.
- Preserve unanswered queued asks through abort recovery without sending a premature recipient-failure reply.
- Preserve live or uncertain broker startup ownership; reclaim only exited spawn owners and release only the acquired claim.

<!-- npm-release:unreleased:end -->

- Keep retired asks out of native reply attribution (#341) ([27a93f9](https://github.com/fitchmultz/pi-subagents/commit/27a93f9bc52aaa9e454ffc593017b66b01461bc4))

### What's Changed

- Keep retired asks out of native reply attribution by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/341

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.17...v0.52.18

## 0.52.17 - 2026-11-05

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Adopt strict Oxlint/Oxfmt v5.2 without finding baselines (#339) ([8de822c](https://github.com/fitchmultz/pi-subagents/commit/8de822c14a56fdad3e13961abb02a106dac71a4f))

### What's Changed

- Adopt strict Oxlint/Oxfmt v5.2 without finding baselines by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/339

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.16...v0.52.17

## 0.52.16 - 2026-11-03

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Skip no-op releases and restate malformed remediation dispositions (#336) ([579c60f](https://github.com/fitchmultz/pi-subagents/commit/579c60ff5beddd38a3090f91d6ad566e88a0e1c1))

### What's Changed

- Skip no-op releases and restate malformed remediation dispositions by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/336

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.15...v0.52.16

## 0.52.15 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Recheck unreported Cursor reviews in automatic releases (#333) ([1b388fc](https://github.com/fitchmultz/pi-subagents/commit/1b388fc6f86904b32af6c479374f1a2a529f941f))

### What's Changed

- Recheck unreported Cursor reviews in automatic releases by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/333

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.14...v0.52.15

## 0.52.14 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- perf: parallelize independent hot-path awaits in intercom and observer (#331) ([af45187](https://github.com/fitchmultz/pi-subagents/commit/af4518766064dc55969ca331d655611b2690f687))

### What's Changed

- perf: parallelize independent hot-path awaits in intercom and observer by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/331

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.13...v0.52.14

## 0.52.13 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Raise the Pi floor to 1.5.0 (#329) ([fdc15e0](https://github.com/fitchmultz/pi-subagents/commit/fdc15e09fff7bedb74901b09374779b1e8fe4449))

### What's Changed

- Raise the Pi floor to 1.5.0 by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/329

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.12...v0.52.13

## 0.52.12 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Merge pull request #326 from fitchmultz/chore/oxlint-v512-records ([e8ff5c5](https://github.com/fitchmultz/pi-subagents/commit/e8ff5c54a0efc481875949e98f96223c4d46ffc4))

### What's Changed

- Adopt the strict standard records and policy integrity keeper (5/5) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/326

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.11...v0.52.12

## 0.52.11 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Merge pull request #325 from fitchmultz/chore/oxlint-v512-checkjs ([f55599c](https://github.com/fitchmultz/pi-subagents/commit/f55599cbf8c23c6ee1f9b5e55e7b963bc7140d58))

### What's Changed

- Enable checkJs and clear every strict-lint error in scripts and fixtures (4/5) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/325

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.10...v0.52.11

## 0.52.10 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

Release metadata only: no source changes since v0.52.9. That release had already shipped
#319, #320 and #321, so 0.52.10 updates only the package version, lockfile and these
release notes.

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.9...v0.52.10

## 0.52.9 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

Release metadata only: no source changes since v0.52.8. That release had already shipped
#319, #320 and #321, so 0.52.9 updates only the package version, lockfile and these release
notes.

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.8...v0.52.9

## 0.52.8 - 2026-11-02

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Merge pull request #321 from fitchmultz/chore/oxlint-v512-strict-ts ([600fcaa](https://github.com/fitchmultz/pi-subagents/commit/600fcaa9b22d59d4111179a8563332ff0420f9d0))

### What's Changed

- Align Oxlint toolchain and baseline config with the strict standard (1/5) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/319
- Narrow the node:test registration allowance to package-origin distinct names (2/5) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/320
- Adopt the strict compiler options and clear every strict-mode error (3/5) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/321

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.7...v0.52.8

## 0.52.7 - 2026-11-01

<!-- npm-release:unreleased:start -->
<!-- npm-release:unreleased:end -->

- Use direct Flash for automatic release remediation (#317) ([c40ec40](https://github.com/fitchmultz/pi-subagents/commit/c40ec402782234618194585316431fa339fe9b8e))

### What's Changed

- Use direct Flash for necessary release remediation by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/317

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.6...v0.52.7

## 0.52.6 - 2026-11-01

<!-- npm-release:unreleased:start -->

- Qualify a retained npm candidate through the native child and package-install smoke on the selected Pi hosts.
- Reconcile main-branch changes into reviewed patch releases and publish the qualified archive to npm and GitHub.

<!-- npm-release:unreleased:end -->

- Automate qualified npm releases (#315) ([e769f2d](https://github.com/fitchmultz/pi-subagents/commit/e769f2d62f4b731f56e301160b57929a3a0cec6b))

### What's Changed

- Qualify retained Subagents candidates on native hosts (1/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/314
- Automate qualified Subagents releases (2/2) by @fitchmultz in https://github.com/fitchmultz/pi-subagents/pull/315

**Full Changelog**: https://github.com/fitchmultz/pi-subagents/compare/v0.52.5...v0.52.6

## [0.52.5] - 2026-10-31

### Fixed

- Stop repeating finished-run completion messages in `--no-session` parents. Pi keeps an unsaved session's transcript only in memory, and the completion check looked only for a session file, so each settled turn delivered the same completion again and started another turn. The check now reads Pi's in-memory transcript when there is no session file. Saved sessions still use the session file. This also covers a result from a pre-0.50 background run that finishes after `/reload`; its saved result file is kept, because only a receipt in a session file can remove it.
- Report parked-child wake failures to waiting asks and run inspection without printing them into the parent TUI. Accepted questions remain queued and may still arrive; a later active message requests another wake.
- A failed restore can retry when its exact exited actor proves it never entered native open for the same parked generation. Ambiguous or possibly live claims remain protected.
- Release launch claims when a child process did not start, so later attempts can recover without a false ambiguity. Preserve claims when a process may have started.
- Show background errors as native notifications instead of writing over an active terminal. Report repeated failures once until the affected operation recovers; UI shutdown diagnostics are recorded separately when possible.
- Keep the `@fitchmultz/pi-subagents/intercom-client` type declarations independent of Pi so standalone Node consumers can type-check without installing the Pi SDK.

## [0.52.4] - 2026-10-29

### Fixed

- Classify a certificate-selected bridge session deadline as `certificate_expired`, rather than idle-lease expiry, if the timer fires just before the wall-clock deadline. The timer rechecks without renewing the idle lease; depending on the connection-expiry race, a client can still see a connection reset.

## [0.52.3] - 2026-10-29

### Fixed

- Build Intercom's duplicate-name set once per session list instead of once per row. Session names, duplicate labels and target resolution are unchanged.
- Hash parked child state in bounded chunks when answering history requests or restoring a child. The digest and native state validation are unchanged.
- Skip the bash-owner inventory lookup for child tool calls that are not bash commands. Bash ownership checks and child delegation restrictions are unchanged.
- Avoid revalidating unrelated incoming messages when looking up an Intercom receipt. Receipt contents and branch-wide history remain unchanged.
- Reuse the child-status widget's display between inventory updates instead of rebuilding it on every parent frame. Theme changes, activity, errors and click targets remain visible.
- Batch optional bridge acknowledgements in one SQLite transaction and stop reading wake notifications once the next actionable message is known. A failed acknowledgement leaves the group pending. Later non-wake cleanup can wait behind a pending wake.
- Stop the live child viewer from rebuilding native renderers after each streamed update. Assistant and tool cards now keep the native component's own update result and only refresh the card's outer layout. On the maintained fork, unchanged thinking or prose is no longer re-parsed while a later block streams. On both hosts, tool-argument and progress updates run native tool rendering once per update instead of twice. Visible output, theme changes, resize, selection and expansion are unchanged.
- Stop each child continuation from rereading its whole native journal to record usage. A resident child keeps the IDs and billing fields of records it already validated and parses only records appended after its previous LF boundary. Unchanged journals are not reread; same-size edits, shrink, inode replacement, non-v3 headers and failed reads rebuild from the start. Inherited baselines, terminal stop, required usage and attribution still apply to every run. A restarted or restored child and the parent's pending-accounting repair still read the journal once from the start.
- Reuse the running Pi's SDK for the first delegation, `/agents` and parked-history restore in production-only installs, instead of importing a second copy of the same SDK from disk. In five alternating pairs per host on a busy macOS machine, the parent no longer grew by 66–85 MiB during its first `delegate` call. The median time to that call's receipt fell from 1.4 s to 0.1 s on the maintained fork. Official Pi's median fell from 1.9 s to 0.1 s, but the size of that gain is inconclusive under the measured load: one run with the change took 2.3 s. Installs with their own SDK copy, a set `PI_PACKAGE_DIR` and detached children still load the selected Pi package directly.

## [0.52.2] - 2026-10-29

### Fixed

- Avoid rereading historical shell records on every idle parking check while a live shell still blocks parking. Retain one publication path and revalidate its current record, owner token and process birth. Read the full inventory again when that witness disappears or dies. Stop and cold continuation keep their complete inventory checks. No records are pruned and live jobs are not interrupted.

## [0.52.1] - 2026-10-29

### Fixed

- On macOS, use the system `ps` directly for process-birth and shell-group checks instead of searching every PATH entry. This reduces the process events and synchronous spawn work caused by frequent parent-liveness checks without changing PID-reuse proof, cancellation, or non-macOS behavior.

## [0.52.0] - 2026-10-26

### Added

- Park children that stay idle for five minutes on a Pi fork with native working-session capture. The child saves its exact working state and its process exits, freeing its memory. Its Intercom identity stays listed with no departure. Passive messages, topic updates and `last` reads do not wake it; its main answers `last` from the saved history. A normal message, ask or continuation restores the exact saved state into a new process, which then receives retained messages in order. A failed final save records `park-failed.json` and restarts nothing; continuing reports it. Official Pi keeps idle children resident.

### Known limitations

- The remaining idle CPU, receipt-reader, child-readiness and receipt-append performance targets are tracked in [#290](https://github.com/fitchmultz/pi-subagents/issues/290). This release does not claim those targets are met.

## [0.51.0] - 2026-10-26

### Added

- Publish `@fitchmultz/pi-subagents/intercom-client`, a typed non-model client for the existing native broker. Require `spawn:false`, preserve caller-recorded guarded message IDs, and expose discovery, non-waking pinned last pages, original-ID receipts and explicit socket cleanup without loading Pi, a model or another journal. Reject overlapping sends with one pending ID instead of replacing its acknowledgement waiter.

- Read non-waking native receipts by original message ID and expose version-1 process-local provenance from the loaded journal owner. Preserve exact root and departed-sender binding, independently hash the raw sender text, and return selected publication metadata without input text or a public parser. Keep append, staging, handoff and actual placement observations separate from fsync and provider/model consumption. Ordinary active-branch `last` paging is unchanged.
- Negotiate conditional Intercom commands bound to one exact native main, peer, context incarnation and companion-owned application revision. Check the binding at broker routing and native admission, expose the original lifecycle snapshot through a versioned process-local event handshake, and render generic correlated-publication hints without creating ordinary asks. Startup, reload and session replacement invalidate old handles; transport reconnect preserves the context. Ordinary local names, asks and main/child topology are unchanged. This does not install an external client, export native work or strengthen broker acceptance into a recipient receipt.

### Breaking

- Make child execution asynchronous-only. `delegate` and `agent_runs` no longer accept `async`, and `agent_runs` no longer has `wait`; launches, continuations and guidance return honest receipts, and existing completion notifications resume the parent. A blocking wait held the parent's tool batch open, so admitted Intercom steering could not reach it until the child finished. Aborting a parent turn no longer stops children; use `stop`. New calls no longer attribute child usage to the parent; child results keep exactly-once native contributions, and historical parent charges remain unchanged. The opt-in `smoke:real-pi -- --llm`/`--llm-full` prompts now keep a persistent RPC main open until each launch or continuation receipt's completion notification resumes it, then close it and confirm the delegated actor exits.
- Remove the Intercom busy-recipient detach probe and its timer. Steers go straight to Pi's native queue for the next tool boundary.
- Stop child actors and verified owned native shells when their parent exits, including active work and asynchronous delegation from one-shot callers. Keep saved conversations for explicit continuation after parent resume; do not replay interrupted tools. Ordinary extension reload keeps children alive.

### Fixed

- Keep the parent and child event loops responsive while they check whether children and parents are still alive. On macOS each check waited on a `ps` run; `/agents`, `agent_runs` lists and each child's parent check now wait on it in the background, and a list checks each saved conversation once instead of once per run. Stop and continuation still prove the process birth synchronously right before signaling.
- Validate large child journals with an incremental scanner that decodes selected or observed string chunks, replacing stream-json's tokenizer. The package no longer depends on stream-json or stream-chain.
- Let Stop and continuation release a saved actor or native-shell PID that another user's process now holds, when its native birth proves replacement. Permission-denied probes previously blocked that existing proof, stranding children after a reboot. Unverified identities, unreadable births and claims written after the current process still refuse without signaling.
- Keep `/agents` working after a live install refresh removes package-local development copies of Pi. Lazy-only viewer modules now resolve UI and SDK values through the selected host. Sessions already using the current viewer API recover on their next `/agents` after installing the fix. Sessions started from the published v0.50.0 package need to restart Pi.
- Report `reply_failed` with pending/list recovery when an Intercom reply's `to` names a different sender than its `replyTo` ask. A `to` containing "too short" was previously misreported as an ambiguous reply target; recovery codes now come from the failing owner, not message wording.
- Add an opt-in offline archive command for the retired SQLite history index, with private inventory, whole-set identity checks and prepared/completed retry reconciliation. Refuse unsafe entries, links, foreign ownership, active handles and cross-filesystem moves. Upgrades leave the directory untouched; archiving never deletes or reclaims file allocations. Releases v0.44.0–v0.49.1 can still reopen the data, so owner-enforced quiescence remains required. See the [maintenance guide](docs/retired-history-maintenance.md).
- Keep the last-good `dist/` when the build fails after compiling. The build now moves the previous tree aside and renames it back if publication fails, instead of deleting it first. Replacement is two renames, not an atomic exchange: a concurrent reader can briefly find no `dist/`, but never a partial tree. A build killed between the two renames can still leave `dist/` absent until the next successful build.
- Parse child launch lineage once, exactly. Absent root and parent IDs mean a main; otherwise both must be identical, nonempty and unpadded, or the package refuses to load. Padded IDs are no longer trimmed into a different Intercom identity.
- Keep children running across a managed fork `pi restart` or `/restart` and publish their completions once from the ready replacement. With the fork's `ctx.managedHost`, the launcher owns child liveness; an unready replacement neither adopts children nor publishes, a committed restart or startup rollback keeps them, and parent exit (including quitting an unready replacement) still stops them. Official Pi and older fork launchers keep process-lifetime ownership.
- Restore native Android/Termux source builds and typechecking with installed Android `tsgo`, place shared sockets under the writable Termux prefix, publish exclusive records atomically without denied hard links, and verify reused PIDs with a boot-qualified monotonic elapsed-age bound that survives controller clock changes. Preserve no-clobber claims, private complete records, existing macOS/Linux namespaces, and native continuation/stop/recovery contracts.
- Stop idle mains and child actors from rescanning saved runs and commands several times a second. Mains reconcile when a run, child journal or legacy result changes, and after settlement or controls; actors scan commands on change, stop or a deferred run. A one-second stat check of the same inputs recovers change notifications the OS drops. Canonical results, admissions and journal receipts still decide delivery; unwatchable directories keep the previous polling.
- Stop reparsing unchanged completed child results and searching historical receipts on every completion poll. Keep physical journal validation, chronological delivery and pending-accounting repair.
- Preserve native Markdown formatting in collapsed message cards, including legacy human relays, and show clickable expansion hints only when content is hidden.
- Skip provably reused child and native-shell PIDs during Stop, continuation and parent shutdown, including unrelated non-group-leaders. Keep genuine identity uncertainty visible and verified orphan cleanup intact; timezone differences alone never prove replacement.
- List only active (and unreadable) child runs in the above-editor widget and remove it once a complete scan finds no active work. Stopped, failed and interrupted history stays in `/agents`, direct watch and saved run records.
- Resolve explicit child `provider/model:thinking` overrides with Pi's native model-reference API when available. Preserve literal colon IDs and inherited thinking, reject fuzzy/fallback selection, and explain the host API requirement on older runtimes.
- Restore fullscreen click-to-watch on named child rows and clickable `/agents` navigation. Keep regular-mode keyboard controls and read-only observation.
- Collapse lengthy agent/Intercom result and notification cards by visual lines, reusing Pi's native expansion state and keybindings without truncating saved or model-visible content.
- Restore default steering for incoming Intercom asks in interactive and print modes; keep explicit queue/passive behavior and sender-side busy capability reporting.
- Preserve non-passive recovery order and suppress repeated message/reply IDs without reviving answered or superseded work.
- Restore circle indicators and hide completed runs from the above-editor widget and `/agents` picker. Saved run IDs and already-open read-only watches remain available; failed, stopped, interrupted, and unavailable runs stay visible.
- Restore steering delivery for new and legacy child completions. Publish an idle backlog before a single native wakeup, preventing separately deferred settlement turns from requeueing the same results.
- Log and skip a malformed legacy result file instead of dropping every other legacy completion on each scan.
- Reconcile new-runtime completion backlogs in completion/launch order instead of UUID directory order; preserve published receipts and recovery of genuinely dropped queues.
- Reuse a bounded physical-receipt index instead of repeatedly parsing unchanged parent journals. Validate changed prefixes and retain newline, replacement, truncation, corruption and owner checks.
- Restore the above-editor named running-agent widget, active-first status rows and expansion, while retaining read-only `/agents` watching. No live runtime, broker, bridge, model or auth changes.

### Changed

- Shorten the `delegate`, `agent_runs` and `intercom` tool descriptions and use Pi's `StringEnum` for `delegate.context` and `agent_runs.action`. Their added active-declaration JSON drops from 4,363 to 2,984 bytes on official Pi 1.4.0 and the fork. Accepted and rejected arguments, actions and results are unchanged; an invalid `context` or `action` now gets Pi's single "allowed values" error instead of one line per union member.
- Update development tooling to oxlint 1.89.0 with tsgolint 7.0.2005, oxfmt 0.74.0, TypeBox 1.4.3, and Node 24.19.2 and Sinon 22.0.2 typings, with a regenerated lockfile. Runtime dependencies, optional host-provided Pi and TypeBox peers, and the Node 24.21 floor are unchanged.

## [0.50.0] - 2026-10-21

### Breaking

- Replace the multi-profile workflow engine with one implicit native agent type and three tools: `delegate`, `agent_runs`, and `intercom`. The invoking agent supplies the entire assignment; user agent Markdown and profile/model catalogs no longer configure delegation. Remove `load_subagent`, `subagent`, `load_intercom`, `contact_supervisor`, conditional `structured_output`, chains/fanout DSL, profile administration, Claude Code backend, and durable supervisor-question revival.
- Use one same-OS-user broker namespace, independent of project and agent directory. Main agents communicate across groups; children communicate only with their main and siblings and cannot spawn. During cutover, drain work and reload every participating Pi session onto the same approved version before resuming bridge traffic; old namespaces are not transparently joined.
- Retire remote launch/resume/control, saved-session/transcript/catalog/group/broadcast and synchronous ask/reply routes. Grok bots retain authenticated peer discovery and durable messaging, not remote agent orchestration or observation. Replies use correlated `send`; ACK transfers complete reply duties to the consumer mailbox. Upgrade the helper and Box client/worker as a reviewed pair, including offline receipt reconciliation and saved prompt/routine migration. Preserve journals, mail, quota and reservation history for rollback.
- Ignore the deprecated client `launch` configuration key with a metadata warning; it grants no capability. Other unknown configuration fields still fail closed and report the offending field safely. Existing credentials and settings are not automatically rewritten.

### Added

- Read-only TUI agent status and `/agents` list/watch, without a model turn or human dispatch controls. Watches show native published text, tool calls and results, not unpublished provider token deltas.
- Stable paged `intercom last` reads without waking the recipient, metadata-only run inventory, and explicit per-run guidance admission, receipt-publication and process-exit facts.

### Fixed

- Preserve orchestration tool results in forked child context instead of filtering the coordinating agent's evidence.
- Keep Stop commands scoped to their target actor generation; an unadmitted predecessor Stop cannot mark a successor stopped.
- Disclose stale guidance to model-visible inspection callers; never hide rejected follow-ups only in extension details.
- Require a concrete resolved recipient for asks before sending; retain exact reply-sender identity checks across peer registration races.
- Include length-ended completed responses in `last`; ignore unpublished launch directories during listing/reconciliation while retaining their native session evidence. Preserve published uncertain launch claims, visible corruption errors and conservative cold-Stop process identity checks.

Package publication, local installation and paired bridge cutover are separate operations.

## [0.49.1] - 2026-10-15

### Changed

- Worker verification guidance now requires an execution command and venue, carries applicable execution policy through delegation and continuation, and accepts inspected remote verification evidence without implying local execution.

## [0.49.0] - 2026-10-14

### Added

- Event-driven remote inbox waits through optional `waitMs` (0–10000 ms) and CLI `inbox --wait-ms`, preserving immediate reads by default, durable cursor paging and explicit acknowledgement.
- Native fallback wake two seconds after mailbox commit without intake acknowledgement, with durable shared admission of at most 20 attempts per sliding hour across all identities and URLs. Pending cold batches coalesce, retain retry deadlines across crashes and rotations, and recover automatically when allowance returns.
- Stopped-helper audit preflight for preserving known remaining wake allowance during migration; unverified legacy usage conservatively reserves the first hour.

### Fixed

- Cancelling an inbox read no longer disconnects the certificate-bound native identity or interrupts unrelated requests. Revocation, expiry, broker disconnect and shutdown still cancel outstanding waits.

## [0.48.0] - 2026-10-14

### Added

- Remote live/saved session discovery, workspace-aware spawn with task/model selection, and resume by stable ID or unique name. Reuse discoverable live owners rather than reopening their journal; retain native model selection and history on resume. Owned cancellation preserves accepted queues, while owned stop observes actual process closure.
- Certificate-authenticated native control and bounded recent transcripts for updated live Pi owners, plus read-only saved transcripts. Foreign cancellation/shutdown receipts describe the requested native stage and mode limitations; they do not claim process exit or terminate detached work.
- Persistent named peer groups and broadcasts with per-recipient receipts, explicit partial outcomes and no automatic mutation retries.

### Fixed

- Preserve confirmed, unknown and unattempted broadcast outcomes when the broker stalls or disconnects, without disclosing partial results after identity revocation or certificate expiry.
- Inspect native resume identity before opening a writable journal so rejected requests cannot publish an incomplete tail. Saved transcripts tolerate interrupted malformed records while retaining structural limits.
- Reduce archive lookup allocation churn with shared bounded scratch storage, and switch to header-only uniqueness checks after a verified exact native-ID match.

## [0.47.0] - 2026-10-13

### Added

- Unattended remote Intercom: private durable mailboxes with bounded cursor drains, persistent authenticated presence, and optional HTTPS fallback wake after two minutes without consumer acknowledgement. Helper crashes, idle leases and broker outages retain unread messages and unanswered asks. Consumer acknowledgement suppresses fallback without discarding reply obligations.
- Client provisioning supports distinct bridge ports, configurable certificate lifetimes and same-CA server renewal for independent instances.

### Fixed

- Preserve local identity policies during certificate rotation, and prevent consumer-acknowledged inbound asks from generating redundant fallback wakes.

## [0.46.2] - 2026-10-12

### Changed

- Keep parent execution, history and UI imports behind the child-mode guard. Skip empty streaming-spool replay/truncation and right-size copy buffers while preserving exact native wire logs and completed-text output.
- Reuse a bounded set of SQLite statements, prune through indexed source lookups and publish small indexed records in one transaction. Bound pending-human reply lookup and improve relevance search without changing global scores, attempt boundaries or pagination.
- Avoid irrelevant completion discovery and duplicate profile reads when listing agents. Reuse unchanged native history cards while retaining fresh detail validation, expanded state and source/theme invalidation.
- Assemble fragmented Intercom frames and restore topic snapshots incrementally. Encode socket payloads once and keep legacy lists identity-only without reconstructing discarded topic arrays; encoded limits and validation-before-commit remain unchanged.
- Aggregate workflow activity on tool transitions and coalesced status publication rather than every streaming delta. Preserve all observer updates and scheduling requests.
- Right-size saved-owner JSON scratch buffers and share supplemental-owner reads across recovery. Filter validated embedded question owners before reading foreign answer/delivery/revival/cancellation state, preserving full archive discovery, selected validation and fresh publication.
- Record reproducible operation-count baselines and qualified startup measurements in the performance guide.

### Fixed

- Clear stale top-level tool/path activity when a parallel child exits or fails without a tool-end event, while retaining activity until a resistant process actually exits.

## [0.46.1] - 2026-10-11

### Fixed

- A child that fails with Node's bare `terminated` network error (the response stream dropped mid-body, common during Wi-Fi drops) now gets the same-model retry and configured fallback models like other transport failures, instead of failing outright. Pi already retries this error inside the child.

## [0.46.0] - 2026-10-11

### Added

- Opt-in controlled destination Pi-session launching over the secure Intercom bridge: locally pinned native RPC sessions, private native journals and inference-free startup, actual peer readiness, name reuse, own-session status/stop, caps, and remote CLI commands. Cancellation, expiry, revocation and shutdown reap the helper-owned process group, including unresponsive native workers, while retaining journals and observing actual closure. Cleanup deadlines report `stop_timeout` and remain retryable; cleanup failures preserve the original startup fault. Messaging-only and standalone credential installs remain independent of Pi SDK imports.

## [0.45.0] - 2026-10-11

### Changed

- Refresh bundled role defaults. Claude Opus 5.5 at `xhigh` now drives planner, ui-designer, writer and reviewer-claude, with GPT-6.1 Sol as fallback. GPT-6.1 Sol at `xhigh` drives worker, fixer, debugger, researcher, context-builder, oracle and the reviewer, reviewer-gpt, reviewer-ponytail and reviewer-security roles; scout and delegate stay at `high`. Sol roles fall back to Opus 5.5, except fork-default oracle (Anthropic is ineligible for fork context) and reviewer-security (Opus refuses security review work), which fall back to `zai/glm-5.3`. Removed stale `anthropic/claude-opus-5`, `gpt-5.6-sol`, `gpt-6-astra` and `claude-fable-5-1` routes. Watcher is unchanged.
- Acceptance contracts now tell children to check early whether every criterion is verifiable in their environment and to report unreachable services, credentials, devices or tools right away instead of spending turns on workarounds; observed human-only boundaries still report as blocked. The skill tells parents to require only checks the child can run.
- Enforce strict Oxlint and Oxfmt rules through the published tools, editor configuration and CI. Refactor maintained code into focused owners, preserve native SDK contracts, and validate persisted run data at runtime boundaries. Package versions and user-facing behavior remain unchanged.

## [0.44.7] - 2026-10-09

### Fixed

- Keep newer Agents history, including consumed human answers, from being overwritten by an older in-flight page. Recheck the owning session, index, selected attempt, source and published page before applying async history or saved-result reads; preserve requested paging and reading anchors when reloading an invalidated snapshot.
- Consume refresh notifications received while the latest conversation page is loading, without pulling scrolled readers forward or automatically retrying history errors.
- Emit the Intercom bridge `session_closed` audit record after broker disconnect completes and the closing session is removed; cancellation still rejects pending and new requests for that identity immediately.

## [0.44.6] - 2026-10-09

### Fixed

- Keep full Agents pages available for long native histories by sharing bounded configuration results across rows and repeated queries. Committed publication, source generations and exact terminal/time/leaf boundaries invalidate reuse; strict errors and source integrity checks remain unchanged.
- Restrict scoped saved-text search to eligible records before aggregating matches, retaining the complete corpus for global relevance scores, cross-field word matching, phrases, attempt boundaries and pagination.
- Publish one settled-freshness notification for unchanged history census work instead of one per run/source. Real commits, canonical failures and source error/recovery observations still notify; polling, census and watches remain active.

## [0.44.5] - 2026-10-08

### Added

- Optional loopback-only mTLS Intercom HTTPS bridge over SSH reverse forwarding, with certificate-bound remote peer identity, bounded messaging/inbox API, metadata audit logs, remote CLI, and credential issue/rotation/revocation tooling. The same-machine broker and extension startup remain unchanged.

### Fixed

- Keep supervisor-question tool results bounded: page compact question/answer previews without repeating frozen launch metadata or native attempt baselines. Full question, interview and immutable answer files remain available; answering, cancellation and revival retain their original durable contracts.
- Keep the history worker's cost per child append proportional to the new bytes. It used to re-hash every indexed byte of a linked session on each change, so a live child writing to a source of several hundred megabytes held the worker at full CPU for hours. Each check now re-hashes the last indexed line. Replacement, truncation and in-place rewrites of that line still start a new generation, and detail reads still verify their record digests. Indexes from earlier releases are verified in full once and then switch to the bounded check without re-indexing.

## [0.44.4] - 2026-10-04

### Added

- Publish the maintained project as `@fitchmultz/pi-subagents` with public npm delivery from its repository pipeline. Existing Git installs and release refs remain supported.
- Discover specialist profiles declared by configured packages through `subagents.agents`. Package profiles are read-only fallbacks between builtins and user/trusted-project overrides, including installed `@fitchmultz/pi-workflows` recipes. User-installed package skills remain available even in untrusted projects; project skill sources stay trust-gated.

### Changed

- Resolve latest stable official Pi and maintained fork main once per qualification run, retaining native, Git production-build, packed-install and full CI contracts without below-floor skip routes.

### Fixed

- Admit cold WAL conversion through SQLite's native writer lock so a briefly overlapping writer no longer causes a lost timing sample; preserve the existing bounded timeout, private storage and per-agent retention bounds.
- Ignore delayed native filesystem hints for an already indexed physical source and replace stale directory watches before publishing catch-up readiness, preserving real pending work, forced refreshes and changed/deleted source recovery.
- Preserve timing samples and history writes when SQLite removes another connection's WAL sidecars during a cold open, without relaxing file permissions or storage-error handling.
- Keep the selected Agents report visible when a background metadata refresh completes while its saved history is loading, preserving full reports, reading positions and stale-request guards.
- Join in-flight Intercom startup and reconnect attempts before session shutdown completes, without stopping a broker shared by other sessions.
- Keep Agents history responsive on Linux when many unrelated run directories exist: recursively watch only admitted run directories and recover live updates after an owned run directory is deleted or recreated.

## [0.44.3] - 2026-10-02

### Changed

- Remove the resource-ownership footer for held, released and disconnected topics. Current ownership remains available through `/intercom topics` and the Intercom tool; publication, subscriptions, saved state and release notifications are unchanged.

## [0.44.2] - 2026-10-02

### Changed

- Simplify internal runtime boundaries by removing obsolete test-only exports and dependency-injection paths. Supported delegation, controls, receipts, continuation, shutdown and broker behavior are unchanged.
- Audit the full test surface: retain meaningful native and security contracts, consolidate duplicate mock/helper layers, and check actual publication, readiness and rendered output. Isolate each native test process's storage so parallel fixtures cannot remove another runner's results.

## [0.44.1] - 2026-10-02

### Fixed

- Keep saved-run browsing and Agents history available for deeply branched native sessions. Traverse each child’s indexed ancestry before joining its messages, avoiding repeated whole-index scans without changing branch selection, history boundaries, privacy or billing.

### Changed

- Clarify the performance guide’s full-step and per-step `maxItems` alternatives.
- Update development tooling to Node 24.21.0 typings and TypeBox 1.3.34 with a regenerated lockfile; runtime Pi and TypeBox remain optional host-provided peers.

## [0.44.0] - 2026-10-01

### Added

- Browse owned saved runs through an off-thread private SQLite index: global task/agent/state filters, attention/newest/oldest ordering, bounded cursors, native history pages and lexical visible-text search. Index observations report catch-up/degraded freshness and never replace canonical ownership, controls, receipts or billing evidence.

### Changed

- Load the Agents picker in 50-run pages and selected conversations in 100-physical-record pages. Retain full-assignment filtering, full validated reports/details/Reply, drafts, saved/unread anchors, exact-child controls and same-parent reload. Explicit history navigation supersedes stale loads; unavailable detail notices cannot become quoted evidence.
- Require Pi 1.0.0 and Node 24.21.0. Pin the coherent official development cohort while keeping Pi packages optional runtime peers; runtime-only SDK and bundled CLI installations need no private Pi copy.
- Remove retired fork checkpoint, immediate-usage, metadata/revision, sibling-branch and native pending-call branches. Keep durable detached owners, saved questions/results/delivery and legacy usage deduplication. Attribute new child usage only through finalized native tool results.
- Use native default-active declarations and a narrow initial-SDK-resume restoration fallback without overriding native reload/tree selection or explicit exclusions. Fork CI reports below-floor hosts as unattempted, not supported qualifications.
- Share verified parent receipt snapshots within synchronous recovery batches only, refreshing after appends and never across awaits. Poll visited terminal Agents metadata only when relevant or changed, retaining drafts, unread/results and full selected history.

### Fixed

- Preserve every admitted completion notification while any native pending batch remains, including multiple completions retained across abort and reload. A next-batch preview cannot cause a watcher resend; matching published receipts retire consumed identities, and genuinely empty queues allow recovery. Individual removal while other queue items remain is unobservable, so ambiguous admissions stay pending.
- Retain legacy-only completion files until matching verified parent publication, not native queue admission. Recover an accepted but unpersisted completion after a process crash without replaying a published receipt or fabricating run ownership.
- Keep session startup responsive while recovering saved runs, unanswered questions and Intercom receipts. Replay recovery and queued message delivery in small batches and use asynchronous retention cleanup without changing ownership, verified delivery or the host's performance-warning budget. Preserve directory snapshots, session-name registration and in-flight completions across asynchronous startup and shutdown.
- Keep production-only history workers free of parent-only fork imports and resolve terminal stripping through the selected host, without loading another Pi runtime into the parent. Keep unavailable history quiet during background refreshes, with explicit F5 or run-list/history/search retries.
- Serialize shared history staging across processes, verify publication before advancing cursors, and rebuild older derived indexes that may have omitted records. Recover interrupted writers without lock-file expiry or changing native journals.
- Tokenize search after streaming terminal-sequence removal. Match unquoted words across a whole native record, retain contiguous quoted phrases, and page one excerpt per matching record/child attempt.
- Restore the picker’s visible filter on reopen and keep the settled idle dock hidden during background refresh.
- Keep the canonical saved report visible after Latest navigation and reopen when its matching native answer is outside the loaded history page, without duplicating page-visible answers.
- Keep growing historical source scans and searches off the interactive event loop. Bound preview structure and selected full-record/output reads, reject changed references, preserve LF publication and atomic index progress, and recover corrupt browse generations without rewriting journals or adopting unrelated archives.
- Keep completed-attempt search inside its saved terminal/time boundary when a continuation shares the native file. Distinguish human delivery from a nonempty assistant reply and preserve sparse-child canonical result selection.
- Stop timing-history readers from erasing concurrent writes or another agent's samples. Serialize writer-side import/insertion/per-agent latest-1,000 retention in SQLite, bound legacy reads to 1 MiB and leave the old JSONL untouched. Retry concurrent first-open WAL conversion within a bounded budget.
- Restore actionable run controls before the first native request, without exposing them for a rejected delegation or reviewed inert history. Dispose the owned history process across reload/session replacement and wait for exit before respawning.

## [0.43.1] - 2026-09-30

### Changed

- Pin the development Pi cohort to 0.99.1 and selected-host TypeBox 1.3.27; preserve optional runtime peers, Node 24 and durable formats. Document current public checkpoints/usage separately from legacy retired pending-call execution.
- Keep native journal/model/streaming checks independent of mutable catalog entries and account for early host metadata persistence and fork discovery tools.
- Make profile model/thinking defaults visible in ordinary discovery and document warranted per-run overrides as `model: "provider/model:high"`. Explicit overrides pin the route and effort without profile fallbacks; ordinary launches retain configured backups. Saved continuations preserve that policy, while explicitly selecting a current profile adopts its current model, thinking and fallbacks.
- Align packaged role profiles with the maintainer's personal defaults, using GPT-6.1 Sol at high effort for scout/writer/delegate and xhigh for context-builder/fixer/Ponytail review, Luna for watching, Astra for security review, and Opus for independent Claude review. Editable user/project overrides still take precedence. Consolidate runtime coordination mechanics in the extension and require exact relevant owner instructions, settled decisions or readable source references in fresh-child handoffs.

### Fixed

- Stop rebuilding completed Agents histories and formatting collapsed tool details on every background refresh. Skip superseded continuations, cache terminal boundaries and unchanged corrupt sources, and bound conversation components to the displayed page while preserving full history, replies, drafts, pinning, transient-I/O recovery, and explicit details.
- Consume new native observations and index message identities instead of repeatedly scanning growing child transcripts. Preserve inherited billing boundaries and exclude baseline messages from the current attempt's observation matching.
- Check acceptance-boundary readiness before filtering accumulated messages. Keep durable nested-event deduplication for every retained event, and project nested state only once per job poll.
- Skip repeated decoding of unchanged foreign results and filesystem probes for already delivered and billed runs. Share verified completion/accounting receipts and incrementally index parent call and billing metadata without treating queue acceptance as persistence.
- Keep session resume responsive when reconciling many completed subagents: reuse compact published completion and billing receipts, inspect only appended records after validating the existing journal, let the terminal handle input between recovery scans, and refresh only changed Agents views.
- Keep subagent controls and historical previews independent of large transcript bodies. Token-frame native journals and child stdout, reference committed native messages, retain once-stored uncommitted audit data, and page history/output previews. Preserve execution and acceptance when accounting fails; reconcile billing and persisted completion identities without repeating work or treating queue acceptance as delivery.
- Accept npm 12's keyed `npm pack --json` records as well as npm 11 arrays in the package smoke, without weakening packed-resource or native runtime checks.
- Declare TypeBox as a host-provided peer instead of installing a private runtime copy. Compiled extensions and detached subagent runners use the selected Pi installation's TypeBox, avoiding startup dependency warnings without breaking background launches.
- Keep provider prompt caches intact during background delegation on native-async models. Background launches and background `continue`/`answer` controls return an immediate receipt instead of holding the native async tool call open, and completion arrives as one appended wake-up notification for both top-level sessions and nested children, including after the owner reopens. A late native result is admitted at its original call position, so the provider stopped reading the cache at that call. Foreground waits, other run controls, and recovery of native calls already in flight are unchanged.

## [0.43.0] - 2026-09-27

### Changed

- Keep fresh coordination schemas lean: delegation exposes run controls automatically; `load_subagent({ advanced: false })` discovers profiles/history without the advanced schema, and `load_intercom({})` enables peer coordination explicitly. Restore controls for actionable owned work and peer reply needs while preserving broker presence, full schemas, native selection, tool policies, and managed-child supervisor contact.

## [0.42.1] - 2026-09-26

### Changed

- Avoid unnecessary peer-listing model rounds for routine standalone read-only tasks. Keep coordination guidance before shared-state changes or known overlapping work, with unchanged count-free prompt caching, broker presence, message delivery, approvals, and child recovery on official Pi 0.87.1 and the fork.

## [0.42.0] - 2026-09-26

### Breaking Changes

- Require Node 24 or later. CI and the shared compatibility fleet qualify only Node 24.

### Changed

- Install and update from Git without downloading Pi's development graph: the `prepare` lifecycle now installs only the pinned TypeScript compiler into a temporary directory and emits without typechecking, instead of installing and pruning the full Pi development graph. Emitted `dist/` is byte-identical. Typechecking moved to `npm run typecheck`, `check:compat`, and CI.
- Build and typecheck with TypeScript 7.0.2 targeting ES2025. `verbatimModuleSyntax` and `erasableSyntaxOnly` now enforce the syntax Node's type stripping runs.
- Develop and qualify against official Pi 0.87.1 and the `fitchmultz/pi` fork at `06a19597`, with `typebox` 1.3.34 and `@types/node` 24.19.0. Renovate keeps `@types/node` on 24.x.
- Regenerate the lockfile from scratch with only public npm registry URLs, and drop the obsolete `brace-expansion` and `ws` overrides and the unused `packageManager` pin.

## [0.41.0] - 2026-09-25

### Changed

- Sync bundled role routing with the maintainer's active profiles. Every role except `reviewer-claude` and `delegate` now prefers GPT-6 Astra through a ChatGPT/Codex subscription (`openai-codex`) at medium thinking, falling back to the OpenAI API route, so either account works. `reviewer-claude` uses Claude Opus 5.5 at high thinking, falling back to Fable 5.1 and then Cloudflare AI Gateway Opus 5, the newest Claude that official Pi's gateway catalog names with a working id. Unknown gateway ids are not skipped on official Pi, so the chain avoids them.
- Start delegation-enabled children with compact `delegate`, `agent_runs`, and `load_subagent` tools. Full advanced workflows load on demand, explicit `tools: subagent` profiles stay eager, and `compactChildTools: false` restores the prior child surface. Nested execution defaults, permissions, durable ownership, and native result accounting are preserved.
- Stop writing streaming `message_update` deltas and cumulative `tool_execution_update` progress to durable `events.jsonl` run records. They were most of the record volume, and final `message_end` and `tool_execution_end` events still record the same content. In-process event consumers still receive every event.

### Fixed

- Stop treating `~/.pi` agents, chains and settings as project resources for directories below home. Like Pi, they apply only when the cwd is home itself; stray files there previously replaced built-in agents such as `delegate` in every project without its own `.pi`.
- Reserve Intercom's reply waiter before sending concurrent asks, so a rejected contender neither sends its question nor cancels the active wait.
- Include the current run ID and predecessor in final continuation and answer results, including recovered native waits.
- Recheck idle attention at delivery boundaries and omit notices for finished children from model context, preserving raw history, unresolved questions, and completion-guard findings.
- Keep the advanced delegation tool active while a native call awaits recovery, so lazy activation does not strand its original result after restart or context navigation.
- Bound ambiguous run-ID errors to five candidate previews and the total match count, preserving full-ID lookup and saved history.
- Preserve requested reports before worktree cleanup and return their durable paths, including file-only runs with debug artifacts disabled.
- Keep nested helpers from inheriting their parent's structured-output capture.
- Deliver whole-run completion after child-specific native calls finish, while retaining pending whole-run result ownership.
- Let Stop terminate recorded live children after their background runner exits, while preserving selected-child control and checking process identity.
- Keep workspace tests on the child's code by leaving dependency installation to its package manager or setup hook instead of sharing the original checkout's `node_modules`.
- Preserve binary edits in worktree patches even when Git text conversions are configured.
- Preserve absolute default report files when continuations explicitly select the profile's output.
- Stop setup-hook descendants after a timeout or process failure before removing their worktree.
- Let Claude models use `delegate` and `agent_runs` by sending their bounded integer parameters without provider-side strict sampling.
- Preserve acceptance checks, working directories, and inherited tasks on sequential steps launched from saved chains with `/run-chain`.
- Preserve absolute agent-default output files after inline chain and parallel runs instead of cleaning them up as temporary files.
- Prevent worktree diff capture from deleting files outside the worktree through symlinked synthetic paths.
- Preserve isolated worktrees when the runner throws before saving their patches, preventing loss of uncommitted edits.
- Preserve Markdown headings inside saved chain tasks when creating or updating workflows, instead of interpreting them as additional agent steps.
- Stop an Intercom broker that no session ever registers with, such as one whose spawning session exited during startup, instead of leaving it running indefinitely.

## [0.40.1] - 2026-09-22

### Fixed

- Restore owned runs from lightweight ownership metadata and shared decoded records, avoiding full reads of unrelated history while retaining legacy recovery and late-published runs.
- Keep restored ownership and controls ready for immediate native tool resume, including nested children.
- Reuse native transcript snapshots for Agents status, model selection, unread markers, and conversation history. Format full conversations when opened, retaining all saved messages, tool details, and reading positions.
- Use already-read per-run question state in Agents instead of repeatedly searching every saved run.
- Keep foreground and native asynchronous waits responsive without repeatedly parsing child conversations or formatting unchanged inspection results on every poll.

## [0.40.0] - 2026-09-22

### Changed

- Use one durable detached owner for single, parallel, chain, and continued runs, with a shared Pi JSON CLI/Claude Code child-attempt lifecycle. Foreground calls now wait on the same saved work instead of using separate execution engines.
- Keep Pi acceptance self-review in the same child process and submit a typed answer/report. Retain current-attempt evidence, bounded repair, human-only blockers, and cancellable owner-run verification when configured.
- Give everyday delegation/control tools strict-compatible acceptance criteria and environment fields while retaining arbitrary schemas and detailed overrides in the lazy advanced tool.
- Store new runs in canonical persistent version-2 records. Preserve native history, saved launch choices, per-child evidence, durable questions, and read access to legacy runs while old owners finish.
- Use native prompt sections and allow delegation-enabled children to use useful helpers within their assigned scope and depth limit. Retain their tool history; bundled profiles remain leaf-only.

### Added

- Optional native asynchronous results bound to the original pending call across parent restart, compaction, and branch navigation, gated by actual host/model capability. Portable receipts and abort-aware waiting remain available; native delivery suppresses duplicate completion notices.
- Idempotent parent usage contributions on hosts with `recordUsage`, with once-only finalized tool-result accounting on portable hosts. Inspection stays read-only; inherited history and nested usage are not counted twice.

## [0.39.1] - 2026-09-22

### Fixed

- Recognize verified file changes from `apply_patch`, `replace_text`, and `write_files` in the completion guard, including partial publication followed by an error. Previews, unchanged files, and missing receipts do not count as completed mutations; legacy editing tools remain supported.

## [0.39.0] - 2026-09-21

### Added

- Use the directory selected by `pi-change-working-dir` for tool and slash-command delegation, agent discovery, command completion, and relative cwd overrides. Capture the directory once before asynchronous preparation.

### Fixed

- Initialize new forks and explicit saved-child cwd overrides through the directory owner before the first model request, without rewriting parent or child history. Ordinary continuation preserves the child's later directory selections.
- Reject delegation when a loaded directory owner is incompatible or cannot resolve the selected directory. Fresh, forked, and resumed children validate their owner before provider or tool dispatch; run inspection and control remain available without resolving the parent's directory.
- Undo explicit cwd requests rejected before launch so they cannot affect a later ordinary continuation.

## [0.38.2] - 2026-09-19

### Fixed

- Resume saved children in a different directory on released Pi through its native SDK cwd override, preserving session identity and history. Normal launches and same-directory resumes remain unchanged.
- Resolve explicitly selected direct MCP tools from the independent Fitch adapter's configuration and metadata namespace while retaining pre-v5 Fitch state support. Default configured tool and extension inheritance remains unchanged.

## [0.38.1] - 2026-09-18

### Fixed

- Activate the structured-output capture tool after a saved session resumes, preserving the host's active tool selection.
- Omit redundant `--session-cwd` overrides for preassigned new child sessions (including acceptance contracts) and saved children in the same physical directory, including symlink/trailing-slash spellings, allowing ordinary official-Pi launches and resumes. Real directory changes and uncertain existing headers still use the native override without rewriting history. Read only the session header rather than the full transcript when checking its directory.

## [0.38.0] - 2026-09-15

### Added

- Carry the authoritative root Pi session ID through existing foreground/background launch and nested delegation without changing the parent's process environment. Saved children inherit the reviving parent's root.
- A task-labelled Agents area, configurable Option+Shift+M (Alt+Shift+M) and `/agents`, with native-editor conversations, full saved history, contextual replies, tool details/diffs, unread navigation, preserved drafts and one optional pin. Fullscreen task clicks open the selected child; viewing finished work never starts it.
- Verified human-origin direct messages to owned children, distinct broker and native-conversation receipts, and small parent information breadcrumbs. Waiting questions use the existing durable answer path.
- Interruptible `async: false` continuation/answer execution that follows the actual run identity and preserves saved launch choices. Important steers release foreground execution while children keep working and deliver completion automatically.
- Explicit human-only `blocked` acceptance with concrete evidence and `humanAction`. It retains incomplete acceptance and completed evidence, stops repeated finalization/verification, blocks dependents and leaves independent siblings running.
- Opt-in Intercom topics with quiet current-state records, self-contained coalesced updates and advisory resource-owner display. Only blockers, decisions, awaited explicit releases and direct messages interrupt; disconnect never implies release.

### Changed

- **Breaking:** Preserve the backend base prompt, project instructions, and discovered skills for agents by default while keeping fresh conversation context and nested delegation disabled. Custom profiles can explicitly restore the previous isolated prompt policy.

### Fixed

- Make `skill: false` disable inherited skills across foreground, async, parallel, chain, and resumed runs.
- Keep Claude Code children leaf-only and map supported project-context and skill isolation settings to Claude Code CLI flags.
- Remove the public `wait` action from `agent_runs` and `subagent`. Parents continue useful work or end the turn for automatic completion delivery, including when child evidence gates an incomplete goal; explicitly chosen foreground execution remains available.
- Give Agents strip models more room by omitting redundant `session:` and `working` labels. Pulse only the visible running dot slowly on the existing refresh loop; keep attention indicators steady, theme colors, other states and unread/replied badges intact. Keep offscreen regular-mode dots steady without hiding expanded details.
- Restore per-child provider/model visibility in Agents, retain provider and model namespaces, and keep full identities available in assignment and message details at narrow sizes. Distinguish selected attempts from native saved choices, including fallbacks and completed conversations later continued on the same session.
- Make Agents and bundled Intercom action hints clickable in native fullscreen, including Back, Send, Continue, focus, replies, quoted context, topic navigation and parent result-card expansion. Keep drafts, reading positions, native selection and explicit-send boundaries intact; show the action that matches the current focus and use native Option labels on macOS.
- Restore colored per-agent rows and an exact running count, distinguishing queued and needs-action work. Budget task names, complete states and unread/replied badges before verbose activity in the widget and picker. Hide the entire Agents area when no work is active, while retaining saved drafts, unread results and pins.
- Let repeated fullscreen clicks on the Agents entrance or selected task close its picker or conversation without changing drafts or stopping work. Clicking a collapsed Intercom message expands that row; a second click collapses it, while native global expansion and text selection remain available.
- Open completed agent conversations on the readable saved report instead of serialized submission data, without repeating an existing native answer. Group tools with Pi's native renderers while retaining full recorded details, contextual replies, and saved reading positions. Show recorded custom-tool diffs readably in explicit Details before raw metadata.
- Frame and pad the Agents picker and conversation in both terminal modes. Give task labels the available width, filter across full assignments, and keep the original assignment directly inspectable.
- Stop only the selected child across supported foreground/background/nested control paths; older multi-child runners without indexed control refuse instead of stopping siblings. Publish terminal pause only after child settlement, and preserve observed agent-process exit evidence separately from normalized workflow and command outcomes.
- Consume native JSON streaming deltas in both foreground and background live views, preserving multiple text blocks before message completion.
- Steer material supervisor progress at the next tool boundary and suppress obsolete undelivered legacy progress from proven terminal children without removing raw history or genuine results.
- Preserve native editing shortcuts, prevent repeated submission of an accepted pending message, clear its warning after native delivery, preserve the reading message across terminal reflow, keep unread history boundaries monotonic, and clean up UI state and pending operations at session replacement.
- Keep queued children visibly waiting to start, retain parallel siblings' unfinished output, scope answer waits to the answered child, and cancel an exited child's durable question without stopping its siblings.
- Report topic support truthfully when an older live broker is still connected. Ordinary messaging continues; topics become available after the older broker's sessions close normally and it exits.
- Correct local runtime install/rebuild guidance to use the existing `npm install --omit=dev` lifecycle, avoiding development Pi copies without claiming a loader fix.

## [0.37.2] - 2026-09-09

### Fixed

- Let bundled `delegate` use Pi’s configured tools and extensions, like the other bundled profiles. Preserve configured and inherited direct MCP tools in all Pi children unless the profile explicitly selects them; explicit allowlists and nested-delegation limits remain unchanged.

## [0.37.1] - 2026-09-07

### Fixed

- Skip unrelated sessions before nested-run discovery during startup and the first restore poll, preserving matching jobs and their reconciliation.

## [0.37.0] - 2026-09-07

### Added

- Honor native Pi compact view for ordinary Intercom messages, subagent notifications, and slash-command results: one content row plus Pi's existing spacer. The optional mode defaults off; native expansion reveals full details, while questions, reply guidance, and needs-attention notices stay prominent. Normal presentation, message content, history, and delivery behavior are unchanged.

## [0.36.1] - 2026-09-07

### Fixed

- Accept current validated finalization reports after successful native retries or settled-process cleanup, while preserving actual process and final assistant failures.
- Require native Pi `952c27cd6` for correct prompt admission and settlement; verify rejected input and queued startup without receiver replay.
- Deliver idle intercom batches in one wake while preserving the selected ask as the default reply target.
- Keep default run inspection concise, with `full: true` for the complete task and saved configuration. Review returns a short parent-only receipt; review notes are not relayed to children. Completion notices and receipts expose existing result/acceptance metadata paths.
- Put live runs ahead of completed unreviewed results, preserving all pages, exact lookup, and separate continuation results/reviews. Parent control hints use `agent_runs`; child-safe hints keep `subagent`, and timeout extension names the required loader.
- Label exactly matched terminal-child progress as historical/deferred, with original send and delivery times, while retaining the full body and unchanged delivery/wake behavior across reload. Live, detached, successor, generic peer, question, and answer messages stay unchanged.
- Make foreground and background attention notices identify durable supervisor waits or observed long-running tools, including question/answer guidance, tool elapsed time, and no-output age. Clarify launch/native-session cwd labels, live acceptance override limits, and the whole-index meaning of `no-staged-files`.
- Pass the effective cwd through native `--session-cwd` on every saved-session launch, including acceptance finalization, so a replacement worktree is used before extensions start without rewriting saved history. Requires the corrected native fork build documented in the README.
- Require a current explicit full-report submission for native acceptance finalization, so queued coordination cannot replace the task handoff or reuse stale success. Missing submissions retry within the configured limit; failed delivery retains an explicitly unconfirmed report for audit. Initial public structured outputs and Claude Code behavior remain unchanged.
- Preserve generated relative-default output origin across single, parallel, chain, fanout, and background clarification launches. Continuations and exited-question revivals use a successor-owned path with the saved filename even when explicitly selecting a current profile, without overwriting the predecessor file; explicit paths and legacy snapshots without origin proof retain their saved behavior.
- Combine owned-run inspection and live diagnostics into one report without duplicate run headers or lost evidence and controls.
- Reuse unchanged finished-run ordering facts, load full details for the selected page, and share question discovery across each list. Process new native intercom receipts without rescanning old history during steady delivery; retain full-history recovery at session and tree boundaries, with no history caps.
- Make Doctor report live bridge and broker-registration health plus the running Node process, loaded Pi version, and build-stamped extension identity instead of static wiring status or current on-disk versions.

## [0.36.0] - 2026-09-06

### Added

- Attention-first, paged owned-run lists and explicit parent review (`accepted` or `needs_changes`), separate from execution, acceptance checks, and notification.
- Persistent root/predecessor/continuation history and inspectable effective launch configuration with profile provenance.

### Fixed

- Deliver intercom messages once by reconciling native queues and full-session receipts. Recover pending steers, follow-ups, and latest milestones after a cold restart without replaying consumed messages or waking passive-only restores.
- Remove artificial message-count caps from broker replace queues, accepted-message recovery, and pending asks; retain milestone coalescing and ordinary peer ask timeouts.
- Share same-model retry/fallback, acceptance finalization, and execution outcome rules across foreground and detached hosts, preserving cancellation, timeout, resource-limit, fail-fast, and user-pause outcomes.
- Require standalone finalization answers that retain every requested handoff detail and cumulative whole-task evidence instead of replacing useful results with a recheck receipt.
- Share bounded parallel execution and workflow advancement across foreground and detached hosts. Preserve completed sibling outputs when a group fails or stops, stop queued work after interruption or detachment, and distinguish fail-fast from user pause before publishing child outcomes.
- Require the requested workflow to finish before reporting completion, and retain workflow-level failures in saved results and completion notices even when every launched child succeeds. Detached chains remain paused after their children finish when downstream steps or collection publication remain unfinished. Publish dynamic collections only after every child and the collection schema succeed.
- Align omitted task defaults, literal template substitution, previous-output handoffs, and dynamic child resource limits across both modes. Empty fanouts retain correct child counts and logical progress across restart; preallocated fork sessions retain their associations across later expansions.
- Keep foreground group interruption available as queued children start after earlier siblings finish, and keep out-of-order live child updates on their own graph nodes.
- Preserve original foreground and background handles, results, questions, and launch contracts across native reload/restart and temporary-log cleanup; list bounds no longer discard exact-ID history.
- Continue with the actual saved provider/model, thinking, profile and output/acceptance choices instead of rediscovering changed defaults. Snapshot each finished child's choices before a continuation changes the shared session. Recover older native receipts where possible and require an explicit profile choice when the original profile was not saved.
- Emit durable question-resolution events after answers and cancellation so the intercom presence consumer can clear pending asks without another model turn.
- Report out-of-range owned-run pages as showing none instead of an inverted range.
- Retain recorded usage and available artifact paths when inspecting saved background results.
- Route async completions to the resumed parent's current intercom address. Keep fallback delivery quiet in the TUI while retaining the saved failure diagnosis.
- Stop smoke-test parents, detached workers, and their private broker before removing copied credentials or artifacts, including timeout and handled cancellation.

### Changed

- Keep delegation receipts, subagent responses, and completion messages compact by default. Native expansion reveals full responses and receipt details without changing model-visible content.
- Require a corrected native `fitchmultz/pi` build containing `acf4c2d98ec44de2108f16a47bf59de5193341a7` for full durable-runtime support. Stock Pi 0.84.x and 0.85.1 do not satisfy the custom-queue contract; the 0.85.1 development pins are not proof of the fix.
- Require a full Pi process restart after code updates, then resume the same saved parent to retain ownership and pending coordination; do not rely on `/reload` to activate changed code.
- Run the full Linux gate against a supplied credential-free, prebuilt native Pi archive, with no dependency patches or skipped native cases.

## [0.35.0] - 2026-09-06

### Added

- Compact `delegate` and `agent_runs` tools for ordinary delegation, owned-run discovery, inspection, nudges, continuation, and stopping without loading the advanced workflow schema.
- Durable supervisor questions and immutable answers, recoverable by the owning saved session after reload or child exit, with launch-time acceptance, output paths, and structured schemas preserved on revival.
- Credential-free Linux validation on the supported Node floor and current Node, plus stronger real-Pi tool, settlement, and model-identity checks.

### Fixed

- Use one run identity across foreground, background, and clarify-to-background paths; retain completed owned work across cwd changes and keep late nudges from restarting it.
- Share child-process lifecycle handling, wait for native Pi settlement, stop descendant processes on cancellation, and distinguish explicit supervisor-question detachment from interruption.
- Keep the full foreground operation alive through supervisor questions during initial execution or finalization; release only the parent wait and retain real completion/control state.
- Make the final substantive acceptance output authoritative across results, artifacts, usage, and chain handoffs; preserve unchanged report files and retain the initial answer for audit. Include criterion-local and cumulative whole-task evidence in finalization prompts.
- Preserve acceptance through background clarification, pass native context-file suppression, inherit the parent model for fresh delegate runs, and align static/dynamic chain cwd and output behavior.
- Capture binary worktree patches outside the source checkout, recognize `apply_edits` mutation evidence, and avoid treating shell descriptor redirection as a file path.
- Keep deferred material updates until delivered or superseded, distinguish busy-peer refusal from successful delivery, and expose unconsumed intercom messages.

### Changed

- Completion mutation checks are explicitly opt-in with `completionGuard: true`; task prose no longer determines whether a valid answer must edit files.
- Support macOS and Linux only; remove Windows-specific runtime branches and old package promotional branding while retaining required license notices.

## [0.34.18] - 2026-09-05

### Fixed

- Pass Pi task arguments larger than 900 UTF-8 bytes through native `@file` input, counting the complete `Task: ` prefix, and keep system instructions in a separate `system.md` within each unique temporary directory, avoiding task collisions and filename limits for long agent names. Thanks to @tribble for [#54](https://github.com/fitchmultz/pi-subagents/pull/54).

## [0.34.17] - 2026-09-04

### Fixed

- Reuse rendered inline intercom messages at unchanged terminal widths instead of rewrapping and recoloring every frame; refresh on resize and theme changes without shortening messages.

## [0.34.16] - 2026-09-03

### Changed

- Sync the bundled role profiles with the current Fitch overrides, including Astra routes, Claude Fable 5.1, Grok 4.6, fallback order, and thinking levels; preserve scout and watcher routes and delegate's inherited model.
- Ground reviewer findings in the original request and concrete evidence, without speculative findings or a mandatory disposition taxonomy.
- Explicitly disable nested delegation in every bundled profile and keep reviewer delegation with the parent.
- Limit worker clarification to uncertainty that could materially change the outcome, while preserving the approval requirement.

## [0.34.15] - 2026-08-27

### Changed

- Disable nested child delegation by default: the main session may launch subagents, but those children cannot launch more sessions; bundled orchestration guidance now keeps all fanout parent-owned.

## [0.34.14] - 2026-08-26

### Fixed

- Suppress npm stderr while probing global packages so npm config warnings do not leak into the Pi TUI during skill discovery.

## [0.34.13] - 2026-08-26

### Changed

- Scope intercom list/status discovery and the session overlay to the current Git repository and its worktrees by default, with explicit `scope: "all"` and `/intercom all` paths for intentional cross-project discovery.

## [0.34.12] - 2026-08-25

### Changed

- Route the six agents that previously used `openai/gpt-5.6-sol` through `cloudflare-ai-gateway/gpt-5.6-sol`, with direct OpenAI moved to the front of each existing fallback list.

## [0.34.11] - 2026-08-25

### Fixed

- Ignore reserved `AGENTS.md` instruction files during recursive subagent discovery.

## [0.34.10] - 2026-08-20

### Changed

- Sync the bundled role routes with the active Fitch profile overrides: `context-builder` defaults to gateway Fable at medium thinking; `debugger`, `fixer`, `planner`, `reviewer`, `reviewer-claude`, and `ui-designer` default to gateway Fable at high thinking.

## [0.34.9] - 2026-08-18

### Changed

- Load the full `subagent` tool schema only when delegation is requested, while keeping the small `load_subagent` discovery tool active and preserving the existing orchestration guidance at load time.
- Respect Pi tool allowlists and exclusions, and reset deferred activation after compaction so guidance is restored on the next load.

## [0.34.8] - 2026-08-16

### Changed

- Rename the foreground control module so it no longer shares a filename with shared control helpers, and move the four run-path functions into their own files. Public tool behavior is unchanged.

## [0.34.7] - 2026-08-16

### Changed

- Split the foreground executor into params, control, and path modules, and moved shared worktree-summary and duplicate-output-path helpers into the existing worktree and single-output modules. Public tool behavior is unchanged.
- Drop the resolved per-agent context note and the leftover peer-hint "counts only" wording now that the hint is a constant string.

## [0.34.6] - 2026-08-16

### Fixed

- Count mutating-tool failures for `needs_attention` only when the tool result sets `isError: true`. Successful commands whose output happens to contain words like `error` or `failed` (for example `git diff > /tmp/...`) no longer page the parent.

## [0.34.5] - 2026-08-16

### Changed

- Sync bundled Fitch role profiles to the current user routes: Claude primaries go through `cloudflare-ai-gateway/` with direct Anthropic fallbacks, `reviewer-claude` and `writer` use Fable, `researcher` uses `openai/gpt-5.6-sol`, and `oracle`, `reviewer-gpt`, `reviewer-claude`, and `worker` use `xhigh` thinking.

## [0.34.4] - 2026-08-14

### Changed

- Build cleanup is uniformly best-effort, so a locked staging tree cannot turn a successful concurrent race loss into failure or mask the compiler/publish error that matters.
- `scripts/build.mjs` now separates stranded-tree reaping, compilation, and publication behind named retry/cleanup constants and helpers while preserving the cross-repo build contract.
- `scripts/prepare.mjs` structurally preserves the original build error when the final dev-dependency prune also fails; the prune warns and may leave the dev toolchain for manual cleanup.
- An empty `dist/` is no longer accepted as a concurrent winner; this build retains and retries its staged emit instead.
- Deterministic tests now cover an unreapable strand, failed old-output removal, concurrent-winner discard, empty-directory rejection, vanished staging, and retry-cap exhaustion. The real-process smoke narrows from three twelve-wide rounds to one four-way round while deterministic faults cover each publication branch without destabilizing unrelated process-heavy suites. A publish failure after old-output removal fails loudly and may leave `dist/` absent.

## [0.34.3] - 2026-08-14

### Changed

- `dist/` is now published by retrying this build's own `rename` instead of waiting on another build. A rename failure yields only when `dist/` already exists (an existence check, not an errno check, so platforms that report a different code for rename-onto-existing-directory still behave correctly); otherwise the staging tree is retained and the rename retried, so this build can publish its own output rather than wait on a concurrent winner's scheduling. This replaces the bounded poll shipped in 0.34.2, which could still fail a build whose concurrent winner was descheduled past the poll window.
- Staging-reaper documentation now states its precise guarantee: only pids already gone at probe time are eligible; pid reuse between probe and removal remains inherent to pid-based reaping.
- Swap coverage now includes the deterministic slow-winner regression, and concurrent-storm failures surface the build's stderr instead of only its exit code.

## [0.34.2] - 2026-08-14

### Changed

- `scripts/build.mjs` now reaps `dist.staging.<pid>` directories stranded by dead builds (SIGKILL or crash mid-emit) at the start of every build, using a signal-0 liveness probe so live concurrent builds are never touched. Reaping is best-effort: an unreapable strand warns instead of failing the build.
- The race-loss check now polls briefly for a mid-swap concurrent winner before declaring failure, closing the review-identified window where a losing build could spuriously exit 1 while the winner was between its own `rm` and `rename` (reproduced by the new storm test before the fix).
- `scripts/prepare.mjs` prunes the dev toolchain in a `finally` (even when the build fails) and forwards build output on success, so install-time diagnostics such as the concurrent-swap race-loss warning are no longer swallowed.
- New automated coverage for the staging swap: failed builds preserve the previous `dist/`, successful builds purge stale files, dead-pid staging dirs are reaped while live ones survive, and concurrent builds all succeed.

## [0.34.1] - 2026-08-14

### Changed

- `scripts/build.mjs` now emits into a pid-scoped `dist.staging.<pid>` directory and atomically swaps it into `dist/`. A failed build preserves the previous working dist, concurrent builds cannot clobber each other or swap a partial emit into place, and a build that loses the swap race to a concurrent winner normally exits 0 (the winner's tree is an equivalent fresh emit; a narrow timing window can still surface the loss as a loud failure). `rm(dist)` failures always fail loudly. Ports the build hardening reviewed in pi-cursor-sdk v0.3.0.

## [0.34.0] - 2026-08-13

### Changed

- The Pi extension manifest now loads precompiled `dist/extension/index.js` and `dist/pi-intercom/index.js` instead of transpiling the ~32kloc TypeScript graph at every pi startup. A `prepare` lifecycle script builds `dist/` on install and update, including Pi's `npm install --omit=dev` git-install flow.
- Runtime sibling-module paths (intercom bundled extension, broker, async runner/launcher, local fork start command, and the child `--extension` paths in `pi-args.ts`) now resolve `.ts` vs `.js` from the running module's own extension, so both source and compiled layouts work. The package smoke asserts the compiled child `--extension` paths exist.
- Install-lifecycle hardening: the dependency probe checks `node_modules` paths directly, npm runs through `process.execPath` with no shell, prepare fails closed without `npm_execpath`, and the dev toolchain is pruned back to runtime-only dependencies after install-time builds.

## [0.33.7] - 2026-08-13

### Fixed

- Bound outstanding inbound redelivery to the same 100-message recipient queue limit.

### Changed

- Document that Esc before consume re-delivers steered intercom messages after the turn settles.

## [0.33.6] - 2026-08-13

### Fixed

- Re-deliver inbound intercom steers and follow-ups after the recipient aborts, including a second Esc, so unconsumed peer messages are not dropped.
- Retry detached runner startup when an in-place extension update temporarily removes its runtime dependencies.

## [0.33.5] - 2026-08-11

### Fixed

- Isolate the temp-root cleanup unit test even when run directly, preventing its fake active async run and nested routes from leaking into the shared startup-discovery directory.

## [0.33.4] - 2026-08-11

### Fixed

- Garbage-collect `nested-subagent-events` route directories in startup retention: they accumulated forever, and startup job restore readdir'd the pile once per async run (O(runs × routes)), putting most of startup CPU in `readdir` on a bloated temp root. Routes are removed after the same 7-day window, but stay while writes still land inside them (live nested descendants, foreground roots) or while their root run is active, and operational read failures now fail closed instead of deleting live state.
- Stop the peer-awareness hint from invalidating the provider prompt cache: the hint is now a constant count-free string, pinned for the rest of the session once peers are first seen, so fleet churn (session spawns/exits, subagent children joining the broker) no longer rewrites the system prompt between turns. Pinned turns also skip the per-turn broker list round trip. Measured on 2026-08-10 (13:12-19:12Z) across one fleet: 52 run-boundary full-context hot-cache misses (~$91, upper bound) attributable to the varying count; a further 38 mid-run misses (~$66) were provider-side eviction/routing and are unaffected by this fix.
- Keep composed tool-schema constraints compatible with Fireworks-hosted models without weakening validation for other providers.

## [0.33.3] - 2026-08-09

### Changed

- Sync the bundled Fitch role profiles to the current tuned model, fallback, and thinking defaults while preserving role-specific model diversity and reserving `openai-codex/` routes for fallback billing pools.
- Treat `context-builder`, `reviewer`, and `reviewer-ponytail` as fresh-context-only after their synced routes gained Anthropic primaries or fallbacks; use a fork-eligible role such as `oracle` or `scout` for branched-session work.

## [0.33.2] - 2026-08-08

### Fixed

- Stop children that repeat an identical failed `subagent` call five times within the recent subagent-call window, including rejected nested delegations that previously ran until timeout, without blocking successful repeated calls.

## [0.33.1] - 2026-08-08

### Fixed

- Keep the required `structured_output` tool enabled when a child agent defines an explicit tool allowlist.
- Render multiline doctor and management results as readable, expandable slash-command cards instead of truncating the whole report as one terminal line.
- Tell nested orchestrators when a foreground child call has completed so model-sensitive loops do not relaunch the same successful task.
- Cap integration-test file concurrency so timing-sensitive process and timeout checks stay deterministic on busy developer machines.

## [0.33.0] - 2026-08-08

### Added

- Deliver the eventual grouped result when a foreground child detaches for a blocking supervisor reply and later exits, retain a compact remembered fallback when intercom delivery is unavailable, and keep isolated worktrees alive until detached children finish so their final changes are captured before cleanup.

### Changed

- Align the bundled agent model, fallback, and thinking defaults with the current user profiles: lower `reviewer-gpt` and `reviewer-claude` to high thinking, route `reviewer-security` through Grok first, and move `watcher` to GPT-5.6 Sol at medium thinking.
- Tighten the public tool schema, saved workflow parsing, agent scope handling, and management config validation so malformed or ambiguous requests fail before child launch while preserving acceptance overrides on resume. Unknown tool fields and empty explicit task strings now fail validation instead of being ignored.
- Make the async widget reflow against its live width and Ctrl+O state, keep terminal failures visible, and bound expanded rows more conservatively on short terminals.

### Fixed

- Terminate complete child process groups with guarded SIGKILL escalation, route async interrupts through run-owned control files instead of persisted PIDs, interrupt every active parallel child, and keep a real failure authoritative when fail-fast cancels running static or dynamic parallel siblings.
- Honor custom `chainDir` in detached chains and use the shared chain directory consistently for default async chain reads, outputs, `{chain_dir}`, and progress; resolve top-level parallel reads, outputs, and progress in each task cwd; handle empty dynamic fanout without leaking phantom status rows; create `progress.md` without clobbering concurrent work; and fail runs when requested outputs cannot be saved.
- Preserve Claude Code structured output through native JSON Schema mode, enforce per-criterion acceptance evidence, bound verifier output accumulation, and detect content changes to pre-existing output files.
- Deliver async result events before completion cleanup, enforce `maxOutput` on each delivered child result, snapshot detached foreground returns, keep nested detached runs live until their terminal event, inject acknowledged foreground grouped results back into the active orchestrator before it can continue without the child output, keep periodic fallback scanning available for orphaned completion files after reloads, debounce status writes, clear recovered attention notifications, and harden stale status, nested control, and parallel-group normalization.
- Preserve builtin override precedence and effective last-definition-wins discovery, refuse ambiguous management mutations when duplicate definitions exist in one scope, keep managed JSON chain skill fields round-trippable, accept whitespace after frontmatter delimiters, and surface bounded invalid agent, chain, frontmatter, slash-command, and config diagnostics.
- Harden the bundled intercom broker with stable reconnect identities, private socket/PID/config/atomic files, read-only dual-connect fallback to an owned live legacy socket, bounded replace queues, explicit queue-overload rejection, validated registration and presence fields, reply attachments, and fatal startup error handling. Compose now recovers from incomplete or split bracketed pastes, and slash runs persist their final snapshot without rendering a duplicate result card.
- Clean old user-scoped temp runs at startup, fail foreground and background writes closed when the configured temp root is unsafe, and report worktree cleanup failures instead of silently discarding them.

## [0.32.0] - 2026-08-06

### Added

- New builtin `reviewer-ponytail` agent: reviews a diff for over-engineering and slop, governed by the user-installed `ponytail` skill when present. Findings proposing a cut must name a behavior-preserving replacement; intended functionality always wins over compliance.

### Fixed

- Restore active async runs to the TUI widget after `/reload` and after reopening the originating Pi session, using the existing on-disk status files instead of losing them with the extension's in-memory tracker.

### Changed

- Require Pi 0.84.0 or later, pin development validation to the released 0.84.0 packages, and verify the extension/package APIs against the 0.84.0 docs, implementation, and emitted types while retaining optional wildcard Pi peers for package loading.
- Consume Pi 0.84 child JSON streams through authoritative `message_end` events, including `toolResult` messages, instead of the removed `tool_result_end` compatibility event so mutation tracking and completion guards see finalized tool results.
- Use Pi 0.84's default `pi-ai` type exports, required context methods, and readonly session manager contract instead of compatibility entrypoints, pre-0.84 context fallbacks, and private session persistence internals.
- Preserve provider-qualified Pi 0.84 model identities for acceptance continuation turns, keep the live async smoke agent task-focused across models, and use only public npm registry URLs in the release lockfile.
- Keep bundled workflow prompts as unregistered package examples instead of installing them as slash commands.
- Collapse the background async widget to one line per run. The per-run stats echo, per-agent rows, nested-run aggregates, and the standalone `Ctrl+O` hint line are gone from the collapsed view; the row keeps the live tool of a solo running agent and `Ctrl+O` still expands the full tree. Widget lines are also built two columns narrower in both modes so padded rows stop wrapping into orphan fragments.
- Drop the dead `expanded` parameters and unreachable collapsed branches left in the async widget detail helpers after the one-line collapsed view landed. Rendering is unchanged.

## [0.31.0] - 2026-08-04

### Changed

- Default top-level single, parallel, chain, and slash subagent launches to async execution when `async` is omitted. Child-safe nested calls retain their foreground default so nested evidence returns in the calling child's report. Existing `asyncByDefault: false`, explicit `async: false`, clarify UI, and foreground timeout escapes remain supported.
- Add `--fg` to slash execution commands, show the effective async mode in tool calls, and align parent guidance around ending the turn for automatic completion delivery instead of blocking or polling.

## [0.30.0] - 2026-08-04

### Added

- Added a read-only `watcher` agent for async monitoring. It uses `openai/gpt-5.6-luna:high` with `xai/grok-4.5:medium` fallback, queues the latest non-terminal material change through the deferred supervisor bridge, suppresses unchanged heartbeats, and relies on terminal async completion to wake the parent.

### Changed

- Aligned `contact_supervisor` progress guidance around concise material updates while preserving deferred/coalesced delivery and normal completion handoffs.

## [0.29.2] - 2026-08-04

### Changed

- Route the bundled `reviewer-claude` profile through `anthropic/claude-opus-5`, with Fable and Grok as fallbacks.
- Remove fixed artifact-policy plumbing while preserving the supported behavior: `artifacts: false` disables artifacts; otherwise input, output, and metadata are written, artifact JSONL remains off, and cleanup remains seven days.

### Removed

- Replaced the local `StringEnum` implementation and duplicate thinking-level declarations with TypeBox's native enum and the shared model helper.
- Deleted the unreachable artifact JSONL writer and its isolated tests.

## [0.29.1] - 2026-08-04

### Changed

- Collapse successful `intercom list` results to a session count in the TUI by default while keeping the full list available through the standard tool-expansion keybinding.

### Removed

- Deleted two non-shipped, planning-only refactor documents.
- Removed the legacy result-animation timer cleanup path and its synthetic test; the current renderer never creates that timer.

## [0.29.0] - 2026-08-04

### Changed

- Absorbed the pi-intercom extension, broker, skill, and tests into this package, replacing required two-package pairing with one manifest, install, and update while preserving the existing intercom protocol, config directory, and child wiring.
- Run the bundled broker directly with the package's existing native Node TypeScript baseline, removing the separate `tsx` runtime dependency while mapping the old default broker command to the native path for compatibility.
- Removed Cursor-hosted fallback routes from the seven affected bundled agent profiles while preserving their remaining direct-provider routes.
- Replaced scheduler-sensitive test assertions with contract-based synchronization and removed duplicate helper coverage already exercised by stronger unit tests.
- Surfaced the lightweight reviewer path in tool and skill guidance: omit `acceptance` for review-only tasks, launch independent reviewers as separate async runs so each completion wakes the parent, and end the parent turn instead of polling when no other work remains. Active status output now repeats the no-poll reminder only for runs whose completion will reach the current session.
- Cut intercom bridge guidance over to steer-first live coordination: parent nudges are non-blocking supplemental guidance unless they explicitly replace the child task, generated status/attention hints label nudge as preferred and ask as a blocking-only exception, child decisions/interviews use steered blocking asks only when the ephemeral process must stay alive, and progress updates remain intentionally deferred/coalesced.
- Acceptance reports now require fenced `acceptance-report` JSON; the undocumented unfenced `ACCEPTANCE_REPORT:` compatibility marker is no longer parsed or stripped.
- Removed unused exported type fields from `ControlEvent`, `AcceptanceLedger`, and `SubagentLiveIntercomHealth`.
- Added additive `managementControl` details to status and control responses with normalized lifecycle state, supported capabilities, exact next-action targets, and explicit revival mapping.
- Updated the local Pi development baseline and compatibility audit for Pi 0.80.9; subagent runs use Pi extension contexts rather than the removed SDK `authStorage`/`modelRegistry` session options.
- Added Pi's opt-in `max` thinking level to model filtering and the clarify selector while keeping `xhigh` and `max` distinct.
- Reject forked context before launch when an affected agent's effective primary or fallback model uses the `anthropic/` provider; explicit context/model overrides cannot bypass the restriction, while other providers keep normal agent context configuration.
- Raised the default subagent no-activity needs-attention threshold from 1 minute to 10 minutes so long test/build commands do not trigger early nudge reminders.
- Added `subagent({ action: "nudge" })` as a first-class live child nudge that routes through `pi-intercom` with `delivery:"steer"` when the child is registered, and updated status/control hints to show both the subagent nudge and direct blocking intercom ask paths.
- Control nudge hints now use live intercom steering because they request a child reply and should reach active children promptly.
- Kept the package private with no legacy `npx` installer, made GitHub `pi install` the canonical install/refresh workflow, and retained local path installs for development.
- Bundled the 14 pi-fitch-kit agent profiles as defaults, retained the extension's lightweight `delegate`, and removed pi-fitch-kit from the canonical local validation gate.
- Added a per-suite local watchdog to `scripts/run-tests.mjs`, with timeout diagnostics and `PI_TEST_TIMEOUT_MS` / `--timeout-ms` overrides for slow debug runs.
- Added an opt-in `npm run smoke:real-pi` command that installs this checkout in an isolated temporary Pi home, loads both bundled extension entries, and verifies `pi list`; live model subagent prompts remain gated behind `-- --llm`.
- Updated the local Pi development baseline to `@earendil-works/*` `0.79.0` while keeping Pi runtime packages as optional wildcard peers so 0.79.0 is a suggested floor, not a hard requirement.
- Use Pi 0.78.1 `ctx.mode` when available to restrict terminal-only widget, raw input, and tool-expansion behavior to TUI mode while preserving a `ctx.hasUI` fallback for older compatible Pi installs.
- Ignore the whole project-local `.pi/` tree so semantic caches and other agent state do not appear as publishable package artifacts.
- Added dev-only dependency overrides for current transitive `brace-expansion` and `ws` advisories without changing runtime package dependencies.
- Declared Pi runtime packages (`@earendil-works/pi-*`) as optional wildcard peers so npm peer ranges do not block future Pi releases; TypeBox stays a direct dependency because the detached async runner resolves it from this package.
- Added explicit `subagent` tool prompt snippet/guidelines so Pi 0.77+ tool metadata attribution has concise delegation guidance separate from the full schema description.
- Use native TypeScript stripping on the Pi 0.80.6 Node >=22.19 baseline for tests and detached async runners, removing the direct Jiti dependency.
- Run local test scripts through a small wrapper that clears inherited `PI_SUBAGENT_*` runtime variables before starting the Node test runner.

### Fixed

- Accept either response order in the live async smoke while still requiring the launch confirmation, exact async run ID, and an exact child completion line.
- Clear inherited `PI_SUBAGENT_*` child metadata from isolated install and real-Pi smokes so running validation from a subagent still loads the top-level subagent extension and doctor command.
- Preserve the user's Ctrl+O tool-output expansion setting when subagent tools and slash commands run instead of forcing it collapsed.
- Keep detached async runners loadable after Pi refreshes a git-installed package with development dependencies omitted: subagent schemas now use the existing TypeBox runtime directly, and the package smoke reproduces a packed production install.
- Treat Codex-style `usage limit` errors as retryable model failures so configured `fallbackModels` advance immediately, and keep them out of same-model transport recovery loops.
- Preserve the full explicit acceptance contract across completed, timed-out, and failed run revival, including verification commands after self-review exhaustion; a resume-supplied acceptance contract explicitly overrides the inherited contract.
- Keep async completion-guard notices visible while leaving the matching completion result as the single automatic parent wakeup, avoiding duplicate triggered turns for one terminal child result.
- Keep failed sibling results visible when top-level, static-chain, or dynamic-chain parallel work detaches for supervisor coordination.
- Prefer the supervisor's exact connected `pi-intercom` broker ID for child escalation metadata, with immediate safe fallback to the existing session-derived target.
- Preserve detached runner stderr in each async run directory and include it in stale-run failures so bootstrap errors remain actionable.
- Install TypeBox as a production dependency so detached async runners can load `typebox/compile` instead of exiting before creating child status or session files.
- Removed the unsupported public `acceptance.review` gate and reject legacy uses during preflight, preventing completed, verified workers from being marked failed for an automatic reviewer result the runtime never creates; independent review remains a separate parent-controlled run.
- Pass Claude Code child prompts before the variadic `--tools` option so current Claude Code releases do not consume the prompt as another tool name.
- Removed active-long-running control notices and their thresholds; control notifications now only fire for needs-attention states.
- Return the last non-empty text part from the latest assistant message so multi-part assistant outputs prefer the final answer over progress text.
- Keep path-resolution tests hermetic by using a temporary fake home and Pi agent directory instead of touching the real `~/.agents` tree.
- Updated per-agent context documentation to describe per-agent behavior rather than whole-invocation fork promotion.
- Retry the same model once for foreground and async subagents after recoverable child transport failures such as WebSocket/stream/socket timeouts or SIGTERM-style provider exits, before falling back to alternate models.
- Default child Pi 0.79+ project-trust handling to `--approve` for subagent runs so trusted parent sessions do not lose project-local inputs in non-interactive child processes; explicit parent/configured `--no-approve` remains honored.
- Treat normal `output` files as runtime-owned handoff scratch: capture their contents into the parent result, then remove the file so `review.md`, `context.md`, and similar subagent outputs do not pollute the working tree.

## [0.28.0] - 2026-06-03

### Added

- Added foreground-only `timeoutMs`/`maxRuntimeMs` for single, parallel, and chain subagent runs. Timed-out children are soft-interrupted, keep completed sibling/prior results, and return `timedOut: true` with a stable timeout message.
- Added per-agent `maxExecutionTimeMs` and `maxTokens` resource limits. Foreground and async children stop with a clear `resourceLimitExceeded` result when the configured runtime or observed token budget is reached.

### Changed

- Strengthened tool and skill guidance so writer subagents launched from plans, specs, issues, or broad fixes proactively use structured `acceptance` instead of burying validation requirements only in task prose.

### Fixed

- Removed a provider-unfriendly required-only subschema from the public `acceptance` tool schema so Kimi models served through OpenCode Go can load the `subagent` tool, while keeping runtime validation for empty acceptance contracts.
- Clarified acceptance-report prompts so required evidence like `diff-summary` must be copied into structured JSON fields such as `diffSummary`, not only described in visible prose.

## [0.27.0] - 2026-05-30

### Changed

- Reworked public acceptance config to be object-only and evidence-driven, removing public `level`/disable shorthands. Explicit acceptance now triggers a same-session self-review/repair finalization loop, with `maxFinalizationTurns` controlling the cap.
- Documented goal-style acceptance guidance so `/goal`, “active goal”, and “work until evidence says done” requests map to run-scoped `acceptance` contracts.
- Refined acceptance finalization prompts and status output to emphasize evidence, blockers, stop rules, and finalization progress such as `completed after 1/3 turns`.

### Fixed

- Treat explicit acceptance as the completion contract for acceptance-enabled runs, avoiding implementation completion-guard false positives when the visible output is only an `acceptance-report` or a finalization self-review turn does not need a repair edit.

## [0.26.0] - 2026-05-29

### Added

- Added first-wave acceptance gates with optional public `acceptance` config, inferred effective policies, structured child reports, provenance ledgers, checked evidence gates, explicit runtime verification commands, async/status persistence, and saved `.chain.json` validation.
- Added chain step metadata (`phase`, `label`), named outputs (`as` with `{outputs.name}`), workflow graph snapshots, and strict `outputSchema` structured-output contracts across foreground and async chain execution.
- Added dynamic chain fanout with `expand`/single-template `parallel`/`collect`, structured named-output sources, bounded item expansion, collected result outputs, async status graph persistence, and saved `.chain.json` support.

### Fixed

- Fixed dynamic fanout acceptance blockers around real `structured_output` tool validation, malformed dynamic-like chain rejection, async dynamic failure status/details, dynamic child intercom target indexing, and saved `.chain.json` management diagnostics.
- Fixed acceptance-gate semantics so reviewed status requires an independent reviewer result, required criteria must be reported as satisfied, only fenced `acceptance-report` blocks satisfy attestation, malformed reports preserve parse errors, `{ level: "none", reason }` disables inferred gates, and zero-child dynamic aggregates no longer fabricate evidence.

## [0.25.0] - 2026-05-21

### Added

- Allow child agents whose resolved builtin tools explicitly include `subagent` to run child-safe nested fanout, with parent-visible nested status trees and nested `status`/`interrupt`/`resume` by id.

### Fixed

- Preserve compact nested child summaries in grouped result/intercom payloads and async completion metadata before ordinary result files are processed and deleted.
- Keep async result files retryable when nested registry enrichment temporarily fails, instead of marking them seen before a successful delivery pass.
- Require an explicit id for child-safe nested `status` when no local foreground run is active, preventing fanout children from listing unrelated top-level async runs.
- Keep fanout child control inbox polling alive across transient filesystem errors, and retain control requests for retry when control-result writes fail.
- Share nested path/env sanitization between child launch arguments and nested event projection.

## [0.24.4] - 2026-05-20

### Fixed

- Treat provider-coerced single-run `output: "false"` the same as boolean `false`, preventing literal `false` output files in foreground and async runs.
- Include selected direct MCP tool names in explicit child `--tools` allowlists when metadata cache/config resolution is available.
- Honor `PI_CODING_AGENT_DIR` for runtime config, agent/chain/settings discovery, skills, run history, artifact cleanup, and intercom defaults.
- Hide nested child Pi process windows on Windows for both foreground and background subagent runs.
- Avoid completion-guard false positives for declared read-only agents, and add `completionGuard: false` for bash-enabled non-implementation agents that should not be required to edit files.
- Skip empty or whitespace-only assistant text parts when selecting subagent final output, so later meaningful text in the same or earlier assistant message is not masked.
- Declare `@earendil-works/pi-tui` as a runtime dependency so packaged installs can load the extension without relying on dev dependencies or optional peers.
- Treat recovered intermediate child tool/provider errors as successful when a later clean final assistant response is emitted, preventing false failed subagent results.
- Use progress-driven spinner frames in subagent result rows and async widgets, avoiding timer-driven off-screen redraw flicker in small terminals.

## [0.24.3] - 2026-05-14

### Added

- Show provider-free model and thinking labels in async subagent widgets and status views.
- Added a packaged `/review-loop` prompt for parent-controlled worker, fresh-reviewer, and fix-worker cycles that can run as an initial async chain or as follow-up subagent runs after async worker completions, stopping when reviewers find no fixes worth doing now or the review-round cap is reached.

### Fixed

- Let `async: true` chain tool calls run in the background when `clarify` is omitted, and avoid showing the async badge for explicit foreground clarify runs.

## [0.24.2] - 2026-05-10

### Fixed

- Show the `Ctrl+O` live-detail affordance for running single async subagent widgets when step details are available, while keeping the generic activity fallback before step status arrives.

## [0.24.1] - 2026-05-10

### Changed

- Migrated Pi package imports and package metadata to the `@earendil-works/*` scope, switched async TypeScript execution discovery to Pi's `jiti`, and hardened forked-session creation to use the public `SessionManager.open()` path.

## [0.24.0] - 2026-05-03

### Changed

- Consolidated async step activity and parallel-outcome formatting used by widgets and `subagent({ action: "status" })` output.
- Updated `/parallel-review` and `/parallel-cleanup` to end review synthesis with numbered follow-up choices, plus an `autofix` mode for automatically applying fixes worth doing now.
- Include async run output paths in `subagent({ action: "status" })` output so the remaining inspection path covers the logs previously surfaced by the removed overlay.

### Removed

- Removed the unnecessary `/agents` manager overlay, its `Ctrl+Shift+A` shortcut, and the `agentManager.newShortcut` setting to cut unnecessary UI surface area; agent and chain management remains available through tool actions, settings, and markdown files.
- Removed persistent save actions from the chain clarify UI: `S` no longer writes runtime overrides back to agent frontmatter, and `W` no longer saves `.chain.md` files. Clarify now only edits the imminent run.
- Removed the `/subagents-status` read-only overlay and its slash command; async runs remain inspectable through `subagent({ action: "status" })`, completion notifications, logs, and the async widget.
- Removed the standalone `src/tui/text-editor.ts`; chain clarify now keeps its small runtime editor logic local to the only remaining consumer.

## [0.23.1] - 2026-05-02

### Added

- Persist async per-child session metadata and remember recent foreground child session metadata so `resume` can revive multi-child async runs and foreground children by index.

### Fixed

- Keep foreground children alive when they call `contact_supervisor` for a blocking decision by treating it as intercom coordination during parent detach, matching the generic `intercom` handoff path.
- Pause foreground parallel and chain flows when a child detaches for intercom coordination instead of counting the child as a successful completed result and continuing the workflow, and suppress grouped completion receipts for detached chains.
- Tighten resume/revive safety by rejecting pending async children, detached foreground children that may still be live, ambiguous foreground/async id prefixes, and exact invalid resume matches that would otherwise be masked by a prefix match in the other namespace.
- Preserve child session metadata in stale-run repaired results and avoid advertising revive from top-level-only or missing child session files.
- Stop builtin `reviewer` runs from writing progress by default, clarify that review-only/no-edit instructions win over progress-writing or artifact-writing instructions, and suppress automatic progress injection for explicit no-edit tasks even when chain templates use `{task}`.
- Treat parsed provider errors as failed foreground and async subagent attempts even when the child process exits successfully, and baseline saved output files per fallback attempt.
- Preserve output-file read and inspect errors instead of silently overwriting or falling back when a changed saved-output path cannot be read.
- Show each active async widget row's lifecycle status (`running`, `complete`, `failed`, or `paused`) alongside activity and usage stats.
- Start new direct, slash, prompt-template, foreground, and async subagent launches in compact view while keeping `Ctrl+O` available for live detail.
- Label top-level async parallel completion notifications as parallel runs instead of leaking the internal chain-shaped runner plan.

## [0.23.0] - 2026-05-02

### Fixed

- Detect `pi-intercom` when installed through the documented `pi install npm:pi-intercom` package flow, instead of only checking the legacy local extension path.

### Changed

- Store and discover saved chain workflows from dedicated chain directories: user chains in `~/.pi/agent/chains/**/*.chain.md` and project chains in `.pi/chains/**/*.chain.md`.
- Retry foreground subagent fallback models when Pi reports a retryable provider error, such as 429/quota, even if the child process exits successfully.
- Align single-run async subagent widgets and `/subagents-status` rendering with foreground subagent result styling for parallel, chain, and grouped chain runs, including inline live detail when tool output expansion is enabled, while keeping multi-job async widgets compact.
- Render async subagent widgets through an adaptive component so active parallel agent rows fit without Pi's fixed string-widget truncation marker.
- Tell parent agents that async runs are detached and they should end the turn instead of running sleep/poll loops when no independent work remains.

## [0.22.0] - 2026-05-02

### Added

- Added child-only supervisor contact support for delegated subagents through `contact_supervisor`, with `need_decision` for blocking supervisor replies and `progress_update` for concise non-blocking updates.
- Pass supervisor intercom metadata into foreground, chain, parallel, and background child runs so the child-facing pi-intercom tool can resolve the delegating session automatically.

### Changed

- Builtin agents now inherit the user's configured default model instead of pinning `openai-codex/gpt-5.5`; use builtin overrides to pin a model for a role.
- Hide unsupported thinking levels in subagent clarify and agent-manager pickers when Pi exposes per-model thinking metadata.
- Updated builtin agent prompts, README, and bundled skill docs to prefer `contact_supervisor` for blocked decisions and avoid child-side routine completion handoffs.
- Teach reviewer agents that repo-local `progress.md` files are intentional scratch files that should remain untracked and covered by `.gitignore`.

### Fixed

- Added regression coverage for supervisor metadata propagation into child process environments.

## [0.21.5] - 2026-05-02

### Fixed

- Show top-level async parallel runs as `parallel` instead of `chain`, with foreground-style running/done wording in widgets and status output, and group running async chain detail by chain step.
- Scoped `/subagents-status` to async runs launched from the current pi session instead of showing prior or unrelated sessions.
- Declared the Pi TUI package as a direct dev dependency and added a manifest guard so CI installs do not rely on transitive optional peer dependencies for tests.
- Made prompt-runtime extension path assertions portable on Windows.

## [0.21.4] - 2026-05-01

### Added

- Added explicit frontmatter `package` identifiers for agents and saved chains, registering runtime names like `code-analysis.scout` while preserving separate `name` and `package` fields on save.
- Added recursive subdirectory discovery for user and project agent and chain definitions.
- Added `outputMode: "inline" | "file-only"` for saved subagent outputs. `inline` remains the default, while `file-only` returns a concise saved-file reference instead of injecting full saved output back into the parent context.

### Fixed

- Marked Pi runtime peer dependencies as optional so npm package installs do not auto-install duplicate Pi packages or emit unrelated transitive dependency warnings.

## [0.21.3] - 2026-04-30

### Fixed

- Debounce foreground `needs_attention` notices, make them non-triggering, and cancel them when the run finishes so stale chain-step alerts do not launch parent turns after completion.

## [0.21.2] - 2026-04-30

### Added

- Added a packaged `/parallel-context-build` prompt for parallel `context-builder` handoff passes.
- Added a packaged `/parallel-handoff-plan` prompt for external-reference research plus local `context-builder` passes that produce an implementation handoff meta-prompt.

### Changed

- Strengthened `context-builder` guidance so handoffs require reading all relevant files and doing needed tool-available research before summarizing.
- Expanded the bundled `pi-subagents` skill with tool-level recipes for the packaged prompt workflows, including context-build and handoff-plan patterns that parent agents can apply without slash commands.
- Updated `README.md` to explain the bundled `pi-subagents` skill, what it covers, and how it helps the orchestrating agent.

### Fixed

- Make active-long-running notices time-based by default, with turn and token thresholds available only as explicit opt-in budget guards.
- Stop async status listing from inventing `needs_attention` with default thresholds when the runner has not persisted a control state.
- Treat string `"false"` output settings as disabled output so parallel reviewers do not collide on a `/false` output path, including chain-parallel agent defaults.
- Wrap long `/subagents-status` detail output/event lines instead of truncating them with ellipses.
- Treat cleanup after a clean terminal assistant stop as success even when the final assistant text is empty, using a short grace period before terminating lingering child processes without surfacing scary final-drain warnings.
- Express flexible tool schema fields as `anyOf` unions without parent-level `type` arrays, avoiding schema shapes rejected by strict providers such as Moonshot/opencode-go.

## [0.21.1] - 2026-04-30

### Changed

- Changed the `/agents` new-agent shortcut from `Alt+N` to `Shift+Ctrl+N`, and added `agentManager.newShortcut` config for overriding it.

### Fixed

- Fall back to polling async result files when native result watching is unavailable due to `EMFILE` or `ENOSPC`.
- Treat forced final-drain termination after a valid final assistant output as cleanup success instead of failing the subagent run.
- Hide disabled builtin agents from `subagent({ action: "list" })` output so agent-facing choices match executable runtime discovery.
- Resolve intercom bridge default paths at runtime so tests and isolated environments that change `HOME` use the correct `pi-intercom` location.
- Made the tool-description source check tolerant of Windows line endings.

## [0.21.0] - 2026-04-29

### Changed

- Document the recommended parent-agent workflow as `clarify → planner → worker → fresh reviewers → worker` in the docs and bundled skill.
- Packaged `planner`, `worker`, and `oracle` now default to forked session context when the launch omits `context`; explicit `context: "fresh"` still overrides the agent default.
- Expanded builtin subagent guidance so agents with a safe pi-intercom target can hand results back with blocking `intercom ask`, documented the self-orchestrated clarify → plan → implement → review workflow, and added GPT-5.5-oriented subagent prompt guidance to the bundled skill and `context-builder`.

### Fixed

- Prevent child subagents from receiving parent orchestration tooling/history, and inject boundary instructions that forbid sub-delegation and pseudo tool calls.
- Added active-long-running and repeated mutating-tool failure notices so supervised/forked workers cannot burn turns silently while still appearing healthy.
- Fixed task editor wrapping so wide characters cannot push text past the right border.
- Mark implementation subagents as failed when they complete without any file mutation attempt.
- Applied the same no-mutation completion guard to async/background runner paths.
- Split terminal no-mutation guard notices from live idle notices so completed failures do not suggest status or interrupt commands.
- Clarified worker/intercom bridge instructions so blocked decisions use `intercom ask` and stay alive for the reply instead of completing with a question.
- Labeled the Agents widget as async/background work so running detached agents are easier to identify.
- Reworked parallel progress wording so parallel runs show running/done agent counts (and chain parallel groups show `step X/Y · parallel group` with agent fractions) instead of serial `step X/Y` counters.
- Expanded `/parallel-cleanup` guidance to flag redundant wrapper tests when one focused regression is enough.
- Fixed flexible schema validation for `reads` and `skill` overrides so `reads: false`, `skill: "review"`, and `skill: false` no longer trigger `element.reads.every is not a function` (issue #124).
- Hardened slash-result and async-widget animation timers so stale extension contexts after `/new` or reload stop their timers instead of crashing on `ctx.ui` access (issue #122).

## [0.20.1] - 2026-04-27

### Fixed

- Made the packaged `/parallel-cleanup` prompt self-contained instead of referencing local-only cleanup skills.

## [0.20.0] - 2026-04-27

### Added

- Added a packaged `/parallel-cleanup` prompt for focused cleanup review passes.

### Changed

- Consolidated the `oracle-executor` role into `worker`: `worker` now uses `openai-codex/gpt-5.3-codex` with high thinking and stricter approved-direction guardrails, while `researcher` and `context-builder` now use medium thinking.
- Updated the bundled `scout` agent model/thinking defaults.
- Hard-cut over grouped intercom bridge result delivery: with the bridge active, parent-side `pi-subagents` emits one grouped `subagent:result-intercom` message per foreground parent run (single, top-level parallel, or chain) and one per completed async result file. Acknowledged foreground delivery returns a compact receipt instead of duplicating full output in the normal tool result; unacknowledged delivery preserves the normal full output. Grouped messages include child intercom targets and full child summaries.

### Fixed

- Fixed status and manager row rendering so multiline or tabbed content cannot overflow table rows.

### Removed

- Removed the bundled `oracle-executor` agent and `/oracle-executor` prompt template in favor of using `worker` for approved oracle handoffs.

## [0.19.3] - 2026-04-27

### Changed

- Updated the packaged `/parallel-review` prompt so reviewer angles are generated dynamically from the user's intent, plan, implemented code, and current diff, with the listed angles framed as examples rather than fixed defaults.

## [0.19.2] - 2026-04-27

### Added

- Added packaged prompt templates for common subagent workflows: `/parallel-research`, `/gather-context-and-clarify`, and `/oracle-executor`.

### Changed

- Tightened the packaged `/parallel-review` prompt so fresh-context reviewers get distinct angles and return evidence-backed findings.
- Refreshed the packaged `pi-subagents` skill with doctor diagnostics, saved-chain launches, prompt shortcuts, builtin overrides, intercom bridge guidance, fresh-context review defaults, and parallel task behavior.
- Reworked the README around plain-language usage, good first prompts, packaged prompt shortcuts, builtin agent guidance, intercom setup, model overrides, and optional reference material.

## [0.19.1] - 2026-04-26

### Added

- Added `subagent({ action: "doctor" })` and `/subagents-doctor` for read-only subagent environment diagnostics.
- Added `/run-chain` to launch saved `.chain.md` workflows directly from slash commands with completion, shared task input, and `--bg`/`--fork` support.

## [0.19.0] - 2026-04-26

### Added

- Added top-level parallel task support for per-task `output`, `reads`, and `progress`, including `/parallel` inline forwarding and async preservation.
- Added `/agents` launch toggles for forked context, background execution, and worktree-isolated parallel runs.
- Added a read-only detail view to `/subagents-status` for inspecting selected async runs, including recent events, output tails, and useful run paths.
- Added a packaged `/parallel-review` prompt template for launching fresh-context adversarial review subagents.

### Fixed

- Parallel and chain child runs now detach cleanly when a child uses intercom, preventing incoming handoff messages from aborting the parent foreground run.

## [0.18.1] - 2026-04-25

### Changed

- Restyled live subagent rendering, async widgets, and background completion notifications with compact Claude-style visual grammar while preserving existing observability paths.
- Parallel subagent result rendering now labels parallel workers as `Agent N` instead of `Step N`, while chain rendering keeps step terminology.

### Fixed

- `/run` and single-agent tool calls now allow self-contained agents to run without a task string.
- The `subagent` tool description no longer advertises hardcoded builtin agent names and management list output now separates disabled builtins from executable agents.
- Flexible `subagent` tool schema fields now include explicit JSON Schema types so llama.cpp and local OpenAI-compatible providers accept them.
- Settings package sources now resolve explicit `git:` and `npm:` entries from project and user package caches.
- Slash-command subagent results are now export-friendly, including completed output and child session paths in visible export content.

## [0.18.0] - 2026-04-23

### Added

- Added subagent control notifications so `needs_attention` signals push structured parent events, persist async control events to `events.jsonl`, show visible transcript notices for the user and parent agent, include proactive `nudge`/`status`/`interrupt` commands when a child appears blocked, and show each visible notice at most once per child run and attention state.
- Added stable child intercom session names for controlled subagents so needs-attention pings can tell the orchestrator which agent needs attention and how to message it when intercom is available.

### Changed

- Replaced the unreleased `starting`/`active`/`quiet`/`stalled`/`paused` activity labels with factual activity reporting and a single `needs_attention` control signal, keeping `paused` as lifecycle state only.
- Added `subagent({ action: "status", id })` and `subagent({ action: "status" })` as the control-surface status checks, replacing the separate `subagent_status(...)` tool.
- Adjusted bundled agent defaults: most builtins now use `openai-codex/gpt-5.5`, while `scout` uses `openai-codex/gpt-5.4-mini`.
- Removed the incomplete e2e suite and stale `@marcfargas/pi-test-harness` dev dependency; `test:all` now runs the maintained unit and integration suites.

### Fixed

- Paused async runs now render `Background task paused` notifications instead of failed/completed copy, including after extension reloads with stale legacy listeners still present.
- Async status output no longer shows stale activity-age lines for paused or completed runs.

## [0.17.5] - 2026-04-23

### Added

- Added subagent control activity state for foreground and async runs, including `starting`/`active`/`quiet`/`stalled`/`paused` tracking, compact stalled/recovered/paused control events, and an in-tool `action: "interrupt"` soft interrupt that pauses the current child turn without adding another top-level tool.

### Changed

- Updated bundled agents to use `openai-codex/gpt-5.5` defaults, with `scout` on `openai-codex/gpt-5.5-mini` and `oracle-executor` on `openai-codex/gpt-5.5:xhigh`.

### Fixed

- Async/background status token reporting now falls back to in-memory model-attempt usage when detached runs do not produce session `.jsonl` files, which also preserves token totals across model fallback retries.
- Non-Windows subagent launches now use plain `pi` again instead of reusing the current CLI script path, avoiding runs that get confused by installed `dist/cli.js` entrypoints.

## [0.17.4] - 2026-04-22

### Added

- Bundled a `pi-subagents` skill that teaches agents how to use builtin subagents, slash-command vs tool workflows, management-mode agent creation/editing, fork/intercom coordination, clarify mode, worktrees, async status inspection, and chain templating.

### Changed

- Tightened the builtin `oracle` prompt so intercom-enabled forked reviews now prefer concise conversational handoffs during the review and send a short final recommendation via `pi-intercom` before returning the full structured result.
- Tightened `oracle-executor` so it explicitly frames itself as the single writer thread and escalates gaps in the approved direction instead of silently patching around them.

## [0.17.3] - 2026-04-22

### Added

- Added builtin `oracle` and `oracle-executor` agents for the `main -> oracle -> main decision -> oracle-executor` workflow, plus README guidance for invoking the oracle pair with forked context.

### Fixed

- Migrated extension tool schemas from `@sinclair/typebox` to `typebox` 1.x so packaged installs follow Pi's current extension runtime contract.

### Changed

- Moved TypeBox from `peerDependencies` to a real `dependencies` entry so `pi install` production installs keep the schema package available at runtime.

## [0.17.2] - 2026-04-21

### Added

- Added `forceTopLevelAsync` so depth-0 delegated runs can be forced into background mode with `clarify: false`, while nested runs keep their existing behavior.

### Fixed

- Background completion notifications now render `(no output)` instead of a blank body when a completion summary is empty or whitespace-only.
- Async status and token reporting now rerender more reliably when cleanup state changes, read token usage from `message.usage`, and prefer the newest session file when multiple async session files exist.
- Async/background startup now fails fast for invalid resolved `cwd` values and spawn failures instead of reporting false launch success.
- Sync and async runner paths now drain stuck child processes in bounded time, covering both post-exit stdio holders and children that emit a final message but never exit.

## [0.17.1] - 2026-04-20

### Added

- Foreground subagent runs now make deeper live detail easier to discover. Running cards show an explicit `Ctrl+O` hint, lightweight live-state signals like recent activity, current-tool durations, and artifact output paths when available. Common array-heavy tool previews such as `web_search.queries` and `fetch_content.urls` are now summarized more clearly instead of collapsing into opaque fallback text.

### Changed

- Forked delegated runs now use stronger prompt-side guidance for `pi-intercom` coordination instead of runtime policing. The default fork preamble and intercom bridge instructions now explicitly treat inherited fork history as reference-only context, tell children not to continue the parent conversation in normal assistant text, and steer supervisor questions or handoffs through `intercom` when needed.
- Documented an opt-in custom agent pattern for forked chat-back workflows so users can make that coordination contract explicit without changing builtin agents.
- Slash-run status text and `/subagents-status` summary output now use the same more explicit observability language, including clearer live-detail hints and surfaced output/session paths in the async status overlay.
- Builtin agent defaults now prefer `openai-codex` models for `planner`, `scout`, `researcher`, `context-builder`, and `worker`.

### Fixed

- Removed the short-lived foreground intercom enforcement/retry layer from delegated fork runs. Coordination behavior is now shaped by prompt and agent design only, avoiding hidden retries, heuristic output inspection, and failure paths based on guessed intent.

## [0.17.0] - 2026-04-16

### Added

- Builtin agents can now be disabled through `subagents.agentOverrides.<name>.disabled` or the bulk `subagents.disableBuiltins` setting, with `/agents` keeping disabled builtins visible so they can be re-enabled from the manager. This builds on PR `#81`. Thanks @danielcherubini.

### Fixed

- Builtin disable precedence is now coherent across user and project settings: project overrides beat user overrides, project bulk disable beats user re-enable attempts, and same-scope per-agent overrides can opt an agent out of bulk disable.
- `/agents` now blocks launching disabled builtins, shows their disabled state in list/detail views and management output, and avoids exposing the builtin-only `disabled` field when editing normal user/project agents.
- Multi-agent chain launches from `/agents` now collect a task before dispatching instead of emitting an empty task, and settings read failures now surface as read errors instead of being mislabeled as parse failures.

## [0.16.1] - 2026-04-16

### Changed

- Parallel subagent startup no longer applies any worker-start stagger in `mapConcurrent()`. `pi-subagents` now relies on Pi core's settings/auth lock retry behavior instead of carrying its own startup-delay workaround.

## [0.16.0] - 2026-04-16

### Added

- Top-level parallel `tasks` mode now supports a per-call `concurrency` override, matching the existing chain parallel-step concurrency control. This ships part of issue `#91`. Thanks @Gabrielgvl.

### Changed

- Top-level parallel defaults and limits can now be configured through `~/.pi/agent/extensions/subagent/config.json` under `parallel.maxTasks` and `parallel.concurrency`, while keeping the existing defaults of 8 tasks and concurrency 4 when unset. This completes issue `#91`. Thanks @Gabrielgvl.

### Fixed

- `context: "fork"` sync runs now create child sessions from a throwaway session-manager instance opened on the persisted parent session file, instead of mutating the live parent session manager. This keeps the parent session writing to its own file so the matching `toolResult(subagent)` no longer lands in a descendant session by accident. This fixes issue `#87`. Thanks @asmisha.
- Project agent and chain discovery now reads both `.agents/` and `.pi/agents/`, while preferring `.pi/agents/` when both locations define the same parsed name and keeping manager writes on the `.pi/agents/` path. This fixes issue `#88`. Thanks @desek.
- Ctrl+O expanded subagent results now actually show expanded content. Previously the `expanded` flag was received but ignored, so task text and tool-call args were identically truncated in both views. Now expanded mode shows the full task and longer (but still bounded) tool-call previews. Additionally, tool calls are no longer lost after foreground compaction: compact display summaries are preserved and shown in expanded view even after `messages` are stripped. This addresses issue `#90`. Thanks @asagajda.

## [0.15.0] - 2026-04-16

### Added

- Added `systemPromptMode` so subagents can replace Pi's base prompt with `--system-prompt` instead of always appending with `--append-system-prompt`, shipping the core of issue `#85` from @isvlasov.
- Added `inheritProjectContext` and `inheritSkills` so child runs can keep or strip inherited project instruction files (`AGENTS.md`, `CLAUDE.md`, etc.) and Pi's discovered skills block.

### Changed

- Builtin subagents now default to `systemPromptMode: replace`, with builtin `delegate` staying on `append`.
- Builtin agents now inherit project-level instruction files by default unless the user overrides them.
- Builtin agent prompts were rewritten for the new prompt-assembly model, and builtin `reviewer` / `context-builder` tool lists now match their documented behaviors. This rounds out the prompt-assembly work merged in PR `#92`, which closed issue `#85`. Thanks @isvlasov.

### Fixed

- Cross-platform tests now avoid machine-specific Pi install paths, align homedir-sensitive settings discovery on Windows CI, and use deterministic async config-write failure fixtures.
- Request-level `cwd` handling is now consistent across management and execution paths. `subagent` requests that target a worktree or nested checkout now resolve project agents, project settings, and builtin agent overrides from the requested `cwd` instead of accidentally inheriting the parent session's repo. This fixes issue `#83`. Thanks @hakin19 for the report.
- Relative child `cwd` values now resolve from the already-selected request/shared `cwd` across sync runs, async/background runs, chain steps, and top-level parallel tasks. This fixes cases where values like `packages/app` were interpreted from the wrong base directory, which could break skill lookup, output paths, and child process spawning.
- Worktree parallel-mode validation now compares task-level `cwd` overrides after relative-path resolution, so equivalent paths like `.` no longer trigger false conflict errors against the shared worktree base.
- Internal TypeScript source imports in the touched runtime paths now consistently use `.ts` local specifiers, matching the repo's direct TypeScript runtime loading conventions and reducing drift between adjacent modules.

## [0.14.1] - 2026-04-14

### Fixed

- Completed foreground subagent results now return compact payloads instead of inlining full raw message histories and per-result progress objects, preventing long tool-heavy sync runs from overwhelming the parent agent return path.
- Prompt-template delegation now rebuilds minimal assistant messages from compact foreground results when raw message arrays are intentionally omitted.
- UI/status wording now uses plain text labels instead of glyph-heavy markers across foreground rendering, parallel summaries, save-result receipts, installer output, agent manager views, clarify screens, and the corresponding README/CHANGELOG examples.
- Added a realistic foreground integration repro for issue `#80` and cleaned up the touched tests to remove the remaining blunt `as any` fixture casts.

## [0.14.0] - 2026-04-14

### Added

- Builtin agents can now be customized through settings-backed field overrides in `~/.pi/agent/settings.json` and `.pi/settings.json` under `subagents.agentOverrides`, with `/agents` exposing a create/edit override flow instead of forcing full-file copies for model/thinking/tool/prompt tweaks.

### Fixed

- Shared temp paths are now scoped under a user-specific temp root across async result storage, async run state, chain directories, artifact fallback storage, and detached async config files, avoiding cross-user collisions on shared machines while still handling arbitrary-UID/container environments where `os.userInfo()` can throw.
- Async/background runs now launch child `pi` processes in JSON mode, stream child events into `events.jsonl` with step metadata while the run is active, keep `output-<n>.log` live with human-readable child output, and document that `subagent-log-<id>.md` is a completion artifact.
- Bare model IDs now prefer the active parent-session provider when that provider actually exposes the model, across sync, chain, parallel, async, and clarify flows. Ambiguous bare IDs still fall back to conservative resolution.
- Skill resolution now includes local package roots declared in project/user `settings.json -> packages`, checks the effective task `cwd` before the runtime cwd, and still falls back to the runtime cwd when a nested task inherits package-provided skills from the repo root.

## [0.13.4] - 2026-04-13

### Fixed

- Intercom orchestration now uses a runtime-only `subagent-chat-<id>` fallback target for unnamed sessions instead of persisting a generic session title, so `pi --resume` keeps showing transcript snippets while delegated intercom routing still works.
- GitHub Actions test workflow now uses `actions/checkout@v5` and `actions/setup-node@v5`, removing Node 20 action-runtime deprecation warnings ahead of the enforced Node 24 transition.
- Worktree cwd mapping now derives repo-relative prefixes from `git rev-parse --show-prefix` instead of `path.relative(realpath, realpath)`, fixing Windows 8.3/canonical-path mismatches that could map `agentCwd` back to the source repo instead of the created worktree.
- Async background runs now pass the parent process `argv[1]` through to the detached runner, so Windows child spawning keeps targeting the intended `pi` CLI entry point instead of accidentally treating the runner's `jiti` bootstrap script as `pi`.
- Intercom detach listeners now guard optional event-bus subscriptions with optional-call semantics, so delegated runs no longer fail when host event buses expose `emit` without `on`.
- Skill discovery no longer depends on runtime imports from `@mariozechner/pi-coding-agent`; it now resolves skills directly from configured filesystem paths, preventing `ERR_MODULE_NOT_FOUND` crashes in local/integration test environments.

## [0.13.3] - 2026-04-13

### Added

- Added `intercomBridge.instructionFile` so subagent intercom guidance can be overridden from a Markdown template with `{orchestratorTarget}` interpolation.

### Fixed

- Intercom-enabled delegated runs now detach only after the child actually starts the `intercom` tool, preserving clean sync behavior until coordination is needed.
- Graceful intercom coordination no longer leaves detached child runs vulnerable to later parent abort listeners, and reply confirmation follow-ups avoid unnecessary orchestrator aborts.
- Child process spawn failures now preserve the original error message instead of collapsing to a generic failure.

## [0.13.2] - 2026-04-13

### Changed

- `intercomBridge` now defaults to `always` so intercom coordination instructions are injected for both `fresh` and `fork` delegated runs when `pi-intercom` is available.

## [0.13.1] - 2026-04-13

### Added

- Added optional intercom orchestration bridge for delegated runs. When enabled via `intercomBridge` (default `fork-only`) and `pi-intercom` is available, child subagents get runtime coordination instructions for contacting the orchestrator session via `intercom`, and `intercom` is auto-added to the child tool allowlist when needed.
- Added unit coverage for intercom bridge activation, config handling, and extension allowlist behavior.

### Changed

- Normalized `subagent-executor.ts` relative imports to `.ts` specifiers to match direct TypeScript runtime loading.
- Documented `pi-intercom` installation and activation requirements in README.

### Fixed

- Tightened intercom extension allowlist matching to avoid false positives from similarly named extension paths.

## [0.13.0] - 2026-04-11

### Added

- Added native agent `fallbackModels` support. Agents can now declare ordered backup models, and single, chain, parallel, and async/background runs retry on provider/model-style failures such as quota, auth, timeout, or provider/model unavailability.

### Fixed

- Fallback attempts now preserve observability across sync and async execution: results, artifact metadata, async status, and run logs record attempted models and per-attempt outcomes instead of only the final pass.
- Child subagent runs now pass model selections through `--model` instead of `--models`, so live execution pins the intended model correctly and end-to-end fallback behavior matches the validated test path.

## [0.12.5] - 2026-04-09

### Fixed

- Slash-command result cards now finalize through the extension's own snapshot timing instead of relying on core to treat hidden custom messages as in-place updates. The final slash snapshot and hidden persisted message are written before the last status-clear redraw, so live `/run`, `/chain`, and `/parallel` cards update to their final state more reliably.
- Added focused slash-command regression coverage for the success/error ordering around visible placeholder messages, hidden final messages, and the final status-clear redraw.

## [0.12.4] - 2026-04-04

### Added

- Added configurable subagent recursion depth controls with global `maxSubagentDepth` config and per-agent `maxSubagentDepth` frontmatter overrides. Child delegation now honors stricter inherited limits while still allowing per-agent tightening.
- Added optional worktree setup hooks via extension config (`worktreeSetupHook`, `worktreeSetupHookTimeoutMs`). Hooks run once per created worktree, receive JSON over stdin, return JSON on stdout, and can declare synthetic helper paths (e.g. `.venv`, copied local config files) to exclude from patch capture.

### Fixed

- Added support for loading agents and skills from `.agents/` and `~/.agents/` directories.
- Switched internal source imports from `.js` to `.ts` so the extension can be loaded directly from TypeScript sources under the strip-types/transform-types runtime path.
- Declared pi runtime packages and `@sinclair/typebox` as peer dependencies so direct source-loading environments fail less often from missing package resolution.
- Single-output runs now preserve agent-written file contents instead of overwriting them with the final assistant receipt, and artifacts/truncation now follow the authoritative saved file content.
- Async/background runs now reuse the current Node executable and prefer the resolved current pi CLI path on all platforms, avoiding PATH drift from wrapped or version-pinned parent launches.

### Changed

- Added release documentation for TypeScript direct-runtime loading support and related package requirements.

## [0.12.2] - 2026-04-04

### Changed

- Bumped pi package devDependencies to `^0.65.0` (`@mariozechner/pi-agent-core`, `@mariozechner/pi-ai`, `@mariozechner/pi-coding-agent`) to stay aligned with current pi SDK/runtime.

## [0.12.1] - 2026-04-03

### Changed

- Updated session lifecycle handling for pi 0.65.0 by removing legacy post-transition resets and relying on `session_start` reinitialization, matching pi's removal of `session_switch` and `session_fork` extension events.

## [0.12.0] - 2026-03-31

### Added

- Added git worktree isolation for parallel execution via `worktree: true`. Applies to top-level parallel `tasks`, chain steps with `{ parallel: [...] }`, and async/background chain execution. Each parallel task gets its own temporary git worktree, and the aggregated output now includes per-task diff stats plus the directory path containing full patch files.
- Added `worktree.ts` to manage worktree lifecycle, diff capture, patch generation, and cleanup for isolated parallel runs.
- Added `count: N` shorthand for top-level parallel `tasks` and chain `parallel` entries so one authored task can expand into repeated identical runs without manual duplication.
- Added `subagent_status({ action: "list" })` to list active async runs with flattened step/member status summaries.
- Added `/subagents-status`, a read-only overlay for active async runs plus recent completed/failed runs with per-run step details. The overlay auto-refreshes while open and preserves the selected run when possible.
- Documented worktree isolation, async status surfaces, and the reorganized test layout in the README.

### Changed

- Consolidated tests under `test/unit`, `test/integration`, `test/e2e`, and `test/support`, replacing the old mixed root-level and `test/` layout. Test scripts now target those directories explicitly.
- Integration tests now use a tiny local file-based mock `pi` harness instead of relying on the external subprocess harness for normal subagent execution.
- Removed legacy extra session lifecycle resets and now rely on immutable-session `session_start` reinitialization, matching pi's removal of post-transition `session_switch`/`session_fork` events.

### Fixed

- Loader-based tests now resolve `.js` → `.ts` imports correctly when the repository path contains spaces or other URL-escaped characters. Added a focused regression test for the custom test loader.
- Worktree-isolated parallel runs now reject task-level `cwd` overrides that differ from the shared batch/step `cwd`, instead of silently ignoring them. Applies to foreground parallel runs, chain parallel steps, and async/background execution.
- Worktree diff capture now includes committed, modified, and newly created files without accidentally including the synthetic `node_modules` symlink used inside temporary worktrees.
- Worktree setup now cleans up already-created worktrees if a later worktree in the same batch fails to initialize.
- Prompt-template delegated parallel responses now preserve the aggregate worktree summary text instead of dropping it when rebuilding the final delegated output.
- Async status and result JSON files are now written atomically so readers do not observe partial JSON during background updates.
- `readStatus()` now returns `null` only for genuinely missing files and preserves real inspect/read/parse failures with context.
- Async status polling and result watching now log status/result/watcher failures instead of silently swallowing them, making background completion/debugging failures visible.
- Slash-command tests now match the current live snapshot contract instead of asserting the stale pre-finalized inline state.

## [0.11.12] - 2026-03-28

### Changed

- Tool history (`recentTools`) in execution progress is now chronological (oldest first) and uncapped, replacing the old newest-first order with a 5-entry cap. Affects all execution paths (tool, slash commands, chains, parallel, async, delegation). Both single-task and chain-step render paths in `render.ts` now consistently use `slice(-3)` for most-recent display.
- Removed 50ms throttle on execution progress updates. `onUpdate` now fires immediately on every tool start, tool end, message end, and tool result. Affects all execution paths.
- Delegation bridge now passes through full `recentOutputLines` arrays, `recentTools` history, and resolved `model` to prompt-template consumers, replacing the old stripped-down single-line updates.

## [0.11.11] - 2026-03-23

### Changed

- Updated for pi 0.62.0 compatibility. `Skill.source` replaced with `Skill.sourceInfo` for skill provenance, `Widget` type replaced with `Component`. Bumped devDependencies to `^0.62.0`.

## [0.11.10] - 2026-03-21

### Changed

- Trimmed tool schema and description to reduce per-turn token cost by ~166 tokens (13%). Removed `maxOutput` from the LLM-facing schema (still accepted internally), shortened `context` and `output` descriptions, removed redundant CHAIN DATA FLOW section from tool description, condensed MANAGEMENT bullet points.

## [0.11.9] - 2026-03-21

### Fixed

- `/agents` overlay launches (single, chain, parallel) and slash commands (`/run`, `/chain`, `/parallel`) now render an inline result card in chat instead of relaying through `sendUserMessage`.
- `/agents` overlay chain launches no longer bypass the executor for async fallback, fixing a path where async chain errors were silently swallowed.

### Changed

- All slash and overlay subagent execution now routes through an event bus request/response protocol (`slash-bridge.ts`), matching the pattern used by pi-prompt-template-model. This replaces both the old `sendUserMessage` relay and the direct `executeChain` call in the overlay handler.
- Slash launches show a live inline card immediately on start that streams current tool, recent tools, and output in real time, rather than appearing only after completion.
- `/parallel` now uses the native `tasks` parameter directly instead of wrapping through `{ chain: [{ parallel: tasks }] }`.

### Added

- `slash-bridge.ts` — event bus bridge for slash command execution. Manages AbortController lifecycle, cancel-before-start races, and progress streaming via `subagent:slash:*` events.
- `slash-live-state.ts` — request-id keyed snapshot store that drives live inline card rendering during execution and restores finalized results from session entries on reload.
- Clarified README Usage section to distinguish LLM tool parameters from user-facing slash commands.

## [0.11.8] - 2026-03-21

### Added

- Prompt-template delegation bridge now supports parallel task execution: accepts `tasks` array payloads, emits per-task `parallelResults` with individual error/success states, and streams per-task progress updates with `taskProgress` entries.

## [0.11.7] - 2026-03-20

### Changed

- Removed the cwd mismatch guard from the prompt-template delegation bridge, allowing delegated requests to specify a working directory different from the active session's cwd.

## [0.11.6] - 2026-03-20

### Added

- Added `delegate` builtin agent — a lightweight subagent with no model, output, or default reads. Inherits the parent session's model, making it the natural target for prompt-template delegated execution.

## [0.11.5] - 2026-03-20

### Added

- Added fork context preamble: tasks run with `context: "fork"` are now wrapped with a default preamble that anchors the subagent to its task, preventing it from continuing the parent conversation. The default is `DEFAULT_FORK_PREAMBLE` in `types.ts`. Internal/programmatic callers can use `wrapForkTask(task, false)` to disable it or pass a custom string (this is not exposed as a tool parameter).
- Added a prompt-template delegation bridge (`prompt-template-bridge.ts`) on the shared extension event bus. The subagent extension now listens for `prompt-template:subagent:request` and emits correlated `started`/`response`/`update` events, with cwd safety checks and race-safe cancellation handling.
- Added delegated progress streaming via `prompt-template:subagent:update`, mapped from subagent executor `onUpdate` progress payloads.

### Changed

- Session lifecycle reset now preserves the latest extension context for event-bus delegated runs.
- `[fork]` badge is now shown only on the result row, not duplicated on both the tool-call and result rows.

## [0.11.4] - 2026-03-19

### Added

- Added explicit execution context mode for tool calls: `context: "fresh" | "fork"` (default: `fresh`).
- Added true forked-context execution for single, parallel, and chain runs. In `fork` mode each child run now starts from a real branched session file created from the parent session's current leaf.
- Added `--fork` slash-command flag for `/run`, `/chain`, and `/parallel` to forward `context: "fork"`.
- Added regression coverage for fork execution/session wiring and fork badge rendering, including slash command forwarding tests.

### Changed

- Session argument wiring now supports `--session <file>` in addition to `--session-dir`, enabling exact leaf-preserving forks without summary injection.
- Async runner step payloads now carry per-step session files so background single/chain/parallel executions can also honor `context: "fork"`.
- Clarified docs for foreground vs background semantics so `--bg` behavior is explicit.

### Fixed

- `context: "fork"` now fails fast with explicit errors when parent session state is unavailable (missing persisted session, missing current leaf, or failed branch extraction), with no silent fallback to `fresh`.
- Fork-session creation errors are now surfaced as tool errors instead of bubbling as uncaught exceptions during execution.
- Session directory preparation now fails loudly with actionable errors (instead of silently swallowing mkdir failures).
- Async launch now fails with explicit errors when the async run directory cannot be created.
- Share logs now correctly include forked session files even when no session directory exists.
- Tool-call and result rendering now explicitly show `[fork]` when `context: "fork"` is used, including empty-result responses.
- `subagent_status` now surfaces async result-file read failures instead of returning a misleading missing-status message.

## [0.11.3] - 2026-03-17

### Changed

- Decomposed `index.ts` (1,450 → ~350 lines) into focused modules: `subagent-executor.ts`, `async-job-tracker.ts`, `result-watcher.ts`, `slash-commands.ts`. Shared mutable state centralized in `SubagentState` interface. Three identical session handlers collapsed into one.
- Extracted shared pi CLI arg-builder (`pi-args.ts`) from duplicated logic in `execution.ts` and `subagent-runner.ts`.
- Consolidated `mapConcurrent` (canonical in `parallel-utils.ts`, re-exported from `utils.ts`), `aggregateParallelOutputs` (canonical in `parallel-utils.ts` with optional header formatter, re-exported from `settings.ts`), and `parseFrontmatter` (extracted to `frontmatter.ts`).

## [0.11.2] - 2026-03-11

### Fixed

- `--no-skills` was missing from the async runner (`subagent-runner.ts`). PR #41 added skill scoping to the sync path but the async runner spawns pi through its own code path, so background subagents with explicit skills still got the full `<available_skills>` catalog injected.
- `defaultSessionDir` and `sessionDir` with `~` paths (e.g. `"~/.pi/agent/sessions/subagent/"`) were not expanded — `path.resolve("~/...")` treats `~` as a literal directory name. Added tilde expansion matching the existing pattern in `skills.ts`.
- Multiple subagent calls within a session would collide when `defaultSessionDir` was configured, since it wasn't appending a unique `runId`. Both `defaultSessionDir` and parent-session-derived paths now get `runId` appended.

### Removed

- Removed exported `resolveSessionRoot()` function and `SessionRootInput` interface. These were introduced by PR #46 but never called in production — the inline resolution logic diverged (always-on sessions, `runId` appended) making the function's contract misleading. Associated tests and dead code from PR #47 scaffolding also removed from `path-handling.test.ts`.

## [0.11.1] - 2026-03-08

### Changed

- **Session persistence**: Subagent sessions are now stored alongside the parent session file instead of in `/tmp`. If the parent session is `~/.pi/agent/sessions/abc123.jsonl`, subagent sessions go to `~/.pi/agent/sessions/abc123/{runId}/run-{N}/`. This enables tracking subagent performance over time, analyzing token usage patterns, and debugging past delegations. Falls back to a unique temp directory when no parent session exists (API/headless mode).

## [0.11.0] - 2026-02-23

### Added

- **Background mode toggle in clarify TUI**: Press `b` to toggle background/async execution for any mode (single, parallel, chain). Shows `[b]g:ON` in footer when enabled. Previously async execution required programmatic `clarify: false, async: true` — now users can interactively choose background mode after previewing/editing parameters.
- **`--bg` flag for slash commands**: `/run scout "task" --bg`, `/chain scout "task" -> planner --bg`, `/parallel scout "a" -> scout "b" --bg` now run in background without needing the TUI.

### Fixed

- Task edits in clarify TUI were lost when launching in background mode if no other behavior (model, output, reads) was modified. The async handoff now always applies the edited template.

## [0.10.0] - 2026-02-23

### Added

- **Async parallel chain support**: Chains with `{ parallel: [...] }` steps now work in async mode. Previously they were rejected with "Async mode doesn't support chains with parallel steps." The async runner now spawns concurrent pi processes for parallel step groups with configurable `concurrency` and `failFast` options. Inspired by PR #31 from @marcfargas.
- **Comprehensive test suite**: 85 integration tests and 12 E2E tests covering all execution modes (single, parallel, chain, async), error handling, template resolution, and tool validation. Uses `@marcfargas/pi-test-harness` for subprocess mocking and in-process session testing. Thanks @marcfargas for PR #32.
- GitHub Actions CI workflow running tests on both Ubuntu and Windows with Node.js 24.

### Changed

- **BREAKING:** `share` parameter now defaults to `false`. Previously, sessions were silently uploaded to GitHub Gists without user consent. Users who want session sharing must now explicitly pass `share: true`. Added documentation explaining what the feature does and its privacy implications.

### Fixed

- `mapConcurrent` with `limit=0` returned array of undefined values instead of processing items sequentially. Now clamps limit to at least 1.
- ANSI background color bleed in truncated text. The `truncLine` function now properly tracks and re-applies all active ANSI styles (bold, colors, etc.) before the ellipsis, preventing style leakage. Also uses `Intl.Segmenter` for correct Unicode/emoji handling. Thanks @monotykamary for identifying the issue.
- `detectSubagentError` no longer produces false positives when the agent recovers from tool errors. Previously, any error in the last tool result would override exitCode 0→1, even if the agent had already produced complete output. Now only errors AFTER the agent's final text response are flagged. Thanks @marcfargas for the fix and comprehensive test coverage.
- Parallel mode (`tasks: [...]`) now returns aggregated output from all tasks instead of just a success count. Previously only returned "3/3 succeeded" with actual task outputs lost.
- Session sharing fallback no longer fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The fallback now resolves the main entry point and walks up to find the package root instead of trying to resolve `package.json` directly.
- Skills from globally-installed npm packages (via `pi install npm:...`) are now discoverable by subagents. Previously only scanned local `.pi/npm/node_modules/` paths, missing the global npm root where pi actually installs packages.
- **Windows compatibility**: Fixed `ENAMETOOLONG` errors when tasks exceed command-line length limits by writing long tasks to temp files using pi's `@file` syntax. Thanks @marcfargas.
- **Windows compatibility**: Suppressed flashing console windows when spawning async runner processes (`windowsHide: true`).
- **Windows compatibility**: Fixed pi CLI resolution in async runner by passing `piPackageRoot` through to `getPiSpawnCommand`.
- **Cross-platform paths**: Replaced `startsWith("/")` checks with `path.isAbsolute()` for correct Windows absolute path detection. Replaced template string path concatenation with `path.join()` for consistent path separators.
- **Resilience**: Added error handling and auto-restart for the results directory watcher. Previously, if the directory was deleted or became inaccessible, the watcher would die silently.
- **Resilience**: Added `ensureAccessibleDir` helper that verifies directory accessibility after creation and attempts recovery if the directory has broken ACLs (can happen on Windows with Azure AD/Entra ID after wake-from-sleep).

## [0.9.2] - 2026-02-19

### Fixed

- TUI crash on async subagent completion: "Rendered line exceeds terminal width." `render.ts` never truncated output to fit the terminal — widget lines (`agents.join(" -> ")`), chain visualizations, skills lists, and task previews could all exceed the terminal width. Added `truncLine` helper using pi-tui's `truncateToWidth`/`visibleWidth` and applied it to every `Text` widget and widget string. Task preview lengths are now dynamic based on terminal width instead of hardcoded.
- Agent Manager scope badge showed `[built]` instead of `[builtin]` in list and detail views. Widened scope column to fit.

## [0.9.1] - 2026-02-17

### Fixed

- Builtin agents were silently excluded from management listings, chain validation, and agent resolution. Added `allAgents()` helper that includes all three tiers (builtin, user, project) and applied it to `handleList`, `findAgents`, `availableNames`, and `unknownChainAgents`.
- `resolveTarget` now blocks mutation of builtin agents with a clear error message suggesting the user create a same-named override, instead of allowing `fs.unlinkSync` or `fs.writeFileSync` on extension files.
- Agent Manager TUI guards: delete and edit actions on builtin agents are blocked with an error status. Detail screen hides `[e]dit` from the footer for builtins. Scope badge shows `[builtin]` instead of falling through to `[proj]`.
- Cloning a builtin agent set the scope to `"builtin"` at runtime (violating the `"user" | "project"` type), causing wrong badge display and the clone inheriting builtin protections until session reload. Now maps to `"user"`.
- Agent Manager `loadEntries` suppresses builtins overridden by user/project agents, preventing duplicate entries in the TUI list.
- `BUILTIN_AGENTS_DIR` resolved via `import.meta.url` instead of hardcoded `~/.pi/agent/extensions/subagent/agents` path. Works regardless of where the extension is installed.
- `handleCreate` now warns when creating an agent that shadows a builtin (informational, not an error).

### Changed

- Simplified Agent Manager header from per-scope breakdown to total count (per-row badges already show scope).
- Reviewer builtin model changed from `openai/gpt-5.2` to `openai-codex/gpt-5.3-codex`.
- Removed `code-reviewer` builtin agent (redundant with `reviewer`).

## [0.9.0] - 2026-02-17

### Added

- **Builtin agents** — the extension now ships with a default set of agent definitions in `agents/`. These are loaded with lowest priority so user and project agents always override them. New users get a useful set of agents out of the box without manual setup.
  - `scout` — fast codebase recon (claude-haiku-4-5)
  - `planner` — implementation plans from context (claude-opus-4-6, thinking: high)
  - `worker` — general-purpose execution (claude-sonnet-4-6)
  - `reviewer` — validates implementation against plans (gpt-5.3-codex, thinking: high)
  - `context-builder` — analyzes requirements and codebase (claude-sonnet-4-6)
  - `researcher` — autonomous web research with search, evaluation, and synthesis (claude-sonnet-4-6)
- **`"builtin"` agent source** — new third tier in agent discovery. Priority: builtin < user < project. Builtin agents appear in listings with a `[builtin]` badge and cannot be modified or deleted through management actions (create a same-named user agent to override instead).

### Fixed

- Async subagent session sharing no longer fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The runner tried `require.resolve("@mariozechner/pi-coding-agent/package.json")` to find pi's HTML export module, but pi's `exports` map doesn't include that subpath. The fix resolves the package root in the main pi process by walking up from `process.argv[1]` and passes it to the spawned runner through the config, bypassing `require.resolve` entirely. The Windows CLI resolution fallback in `getPiSpawnCommand` benefits from the same walk-up function.

## [0.8.5] - 2026-02-16

### Fixed

- Async subagent execution no longer fails with "jiti not found" on machines without a global `jiti` install. The jiti resolution now tries three strategies: vanilla `jiti`, the `@mariozechner/jiti` fork, and finally resolves `@mariozechner/jiti` from pi's own installation via `process.argv[1]`. Since pi always ships the fork as a dependency, async mode now works out of the box.
- Improved the "jiti not found" error message to explain what's needed and how to fix it.

## [0.8.4] - 2026-02-13

### Fixed

- JSONL artifact files no longer written by default — they duplicated pi's own session files and were the sole cause of `subagent-artifacts` directories growing to 10+ GB. Changed `includeJsonl` default from `true` to `false`. `_output.md` and `_meta.json` still capture the useful data.
- Artifact cleanup now covers session-based directories, not just the temp dir. Previously `cleanupOldArtifacts` only ran on `os.tmpdir()/pi-subagent-artifacts` at startup, while sync runs (the common path) wrote to `<session-dir>/subagent-artifacts/` which was never cleaned. Now scans all `~/.pi/agent/sessions/*/subagent-artifacts/` dirs on startup and cleans the current session's artifacts dir on session lifecycle events.
- JSONL writer now enforces a 50 MB size cap (`maxBytes` on `JsonlWriterDeps`) as defense-in-depth for users who opt into JSONL. Silently stops writing at the cap without pausing the source stream, so the progress tracker keeps working.

## [0.8.3] - 2026-02-11

### Added

- Agent `extensions` frontmatter support for extension sandboxing: absent field keeps default extension discovery, empty value disables all extensions, and comma-separated values create an explicit extension allowlist.

### Fixed

- Parallel chain aggregation now surfaces step failures and warnings in `{previous}` instead of silently passing empty output.
- Empty-output warnings are now context-aware: runs that intentionally write to explicit output paths are not flagged as warning-only successes in the renderer.
- Async execution now respects agent `extensions` sandbox settings, matching sync behavior.
- Single-mode `output` now resolves explicit paths correctly: absolute paths are used directly, and relative paths resolve against `cwd`.
- Single-mode output persistence is now caller-side in both sync and async execution, so output files are still written when agents run with read-only tools.
- Pi process spawning now uses a shared cross-platform helper in sync and async paths; on Windows it prefers direct Node + CLI invocation to avoid `ENOENT` and argument fragmentation.
- Sync JSONL artifact capture now streams lines directly to disk with backpressure handling, preventing unbounded memory growth in long or parallel runs.
- Execution now defaults `agentScope` to `both`, aligning run behavior with management `list` so project agents shown in discovery execute without explicit scope overrides.
- Async completion notifications now dedupe at source and notify layers, eliminating duplicate/triple "Background task completed" messages.
- Async notifications now standardize on canonical `subagent:started` and `subagent:complete` events (legacy enhanced event emissions removed).

### Changed

- Reworked `skills.ts` to resolve skills through Pi core skill loading with explicit project-first precedence and support for project/user package and settings skill paths.
- Skill discovery now normalizes and prioritizes collisions by source so project-scoped skills consistently win over user-scoped skills.
- Documentation now references `<tmpdir>` instead of hardcoded `/tmp` paths for cross-platform clarity.

## [0.8.2] - 2026-02-11

### Added

- Recursion depth guard (`PI_SUBAGENT_MAX_DEPTH`) to prevent runaway nested subagent spawning. Default max depth is 2 (main -> subagent -> sub-subagent). Deeper calls are blocked with guidance to the calling agent.

## [0.8.1] - 2026-02-10

### Added

- **`chainDir` param** for persistent chain artifacts — specify a directory to keep artifacts beyond the default 24-hour temp-directory cleanup. Relative paths are resolved to absolute via `path.resolve()` for safe use in `{chain_dir}` template substitutions.

## [0.8.0] - 2026-02-09

### Added

- **Management mode for `subagent` tool** via `action` field — the LLM can now discover, create, modify, and delete agent/chain definitions at runtime without manual file editing or restarts. Five actions:
  - `list` — discover agents and chains with scope + description
  - `get` — full detail for agent or chain, including path and system prompt/steps
  - `create` — create agent (`.md`) or chain (`.chain.md`) definitions from `config`; immediately usable
  - `update` — merge-update agent or chain fields, including rename with chain reference warnings
  - `delete` — remove agent or chain definitions with dangling reference warnings
- **New `agent-management.ts` module** with all management handlers, validation, and serialization helpers
- **New management params** in tool schema: `action`, `chainName`, `config`
- **Agent/chain CRUD safeguards**
  - Name sanitization (lowercase-hyphenated) for create/rename
  - Scope-aware uniqueness checks across agents and chains
  - File-path collision checks to prevent overwriting non-agent markdown files
  - Scope disambiguation for update/delete when names exist in both user and project scope
  - Not-found errors include available names for fast self-correction
  - Per-step validation warnings for model registry and skill availability
  - Validate-then-mutate ordering — all validation completes before any filesystem mutations
- **Config field mapping**: `tools` (comma-separated with `mcp:` prefix support), `reads` -> `defaultReads`, `progress` -> `defaultProgress`
- **Uniform field clearing** — all optional string fields accept both `false` and `""` to clear
- **JSON string parsing for `config` param** — handles `Type.Any()` delivering objects as JSON strings through the tool framework

## [0.7.0] - 2026-02-09

### Added

- **Agents Manager overlay** — browse, view, edit, create, and delete agent definitions from a TUI opened via `Ctrl+Shift+A` or the `/agents` command
  - List screen with search/filter, scope badges (user/project), chain badges
  - Detail screen showing resolved prompt, recent runs, all frontmatter fields
  - Edit screen with field-by-field editing, model picker, skill picker, thinking picker, full-screen prompt editor
  - Create from templates (Blank, Scout, Planner, Implementer, Code Reviewer, Blank Chain)
  - Delete with confirmation
  - Launch directly from overlay with task input and skip-clarify toggle (`Tab`)
- **Chain files** — `.chain.md` files define reusable multi-step chains with YAML-style frontmatter per step, stored alongside agent `.md` files
  - Chain serializer with round-trip parse/serialize fidelity
  - Three-state config semantics: `undefined` (inherit), value (override), `false` (disable)
  - Chain detail screen with flow visualization and dependency map
  - Chain edit screen (raw file editing)
  - Create new chains from the template picker or save from the chain-clarify TUI (`W`)
- **Save overrides from clarify TUI** — press `S` to persist model/output/reads/skills/progress overrides back to the agent's frontmatter file, or `W` (chain mode) to save the full chain configuration as a `.chain.md` file
- **Multi-select and parallel from overlay** — select agents with `Tab`, then `Ctrl+R` for sequential chain or `Ctrl+P` to open the parallel builder
  - Parallel builder: add same agent multiple times, set per-slot task overrides, shared task input
  - Progressive footer: 0 selected (default hints), 1 selected (`[ctrl+r] run [ctrl+p] parallel`), 2+ selected (`[ctrl+r] chain [ctrl+p] parallel`)
  - Selection count indicator in footer
- **Slash commands with per-step tasks** — `/run`, `/chain`, and `/parallel` execute subagents with full live progress rendering and tab-completion. Results are sent to the conversation for the LLM to discuss.
  - Per-step tasks with quotes: `/chain scout "scan code" -> planner "analyze auth"`
  - Per-step tasks for parallel: `/parallel scanner "find bugs" -> reviewer "check style"`
  - `--` delimiter also supported: `/chain scout -- scan code -> planner -- analyze auth`
  - Shared task (no `->`): `/chain scout planner -- shared task`
  - Tab completion for agent names, aware of task sections (quotes and `--`)
  - Inline per-step config: `/chain scout[output=ctx.md] "scan code" -> planner[reads=ctx.md] "analyze auth"`
  - Supported keys: `output`, `reads` (`+` separates files), `model`, `skills`, `progress`
  - Works on all three commands: `/run agent[key=val]`, `/chain`, `/parallel`
- **Run history** — per-agent JSONL recording of task, exit code, duration, timestamp
  - Recent runs shown on agent detail screen (last 5)
  - Lazy JSONL rotation (keeps last 1000 entries)
- **Thinking level as first-class agent field** — `thinking` frontmatter field (off, minimal, low, medium, high, xhigh) editable in the Agents Manager
  - Picker with arrow key navigation and level descriptions
  - At runtime, appended as `:level` suffix to the model string
  - Existing suffix detection prevents double-application
  - Displayed on agent detail screen

### Fixed

- **Parallel live progress** — top-level parallel execution (`tasks: [...]`) now shows live progress for all concurrent tasks. Each task's `onUpdate` updates its slot in a shared array and emits a merged view, so the renderer can display per-task status, current tools, recent output, and timing in real time. Previously only showed results after all tasks completed.
- **Slash commands frozen with no progress** — `/run`, `/chain`, and `/parallel` called `runSync`/`executeChain` directly, bypassing the tool framework. No `onUpdate` meant zero live progress, and `await`-ing execution blocked the command handler, making inputs unresponsive. Now all three route through `sendToolCall` → LLM → tool handler, getting full live progress rendering and responsive input for free.
- **`/run` model override silently dropped** — `/run scout[model=gpt-4o] task` now correctly passes the model through to the tool handler. Added `model` field to the tool schema for single-agent runs.
- **Quoted tasks with `--` inside split incorrectly** — the segment parser now checks for quoted strings before the `--` delimiter, so tasks like `scout "analyze login -- flow"` parse correctly instead of splitting on the embedded `--`.
- **Chain first-step validation in per-step mode** — `/chain scout -> planner "task"` now correctly errors instead of silently assigning planner's task to scout. The first step must have its own task when using `->` syntax.
- **Thinking level ignored in async mode** — `async-execution.ts` now applies thinking suffix to the model string before serializing to the runner, matching sync behavior
- **Step-level model override ignored in async mode** — `executeAsyncChain` now uses `step.model ?? agent.model` as the base for thinking suffix, matching the sync path in `chain-execution.ts`
- **mcpDirectTools not set in async mode** — `subagent-runner.ts` now sets `MCP_DIRECT_TOOLS` env var per step, matching the sync path in `execution.ts`
- **`{task}` double-corruption in saved chain launches** — stopped pre-replacing `{task}` in the overlay launch path; raw user task passed as top-level param to `executeChain()`, which uses `params.task` for `originalTask`
- **Agent serializer `skill` normalization** — `normalizedField` now maps `"skill"` to `"skills"` on the write path
- **Clarify toggle determinism** — all four ManagerResult paths (single, chain, saved chain, parallel) now use deterministic JSON with `clarify: !result.skipClarify`, eliminating silent breakage from natural language variants

### Changed

- Agents Manager single-agent and saved-chain launches default to quick run (skip clarify TUI) — the user already reviewed config in the overlay. Multi-agent ad-hoc chains default to showing the clarify TUI so users can configure per-step tasks, models, output files, and skills before execution. Toggle with `Tab` in the task-input screen.
- Extracted `applyThinkingSuffix(model, thinking)` helper from inline logic in `execution.ts`, shared with `async-execution.ts`
- Text editor: added word navigation (Alt+Left/Right, Ctrl+Left/Right), word delete (Alt+Backspace), paste support
- Agent discovery (`agents.ts`): loads `.chain.md` files via `loadChainsFromDir`, exposes `discoverAgentsAll` for overlay

## [0.6.0] - 2026-02-02

### Added

- **MCP direct tools for subagents** - Agents can request specific MCP tools as first-class tools via `mcp:` prefix in frontmatter: `tools: read, bash, mcp:chrome-devtools` or `tools: read, bash, mcp:github/search_repositories`. Requires pi-mcp-adapter.
- **`MCP_DIRECT_TOOLS` env var** - Subagent processes receive their direct tool config via environment variable. Agents without `mcp:` items get a `__none__` sentinel to prevent config leaking from the parent process.

## [0.5.3] - 2026-02-01

### Fixed

- Adapt execute signatures to pi v0.51.0: reorder signal, onUpdate, ctx parameters for subagent tool; add missing parameters to subagent_status tool

## [0.5.2] - 2026-01-28

### Improved

- **README: Added agent file locations** - New "Agents" section near top of README clearly documents:
  - User agents: `~/.pi/agent/agents/{name}.md`
  - Project agents: `.pi/agents/{name}.md` (searches up directory tree)
  - `agentScope` parameter explanation (`"user"`, `"project"`, `"both"`)
  - Complete frontmatter example with all fields
  - Note about system prompt being the markdown body after frontmatter

## [0.5.1] - 2026-01-27

### Fixed

- Google API compatibility: Use `Type.Any()` for mixed-type unions (`SkillOverride`, `output`, `reads`, `ChainItem`) to avoid unsupported `anyOf`/`const` JSON Schema patterns

## [0.5.0] - 2026-01-27

### Added

- **Skill support** - Agents can declare skills in frontmatter that get injected into system prompts
  - Agent frontmatter: `skill: tmux, chrome-devtools` (comma-separated)
  - Runtime override: `skill: "name"` or `skill: false` to disable all skills
  - Chain-level skills additive to agent skills, step-level override supported
  - Skills injected as XML: `<skill name="...">content</skill>` after agent system prompt
  - Missing skills warn but continue execution (warning shown in result summary)
- **TUI skill selector** - Press `[s]` to browse and select skills for any step
  - Multi-select with space bar
  - Fuzzy search by name or description
  - Shows skill source (project/user) and description
  - Project skills (`.pi/skills/`) override user skills (`~/.pi/agent/skills/`)
- **Skill display** - Skills shown in TUI, progress tracking, summary, artifacts, and async status
- **Parallel task skills** - Each parallel task can specify its own skills via `skill` parameter

### Fixed

- **Chain summary formatting** - Fixed extra blank line when no skills are present
- **Duplicate skill deduplication** - `skill: "foo,foo"` now correctly deduplicates to `["foo"]`
- **Consistent skill tracking in async mode** - Both chain and single modes now track only resolved skills

## [0.4.1] - 2026-01-26

### Changed

- Added `pi-package` keyword for npm discoverability (pi v0.50.0 package system)

## [0.4.0] - 2026-01-25

### Added

- **Clarify TUI for single and parallel modes** - Use `clarify: true` to preview/edit before execution
  - Single mode: Edit task, model, thinking level, output file
  - Parallel mode: Edit each task independently, model, thinking level
  - Navigate between parallel tasks with ↑↓
- **Mode-aware TUI headers** - Header shows "Agent: X" for single, "Parallel Tasks (N)" for parallel, "Chain: X → Y" for chains
- **Model override for single/parallel** - TUI model selection now works for all modes

### Fixed

- **MAX_PARALLEL error mode** - Now correctly returns `mode: 'parallel'` (was incorrectly `mode: 'single'`)
- **`output: true` handling** - Now correctly treats `true` as "use agent's default output" instead of creating a file literally named "true"

### Changed

- **Schema description** - `clarify` parameter now documents all modes: "default: true for chains, false for single/parallel"

## [0.3.3] - 2026-01-25

### Added

- **Thinking level selector in chain TUI** - Press `[t]` to set thinking level for any step
  - Options: off, minimal, low, medium, high, xhigh (ultrathink)
  - Appends to model as suffix (e.g., `anthropic/claude-sonnet-4-5:high`)
  - Pre-selects current thinking level if already set
- **Model selector in chain TUI** - Press `[m]` to select a different model for any step
  - Fuzzy search through all available models
  - Shows the current model with a `current` badge
  - Provider/model format (e.g., `anthropic/claude-haiku-4-5`)
  - Override indicator (✎) when model differs from agent default
- **Model visibility in chain execution** - Shows which model each step is using
  - Display format: `Step 1: scout (claude-haiku-4-5) | 3 tools, 16.8s`
  - Model shown in both running and completed steps
- **Auto-propagate output changes to reads** - When you change a step's output filename,
  downstream steps that read from it are automatically updated to use the new filename
  - Maintains chain dependencies without manual updates
  - Example: Change scout's output from `context.md` to `summary.md`, planner's reads updates automatically

### Changed

- **Progress is now chain-level** - `[p]` toggles progress for ALL steps at once
  - Progress setting shown at chain level (not per-step)
  - Chains share a single progress.md, so chain-wide toggle is more intuitive
- **Clearer output/writes labeling** - Renamed `output:` to `writes:` to clarify it's a file
  - Hotkey changed from `[o]` to `[w]` for consistency
- **{previous} data flow indicator** - Shows on the PRODUCING step (not receiving):
  - `↳ response → {previous}` appears after scout's reads line
  - Only shows when next step's template uses `{previous}`
  - Clearer mental model: output flows DOWN the chain
- Chain TUI footer updated: `[e]dit [m]odel [t]hinking [w]rites [r]eads [p]rogress`

### Fixed

- **Chain READ/WRITE instructions now prepended** - Instructions restructured:
  - `[Read from: /path/file.md]` and `[Write to: /path/file.md]` prepended BEFORE task
  - Overrides any hardcoded filenames in task text from parent agent
  - Previously: instructions were appended at end and could be overlooked
- **Output file validation** - After each step, validates expected file was created:
  - If missing, warns: "Agent wrote to different file(s): X instead of Y"
  - Helps diagnose when agents don't create expected outputs
- **Root cause: agents need `write` tool** - Agents without `write` in their tools list
  cannot create output files (they tried MCP workarounds which failed)
- **Thinking level suffixes now preserved** - Models with thinking levels (e.g., `claude-sonnet-4-5:high`)
  now correctly resolve to `anthropic/claude-sonnet-4-5:high` instead of losing the provider prefix

### Improved

- **Per-step progress indicators** - When progress is enabled, each step shows its role:
  - Step 1: `writes progress.md`
  - Step 2+: `reads progress.md`
  - Clear visualization of progress.md data flow through the chain
- **Comprehensive tool descriptions** - Better documentation of chain variables:
  - Tool description now explains `{task}`, `{previous}`, `{chain_dir}` in detail
  - Schema descriptions clarify what each variable means and when to use them
  - Helps agents construct proper chain queries for any use case

## [0.3.2] - 2026-01-25

### Performance

- **4x faster polling** - Reduced poll interval from 1000ms to 250ms (efficient with mtime caching)
- **Mtime-based caching** - status.json and output tail reads cached to avoid redundant I/O
- **Unified throttled updates** - All onUpdate calls consolidated under 50ms throttle
- **Widget change detection** - Hash-based change detection skips no-op re-renders
- **Array optimizations** - Use concat instead of spread for chain progress updates

### Fixed

- **Timer leaks** - Track and clear pendingTimer and cleanupTimers properly
- **Updates after close** - processClosed flag prevents updates after process terminates
- **Session cleanup** - Clear cleanup timers on session_start/switch/branch/shutdown

## [0.3.1] - 2026-01-24

### Changed

- **Major code refactor** - Split monolithic index.ts into focused modules:
  - `execution.ts` - Core runSync function for single agent execution
  - `chain-execution.ts` - Chain orchestration (sequential + parallel steps)
  - `async-execution.ts` - Async/background execution support
  - `render.ts` - TUI rendering (widget, tool result display)
  - `schemas.ts` - TypeBox parameter schemas
  - `formatters.ts` - Output formatting utilities
  - `utils.ts` - Shared utility functions
  - `types.ts` - Shared type definitions and constants

### Fixed

- **Expanded view visibility** - Running chains now properly show:
  - Task preview (truncated to 80 chars) for each step
  - Recent tools fallback when between tool calls
  - Increased recent output from 2 to 3 lines
- **Progress matching** - Added agent name fallback when index doesn't match
- **Type safety** - Added defensive `?? []` for `recentOutput` access on union types

## [0.3.0] - 2026-01-24

### Added

- **Full edit mode for chain TUI** - Press `e`, `o`, or `r` to enter a full-screen editor with:
  - Word wrapping for long text that spans multiple display lines
  - Scrolling viewport (12 lines visible) with scroll indicators (↑↓)
  - Full cursor navigation: Up/Down move by display line, Page Up/Down by viewport
  - Home/End go to start/end of current display line, Ctrl+Home/End for start/end of text
  - Auto-scroll to keep cursor visible
  - Esc saves, Ctrl+C discards changes

### Improved

- **Tool description now explicitly shows the three modes** (SINGLE, CHAIN, PARALLEL) with syntax - helps agents pick the right mode when user says "scout → planner"
- **Chain execution observability** - Now shows:
  - Chain visualization with status labels: `done scout → running planner` (`done`, `running`, `pending`, `failed`) - sequential chains only
  - Accurate step counter: "step 1/2" instead of misleading "1/1"
  - Current tool and recent output for running step

## [0.2.0] - 2026-01-24

### Added

- Chain TUI now supports editing output paths, reads lists, and toggling progress per step
- New keybindings: `o` (output), `r` (reads), `p` (progress toggle)
- Output and reads support full file paths, not just relative to chain_dir
- Each step shows all editable fields: task, output, reads, progress

### Fixed

- Chain clarification TUI edit mode now properly re-renders after state changes (was unresponsive)
- Changed edit shortcut from Tab to 'e' (Tab can be problematic in terminals)
- Edit mode cursor now starts at beginning of first line for better UX
- Footer shows context-sensitive keybinding hints for navigation vs edit mode
- Edit mode is now single-line only (Enter disabled) - UI only displays first line, so multi-line was confusing
- Added Ctrl+C in edit mode to discard changes (Esc saves, Ctrl+C discards)
- Footer now shows "Done" instead of "Save" for clarity
- Absolute paths for output/reads now work correctly (were incorrectly prepended with chainDir)

### Added

- Parallel-in-chain execution with `{ parallel: [...] }` step syntax for fan-out/fan-in patterns
- Configurable concurrency and fail-fast options for parallel steps
- Output aggregation with clear separators (`=== Parallel Task N (agent) ===`) for `{previous}`
- Namespaced artifact directories for parallel tasks (`parallel-{step}/{index}-{agent}/`)
- Pre-created progress.md for parallel steps to avoid race conditions

### Changed

- TUI clarification skipped for chains with parallel steps (runs directly in sync mode)
- Async mode rejects chains with parallel steps with clear error message
- Chain completion now returns summary blurb with progress.md and artifacts paths instead of raw output

### Added

- Live progress display for sync subagents (single and chain modes)
- Shows current tool, recent output lines, token count, and duration during execution
- Ctrl+O hint during sync execution to expand full streaming view
- Throttled updates (150ms) for smoother progress display
- Updates on tool_execution_start/end events for more responsive feedback

### Fixed

- Async widget elapsed time now freezes when job completes instead of continuing to count up
- Progress data now correctly linked to results during execution (was showing "ok" instead of "...")

### Added

- Extension API support (registerTool) with `subagent` tool name
- Session logs (JSONL + HTML export) and optional share links via GitHub Gist
- `share` and `sessionDir` parameters for session retention control
- Async events: `subagent:started`/`subagent:complete` (legacy events still emitted)
- Share info surfaced in TUI and async notifications
- Async observability folder with `status.json`, `events.jsonl`, and `subagent-log-*.md`
- `subagent_status` tool for inspecting async run state
- Async TUI widget for background runs

### Changed

- Parallel mode auto-downgrades to sync when async:true is passed (with note in output)
- TUI now shows "parallel (no live progress)" label to set expectations
- Tools passed via agent config can include extension paths (forwarded via `--extension`)

### Fixed

- Chain mode now sums step durations instead of taking max (was showing incorrect total time)
- Async notifications no longer leak across pi sessions in different directories

## [0.1.0] - 2026-01-03

Initial release.

### Added

- Output truncation with configurable byte/line limits
- Real-time progress tracking (tools, tokens, duration)
- Debug artifacts (input, output, JSONL, metadata)
- Session-tied artifact storage for sync mode
- Per-step duration tracking for chains
