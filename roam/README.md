# Pi Subagents

Give background tasks to child agents without leaving your Pi Roam conversation. Install the full `@fitchmultz/pi-subagents` package so the plugin can load its shared engine.

Delegations appear as native transcript cards. Select the child’s name or Open button to read its transcript in the built-in `pi.subagents` pane. Keep that plugin enabled for direct opening. Pi Subagents adds no second bar or pane and works alongside `pi.agent-to-agent`.

Run controls and Intercom messages appear in the activity steps. Overseer pauses show the reason for review, and child reports arrive as messages in the main conversation.

Only the main conversation can delegate or manage runs. Children inherit the session location. Omit `cwd` on Official Roam 1.12.0; hosts with worker `moveLocation` accept absolute paths and paths relative to the parent's folder on the same machine (Roam workers do not expand `~`).
