import { until } from "./process-observation.mjs";
import { isCompletionIdentity } from "./records.mjs";
import assert from "node:assert/strict";
import path from "node:path";

/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").SessionMessageEntry & {
 *   message: import("@earendil-works/pi-ai").ToolResultMessage,
 * }}
 */
export const isToolResultEntry = (entry) =>
  entry.type === "message" && entry.message.role === "toolResult";
/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").CustomMessageEntry}
 */
export const isCustomMessageEntry = (entry) => entry.type === "custom_message";

/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").SessionMessageEntry & {
 *   message: import("@earendil-works/pi-ai").AssistantMessage,
 * }}
 */
export const isAssistantEntry = (entry) =>
  entry.type === "message" && entry.message.role === "assistant";

/** The leading text block of a receipt, asserted loudly. */
export const contentText = (
  /** @type {{ content: { type?: string, text?: string }[] }} */ receipt,
) => {
  const [first] = receipt.content;
  assert.ok(first !== undefined && first.type === "text", "expected a text content block");
  return first.text ?? "";
};

/**
 * @param {Awaited<ReturnType<typeof import("./parent-session.mjs").openParentSession>> & {
 *   agentDir: string,
 *   fauxAssistantMessage: typeof import("@earendil-works/pi-ai").fauxAssistantMessage,
 *   runDetails: ReturnType<typeof import("./records.mjs").createRunDetails>["runDetails"],
 * }} fixture
 */
export function createHarness({
  manager,
  faux,
  fauxAssistantMessage,
  session,
  agentDir,
  runDetails,
}) {
  const resultEntries = (/** @type {string} */ id) =>
    manager
      .getEntries()
      .filter(isToolResultEntry)
      .filter((entry) => entry.message.toolCallId === id);
  const notices = () =>
    manager
      .getEntries()
      .filter(isCustomMessageEntry)
      .filter((entry) => entry.customType === "agent-completion");
  const call = async (
    /** @type {string} */ name,
    /** @type {import("@earendil-works/pi-ai").JsonObject} */ args,
    /** @type {string} */ id,
    /** @type {import("@earendil-works/pi-ai").FauxResponseStep} */ response = fauxAssistantMessage(
      "PARENT_LITERAL_FINISHED",
    ),
  ) => {
    faux.setResponses([
      fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id,
            name,
            arguments: args,
          },
        ],
        {
          stopReason: "toolUse",
        },
      ),
      response,
    ]);
    await session.prompt(`Fixture native tool invocation ${id}`);
    await session.waitForIdle();
    assert.equal(resultEntries(id).length, 1);
    const [found] = resultEntries(id);
    assert.ok(found !== undefined, `expected the tool result for ${id}`);
    return found.message;
  };

  const runsTool = () => {
    const tool = session.agent.state.tools.find((candidate) => candidate.name === "agent_runs");
    assert.ok(tool !== undefined, "expected the agent_runs tool");
    return tool;
  };

  const delegateTool = () => {
    const tool = session.agent.state.tools.find((candidate) => candidate.name === "delegate");
    assert.ok(tool !== undefined, "expected the delegate tool");
    return tool;
  };
  // Observe the canonical completion the parent actually receives, then inspect without a model turn.
  const settled = async (
    /** @type {import("@earendil-works/pi-ai").ToolResultMessage | import("@earendil-works/pi-agent-core").AgentToolResult<unknown> | string} */ receipt,
    /** @type {string} */ why = "canonical native completion reaches the parent",
  ) => {
    if (typeof receipt !== "string" && receipt.isError === true) {
      return receipt; // a rejected launch has no completion to observe
    }
    const id = typeof receipt === "string" ? receipt : runDetails(receipt).id;
    await until(
      () =>
        notices().some(
          (notice) => isCompletionIdentity(notice.details) && notice.details.id === id,
        ),
      why,
    );
    await session.waitForIdle();
    const signal = new AbortController().signal;
    return await runsTool().execute(`settled-${id}`, { action: "inspect", id }, signal);
  };

  const runDir = (/** @type {string} */ id) =>
    path.join(agentDir, "sessions/agent-runs", manager.getSessionId(), id);

  /** The first completion notice's content, asserted loudly. */
  const noticeContent = () => {
    const notice = notices()[0];
    assert.ok(notice !== undefined, "expected the completion notice");
    assert.ok(typeof notice.content === "string", "expected a text completion notice");
    return notice.content;
  };
  /** The completion notice for a run, asserted loudly. */
  const completionNotice = (/** @type {string} */ id) => {
    const notice = notices().find(
      (entry) => isCompletionIdentity(entry.details) && entry.details.id === id,
    );
    assert.ok(notice !== undefined, `expected the completion notice for ${id}`);
    assert.ok(typeof notice.content === "string", "expected a text completion notice");
    return notice.content;
  };
  return {
    resultEntries,
    notices,
    call,
    runsTool,
    delegateTool,
    settled,
    runDir,
    noticeContent,
    completionNotice,
  };
}
