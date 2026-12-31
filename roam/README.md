# Pi Subagents

Give background tasks to child agents without leaving your Pi Roam conversation. Install the full `@fitchmultz/pi-subagents` package so the plugin can load its shared engine.

In **Global Settings → Agent tools → Pi Subagents**, you can switch `delegate`, `agent_runs`, and `intercom` on or off independently. All three start enabled. **Agents pick their own tools** controls whether agents with Admin access can change this tool set. A project or session can override the inherited switches or disable the set there. Switching tools off does not stop running subagents or their reports.

This is separate from Roam’s built-in **Subagents** settings. To use only Fitch Pi’s subagent tools, leave **Start and message subagents** off there. Keep the built-in Subagents plugin (`pi.subagents`) enabled: select a child’s name or **Open** on a delegation card to read its transcript in Roam’s side pane. Pi Subagents adds no second bar or pane and works alongside `pi.agent-to-agent`.

Run controls and Intercom messages appear in the activity steps. Child reports arrive in the main conversation with run details when available. On Fitch Pi Roam, active delegated child runs keep retrying transient provider failures beyond the ordinary retry limit while preserving completed work, unless retries are disabled or the run is stopped; Official Roam 1.12.0 keeps its existing retry policy. On both hosts, a child that finishes without a complete visible final reply settles as unanswered (`No final reply.` or output-limit truncation) and stays in unhandled runs until reviewed or continued.

Only the main conversation can delegate or manage runs. Children inherit the session location. Omit `cwd` on Official Roam 1.12.0. Hosts that support moving a child accept absolute paths, paths relative to the parent's folder, and `~/` paths when the working machine can resolve its home folder.

For managed installs, Roam’s `pi.json` can set `kinds["fitchmultz.subagents.tools"].value.disabled` to a list of switch names (`delegate`, `agent_runs`, `intercom`, or `manage`). Add `"lock": true` to that kind’s entry to enforce the configured switches. Without a lock, a later change in Settings stands until the file value changes. Existing Intercom bridge and CLI configuration are unchanged.
