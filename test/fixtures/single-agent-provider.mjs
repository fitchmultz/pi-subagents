import fs from "node:fs";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { loadNativeAI } from "../support/native-host.ts";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import writeFileAtomic from "write-file-atomic";
import { traceReadSync, traceReaddirSync } from "../support/strict-fixture-fs.ts";

/** @param {unknown} value */
function utf8Text(value) {
  if (typeof value === "string") {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  }
  return;
}

const DELAYED_LF_MARKER = "CHILD_LITERAL_RESULT:DELAYED_LF_LITERAL";

/**
 * @param {unknown} data
 * @returns {string | Uint8Array | undefined}
 */
function delayedLfPayload(data) {
  if (typeof data !== "string" && !ArrayBuffer.isView(data)) {
    return;
  }
  const text = utf8Text(data);
  if (text === undefined || !text.includes(DELAYED_LF_MARKER) || !text.endsWith("\n")) {
    return;
  }
  if (typeof data === "string") {
    return data.slice(0, -1);
  }
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(0, -1);
}

/**
 * @typedef {{
 *   offset?: number | null,
 *   length?: number | null,
 *   position?: number | null,
 * }} WriteSyncOptions
 */

/**
 * @typedef {{
 *   offset: number,
 *   length: number,
 *   position: number | null,
 * }} BufferWriteWindow
 */

/**
 * @param {NodeJS.ArrayBufferView} data
 * @param {number | null | WriteSyncOptions | undefined} offsetOrOptions
 * @param {number | BufferEncoding | null | undefined} lengthOrEncoding
 * @param {number | null | undefined} position
 * @returns {BufferWriteWindow}
 */
function bufferWriteWindow(data, offsetOrOptions, lengthOrEncoding, position) {
  if (typeof offsetOrOptions === "object") {
    const options = offsetOrOptions ?? {};
    const offset = options.offset ?? 0;
    const length = typeof options.length === "number" ? options.length : data.byteLength - offset;
    return { offset, length, position: options.position ?? null };
  }
  const offset = offsetOrOptions ?? 0;
  const length = typeof lengthOrEncoding === "number" ? lengthOrEncoding : data.byteLength - offset;
  return { offset, length, position: position ?? null };
}

/**
 * @param {typeof fs.writeSync} writeSync
 * @param {() => void} restore
 * @param {number} fd
 * @param {string} data
 * @param {number | null | undefined} position
 * @param {BufferEncoding | null | undefined} encoding
 * @returns {number}
 */
function writeStringWithDelayedLf(writeSync, restore, fd, data, position, encoding) {
  const payload = delayedLfPayload(data);
  if (payload === undefined) {
    return writeSync(fd, data, position, encoding);
  }
  restore();
  const body = typeof payload === "string" ? payload : data;
  const written = writeSync(fd, body, position, encoding);
  return (
    written +
    Buffer.byteLength(data, encoding ?? undefined) -
    Buffer.byteLength(body, encoding ?? undefined)
  );
}

/**
 * @param {typeof fs.writeSync} writeSync
 * @param {() => void} restore
 * @param {number} fd
 * @param {NodeJS.ArrayBufferView} data
 * @param {BufferWriteWindow} window
 * @returns {number}
 */
function writeBufferWithDelayedLf(writeSync, restore, fd, data, window) {
  const slice = new Uint8Array(data.buffer, data.byteOffset + window.offset, window.length);
  const text = slice.length > 0 ? utf8Text(slice) : undefined;
  if (text !== undefined && text.includes(DELAYED_LF_MARKER) && text.endsWith("\n")) {
    restore();
    writeSync(fd, data, window.offset, window.length - 1, window.position);
    return window.length;
  }
  return writeSync(fd, data, window.offset, window.length, window.position);
}

/**
 * Withhold the terminal LF synchronously on whichever path or descriptor the host
 * writes the marked assistant record through, even for a descriptor opened earlier.
 */
function withholdTerminalLf() {
  const append = fs.appendFileSync;
  const write = fs.writeFileSync;
  const writeSync = fs.writeSync;
  const restore = () => {
    fs.appendFileSync = append;
    fs.writeFileSync = write;
    fs.writeSync = writeSync;
    syncBuiltinESMExports();
  };
  /** @type {typeof fs.appendFileSync} */
  const delayedAppend = (target, data, options) => {
    const payload = delayedLfPayload(data);
    if (payload !== undefined) {
      restore();
      append(target, payload, options);
      return;
    }
    append(target, data, options);
  };
  /** @type {typeof fs.writeFileSync} */
  const delayedWrite = (target, data, options) => {
    const payload = delayedLfPayload(data);
    if (payload !== undefined) {
      restore();
      write(target, payload, options);
      return;
    }
    write(target, data, options);
  };
  /**
   * @param {number} fd
   * @param {string | NodeJS.ArrayBufferView} data
   * @param {number | null | WriteSyncOptions} [offsetOrOptions]
   * @param {number | BufferEncoding | null} [lengthOrEncoding]
   * @param {number | null} [position]
   * @returns {number}
   */
  const delayedWriteSync = (fd, data, offsetOrOptions, lengthOrEncoding, position) => {
    if (typeof data === "string") {
      const encoding =
        typeof lengthOrEncoding === "string" || lengthOrEncoding === null
          ? lengthOrEncoding
          : undefined;
      const stringPosition =
        typeof offsetOrOptions === "number" || offsetOrOptions === null
          ? offsetOrOptions
          : undefined;
      return writeStringWithDelayedLf(writeSync, restore, fd, data, stringPosition, encoding);
    }
    const window = bufferWriteWindow(data, offsetOrOptions, lengthOrEncoding, position);
    return writeBufferWithDelayedLf(writeSync, restore, fd, data, window);
  };
  fs.appendFileSync = delayedAppend;
  fs.writeFileSync = delayedWrite;
  fs.writeSync = delayedWriteSync;
  syncBuiltinESMExports();
}

// Observe the actual runner's synchronous command scans, not a replacement Actor.
function commandIO(/** @type {string} */ root) {
  const original = { open: fs.openSync, close: fs.closeSync };
  const birthReads = mock.method(childProcess, "execFile");
  const parent = String(process.ppid);
  let freezeParentTick = process.env.SINGLE_AGENT_PARENT_EOF === "1";
  /** @type {Map<number, { file: string, opens: number, bytes: number }>} */
  const descriptors = new Map();
  /** @type {{ file: string, opens: number, bytes: number }[]} */ let reads = [];
  /** @type {typeof fs.openSync} */
  const tracedOpen = (file, flags, mode) => {
    const fd = original.open(file, flags, mode);
    if (typeof file === "string" && file.endsWith("/attachment.json") && flags === "r") {
      // Publish after the check has had a chance to start its birth query.
      queueMicrotask(() => {
        if (freezeParentTick) {
          freezeParentTick = false;
          const now = performance.now();
          performance.now = () => now;
        }
        const parentBirthReads = birthReads.mock.calls.filter(
          ({ arguments: [command, args] }) =>
            typeof command === "string" &&
            path.basename(command) === "ps" &&
            Array.isArray(args) &&
            args.includes(parent),
        ).length;
        fs.appendFileSync(
          path.join(root, "actor-ticks.jsonl"),
          JSON.stringify({ pid: process.pid, parentBirthReads }) + "\n",
        );
      });
    }
    if (typeof file === "string" && file.includes("/commands/") && flags === "r") {
      const count = { file: path.basename(file), opens: 1, bytes: 0 };
      reads.push(count);
      descriptors.set(fd, count);
    }
    return fd;
  };
  traceReadSync((fd, bytes) => {
    const count = descriptors.get(fd);
    if (count !== undefined) {
      count.bytes += bytes;
    }
  });
  /** @param {number} fd */
  const tracedClose = (fd) => {
    descriptors.delete(fd);
    original.close(fd);
  };
  traceReaddirSync((directory) => {
    if (typeof directory === "string" && directory.endsWith("/commands")) {
      // pending() and admission finish synchronously before this microtask runs.
      queueMicrotask(() => {
        fs.appendFileSync(
          path.join(root, "command-polls.jsonl"),
          JSON.stringify({ pid: process.pid, reads }) + "\n",
        );
        reads = [];
      });
    }
  });
  fs.openSync = tracedOpen;
  fs.closeSync = tracedClose;
  syncBuiltinESMExports();
}

// Observe the byte ranges the actual actor reads from its native child journal.
function journalIO(/** @type {string} */ root) {
  const original = { open: fs.openSync, close: fs.closeSync };
  /** @type {Map<number, string>} */
  const journals = new Map();
  /** @type {typeof fs.openSync} */
  const tracedOpen = (file, flags, mode) => {
    const fd = original.open(file, flags, mode);
    if (typeof file === "string" && file.includes("/agent-runs/") && file.endsWith(".jsonl")) {
      journals.set(fd, file);
    }
    return fd;
  };
  traceReadSync((fd, count, position) => {
    const file = journals.get(fd);
    if (file !== undefined) {
      fs.appendFileSync(
        path.join(root, "journal-reads.jsonl"),
        JSON.stringify({ pid: process.pid, file, position: position ?? null, count }) + "\n",
      );
    }
  });
  /** @param {number} fd */
  const tracedClose = (fd) => {
    journals.delete(fd);
    original.close(fd);
  };
  fs.openSync = tracedOpen;
  fs.closeSync = tracedClose;
  syncBuiltinESMExports();
}

function shellIO(/** @type {string} */ root) {
  const open = fs.openSync;
  /** @type {{ opens: string[], scans: number } | undefined} */ let pending;
  const observe = () => {
    if (!pending) {
      pending = { opens: [], scans: 0 };
      queueMicrotask(() => {
        fs.appendFileSync(path.join(root, "shell-polls.jsonl"), JSON.stringify(pending) + "\n");
        pending = undefined;
      });
    }
    return pending;
  };
  /** @type {typeof fs.openSync} */
  const tracedOpen = (file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (typeof file === "string" && file.includes("/shells/") && flags === "r") {
      observe().opens.push(path.basename(file));
    }
    return fd;
  };
  traceReaddirSync((directory) => {
    if (typeof directory === "string" && directory.includes("/shells/")) {
      observe().scans++;
    }
  });
  fs.openSync = tracedOpen;
  syncBuiltinESMExports();
}

export default async function fixture(
  /** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI} */ pi,
) {
  const packageDir = process.env.PI_PACKAGE_DIR;
  if (packageDir === undefined) {
    throw new Error("PI_PACKAGE_DIR is required");
  }
  const { contentText, fauxProvider, fauxAssistantMessage, getCurrentTools } =
    await loadNativeAI(packageDir);
  const root = process.env.SINGLE_AGENT_TEST_ROOT;
  if (root === undefined) {
    throw new Error("SINGLE_AGENT_TEST_ROOT is required");
  }
  if (process.env.SINGLE_AGENT_COMMAND_IO === "1") {
    commandIO(root);
  }
  if (process.env.SINGLE_AGENT_JOURNAL_IO === "1") {
    journalIO(root);
  }
  if (
    process.env.SINGLE_AGENT_PARK_CLOCK === "park-shells" &&
    /runner\.[jt]s$/.test(process.argv[1] ?? "")
  ) {
    shellIO(root);
  }
  const parkClock = process.env.SINGLE_AGENT_PARK_CLOCK;
  if (
    parkClock !== undefined &&
    parkClock.startsWith("park") &&
    /runner\.[jt]s$/.test(process.argv[1] ?? "")
  ) {
    /**
     * The fork's working-session save participation event; official Pi types do not
     * export it yet, so the handler below is registered through a narrowed on().
     * @typedef {object} OfficialHostSaveShape
     * @property {AbortSignal} signal
     * @property {unknown} boundary
     * @property {(message: string) => void} invalidate
     * @property {(name: string, details: unknown) => void} appendEntry
     */
    /** @typedef {Extract<import("@earendil-works/pi-coding-agent").ExtensionEvent, { type: "working_session_save" }>} NativeSaveEvent */
    /** @typedef {[NativeSaveEvent] extends [never] ? OfficialHostSaveShape : NativeSaveEvent} ParkSaveEvent */
    const onParkSave =
      /** @type {(name: "working_session_save", handler: (event: ParkSaveEvent) => Promise<void> | void) => void} */ (
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- QX-006: the selected fork implements this native save participation event.
        /** @type {unknown} */ (pi.on.bind(pi))
      );
    // Parking scenarios accelerate the runner's clock; park-shells pins exact idle boundaries.
    const now = performance.now.bind(performance);
    const advanced = path.join(root, "advance-clock");
    /** @type {number | undefined} */ let from;
    /** @type {number | undefined} */ let pinned;
    // A real save participant appends during preparation, changing the leaf being captured.
    let saves = 0;
    onParkSave("working_session_save", async (event) => {
      saves += 1;
      if (saves === 1 && /^park-(orphan|command)$/.test(parkClock)) {
        // The first save blocks until the test releases it or the acquisition is cancelled.
        fs.writeFileSync(path.join(root, "save-held"), "");
        while (!event.signal.aborted && !fs.existsSync(path.join(root, "release-save"))) {
          await delay(20);
        }
        return;
      }
      if (saves > 1 && parkClock === "park-failed") {
        // Fail only the final capture, after the actor committed to exit.
        event.invalidate("fixture final capture refused");
      }
      // The journal is much larger than a compact parked snapshot after these saves.
      event.appendEntry("park-fixture-save", {
        boundary: event.boundary,
        padding: "x".repeat(96 * 1024),
      });
    });
    performance.now = () => {
      if (parkClock === "park-shells" && fs.existsSync(advanced)) {
        from ??= now();
        const elapsed = fs.readFileSync(advanced, "utf8");
        if (elapsed !== "") {
          // Integer origins keep pinned idle intervals exact across floating-point boundaries.
          pinned ??= Math.ceil(from + (now() - from) * 1000);
          queueMicrotask(() => {
            writeFileAtomic.sync(path.join(root, "clock-advanced"), elapsed, { fsync: false });
          });
          return pinned + Number(elapsed);
        }
      }
      from ??= fs.existsSync(advanced) ? now() : undefined;
      if (from !== undefined && now() - from > 1200) {
        // The runner itself has now read a clock 20 accelerated minutes past the request.
        fs.writeFileSync(path.join(root, "clock-advanced"), "");
      }
      return from === undefined ? now() : from + (now() - from) * 1000;
    };
  }
  if (process.env.SINGLE_AGENT_DROP_HINTS === "1") {
    const watch = fs.watch;
    mock.method(
      fs,
      "watch",
      (
        /** @type {import("node:fs").PathLike} */ target,
        /** @type {import("node:fs").WatchOptions | BufferEncoding | "buffer" | null | undefined} */ options,
      ) => {
        fs.appendFileSync(path.join(root, "lost-hint-watches.jsonl"), `${process.pid}\n`);
        if (options === undefined) {
          return watch(target);
        }
        return watch(target, options, () => {
          // Intentionally drop native change hints; the actor must recover by polling.
        });
      },
    );
    syncBuiltinESMExports();
  }
  pi.on("session_start", (_event, ctx) => {
    fs.appendFileSync(
      path.join(root, "native-actor-starts.jsonl"),
      JSON.stringify({
        pid: process.pid,
        sessionId: ctx.sessionManager.getSessionId(),
      }) + "\n",
    );
  });
  const provider = fauxProvider({
    provider: "single-agent-fixture",
    models: [
      { id: "literal-model", reasoning: true },
      { id: "literal-model:high", reasoning: true },
      { id: "literal-model:exacto", reasoning: true },
      { id: "nested/model", reasoning: true },
    ],
  });
  const publishRequest = async (
    /** @type {{ prompt?: string | undefined } & Record<string, unknown>} */ request,
    /** @type {AbortSignal | undefined} */ signal,
  ) => {
    const body = JSON.stringify(request);
    if (request.prompt === "HOLD:second") {
      const split = Math.floor(body.length / 2);
      /** @type {[string, string][]} */
      const stages = [
        ["prefix", body.slice(0, split)],
        ["body", body.slice(split)],
      ];
      for (const [stage, chunk] of stages) {
        fs.appendFileSync(path.join(root, "requests.jsonl"), chunk);
        fs.writeFileSync(path.join(root, `request-${stage}`), "written");
        while (!fs.existsSync(path.join(root, `release-request-${stage}`))) {
          if (signal?.aborted === true) {
            return;
          }
          // Hold actual request bytes on disk until the parent observes this publication stage.
          await delay(15);
        }
      }
      fs.appendFileSync(path.join(root, "requests.jsonl"), "\n");
    } else {
      fs.appendFileSync(path.join(root, "requests.jsonl"), body + "\n");
    }
  };
  const holdUntilReleased = async (
    /** @type {string} */ name,
    /** @type {AbortSignal | undefined} */ signal,
  ) => {
    while (!fs.existsSync(path.join(root, `release-${name}`))) {
      if (signal?.aborted === true) {
        return false;
      }
      await delay(15);
    }
    return true;
  };
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolCallId === "usage-step-0") {
      fs.writeFileSync(path.join(root, "usage-tool-started"), "");
      await holdUntilReleased("usage", ctx.signal);
    }
  });
  // Pi projects custom messages as user messages. Identify sibling cues before
  // projection, but read the prompt (including real job wakes) from the request.
  /** @type {Map<number, string>} */
  const siblingCues = new Map();
  pi.on("context", ({ messages }) => {
    siblingCues.clear();
    for (const message of messages) {
      if (message.role === "custom" && message.customType === "intercom-siblings") {
        siblingCues.set(message.timestamp, contentText(message.content, ""));
      }
    }
  });
  const respond = async (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
    /** @type {import("@earendil-works/pi-ai").SimpleStreamOptions | undefined} */ options,
    /** @type {import("@earendil-works/pi-ai").FauxProviderState} */ _state,
    /** @type {import("@earendil-works/pi-ai").Model<string>} */ model,
  ) => {
    const user = context.messages.findLast(
      (message) =>
        message.role === "user" &&
        siblingCues.get(message.timestamp) !== contentText(message.content, ""),
    );
    const prompt = user?.role === "user" ? contentText(user.content, "") : undefined;
    await publishRequest(
      {
        pid: process.pid,
        cwd: process.cwd(),
        sessionId: process.env.PI_SESSION_ID,
        root: process.env.PI_INTERCOM_ROOT_SESSION_ID,
        parent: process.env.PI_INTERCOM_PARENT_SESSION_ID,
        prompt,
        context: context.messages,
        thinking: options?.reasoning,
        nativeThinking: pi.getThinkingLevel(),
        model: model.id,
        tools: pi.getAllTools().map((tool) => tool.name),
        declared: getCurrentTools(context.messages).map((tool) => tool.name),
      },
      options?.signal,
    );
    const hold = /^HOLD:([a-z]+)/.exec(prompt ?? "")?.[1];
    if (prompt === "DELAYED_LF_LITERAL") {
      withholdTerminalLf();
    }
    if (hold !== undefined && !(await holdUntilReleased(hold, options?.signal))) {
      return fauxAssistantMessage("PARTIAL_BEFORE_ABORT", { stopReason: "aborted" });
    }
    return prompt === "EXPOSURE_PROBE" ? exposureAnswer(context) : answer(context, prompt);
  };
  const cwdAnswer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
    /** @type {string} */ prompt,
  ) => {
    const results = context.messages
      .filter((message) => message.role === "toolResult")
      .filter((message) => message.toolCallId.startsWith(prompt));
    if (results.length === 0) {
      return fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id: `${prompt}-first`,
            name: prompt === "CWD_CHANGE_AND_READ" ? "change_dir" : "read",
            arguments:
              prompt === "CWD_CHANGE_AND_READ"
                ? { path: path.join(root, "changed") }
                : { path: "marker.txt" },
          },
        ],
        { stopReason: "toolUse" },
      );
    }
    if (prompt !== "CWD_READ_FIRST" && !results.some((m) => m.toolName === "bash")) {
      return fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id: `${prompt}-bash`,
            name: "bash",
            arguments: { command: "pwd; cat marker.txt" },
          },
        ],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage(JSON.stringify(results));
  };
  const usageAnswer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
  ) => {
    const steps = context.messages.filter(
      (message) => message.role === "toolResult" && message.toolCallId.startsWith("usage-step-"),
    ).length;
    return steps < 34
      ? fauxAssistantMessage(
          [
            {
              type: "toolCall",
              id: `usage-step-${steps}`,
              name: "read",
              arguments: { path: "AGENTS.md" },
            },
          ],
          { stopReason: "toolUse" },
        )
      : fauxAssistantMessage("CHILD_LITERAL_RESULT:USAGE_LITERAL");
  };
  const customBashAnswer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
  ) => {
    const result = context.messages.findLast(
      (m) => m.role === "toolResult" && m.toolName === "bash",
    );
    return fauxAssistantMessage(
      result
        ? JSON.stringify(result)
        : [
            {
              type: "toolCall",
              id: "custom-bash",
              name: "bash",
              arguments: { command: "CUSTOM_UNTOUCHED_COMMAND" },
            },
          ],
      result ? {} : { stopReason: "toolUse" },
    );
  };
  // Starts work that ends only when the test releases it, then ends the turn at once.
  const backgroundAnswer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
    /** @type {string} */ prompt,
  ) => {
    if (prompt === "BACKGROUND_GUIDED") {
      return fauxAssistantMessage(`CHILD_LITERAL_RESULT:${prompt}`);
    }
    if (
      context.messages.some(
        (message) => message.role === "toolResult" && message.toolCallId === "background-start",
      )
    ) {
      return fauxAssistantMessage("BACKGROUND_INTERIM");
    }
    const command = "while [ ! -e ../release-job ]; do sleep 0.05; done; echo JOB_DONE";
    return fauxAssistantMessage(
      [
        prompt === "BACKGROUND_SCRIPT"
          ? {
              type: "toolCall",
              id: "background-start",
              name: "codemode",
              arguments: {
                code: `// @options: {"background": true}\nawait tools.bash({ command: ${JSON.stringify(command)} });\nreturn "SCRIPT_DONE";`,
              },
            }
          : {
              type: "toolCall",
              id: "background-start",
              name: "background_command",
              arguments: { action: "start", command },
            },
      ],
      { stopReason: "toolUse" },
    );
  };
  // Calls the probe tool, after a tool_search load when the request does not declare it.
  const exposureAnswer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
  ) => {
    const result = context.messages.findLast((message) => message.role === "toolResult");
    if (result?.toolName === "exposure_probe") {
      return fauxAssistantMessage(JSON.stringify(result.content));
    }
    const declared = getCurrentTools(context.messages).some(
      (tool) => tool.name === "exposure_probe",
    );
    if (!declared && result !== undefined) {
      return fauxAssistantMessage(`EXPOSURE_PROBE_UNREACHABLE:${JSON.stringify(result.content)}`);
    }
    return fauxAssistantMessage(
      [
        declared
          ? { type: "toolCall", id: "exposure-call", name: "exposure_probe", arguments: {} }
          : {
              type: "toolCall",
              id: "exposure-load",
              name: "tool_search",
              arguments: { query: "exposure_probe" },
            },
      ],
      { stopReason: "toolUse" },
    );
  };
  const answer = (
    /** @type {import("@earendil-works/pi-ai").TranscriptContext} */ context,
    /** @type {string | undefined} */ prompt,
  ) => {
    if (prompt !== undefined && /^(CWD|BACKGROUND)_/.test(prompt)) {
      return prompt.startsWith("CWD_")
        ? cwdAnswer(context, prompt)
        : backgroundAnswer(context, prompt);
    }
    if (prompt === "CUSTOM_BASH_LITERAL") {
      return customBashAnswer(context);
    }
    if (
      prompt === "BASH_HOLD_LITERAL" &&
      !context.messages.some(
        (message) => message.role === "toolResult" && message.toolName === "bash",
      )
    ) {
      return fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id: "owned-native-shell",
            name: "bash",
            arguments: {
              command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "ticker.mjs"))}`,
            },
          },
        ],
        { stopReason: "toolUse" },
      );
    }
    if (prompt === "USAGE_LITERAL") {
      return usageAnswer(context);
    }
    if (prompt === "FAIL_LITERAL") {
      return fauxAssistantMessage("ERROR_PARTIAL_LITERAL", {
        stopReason: "error",
        errorMessage: "CONTROLLED_MODEL_FAILURE",
      });
    }
    if (prompt === "LONG_LITERAL") {
      return fauxAssistantMessage("😀雪".repeat(20000) + "END_LITERAL");
    }
    if (
      prompt === "NESTED_LITERAL" &&
      !context.messages.some(
        (message) => message.role === "toolResult" && message.toolName === "nested_probe",
      )
    ) {
      return fauxAssistantMessage(
        [{ type: "toolCall", name: "nested_probe", id: "nested-probe", arguments: {} }],
        { stopReason: "toolUse" },
      );
    }
    if (prompt === "RECALL_LITERAL") {
      const found = context.messages.some(
        (message) =>
          message.role === "toolResult" &&
          message.toolName === "delegate" &&
          JSON.stringify(message.content).includes("CALIBRATION_7391"),
      );
      return fauxAssistantMessage(found ? "RECALLED_CALIBRATION_7391" : "CALIBRATION_MISSING");
    }
    return fauxAssistantMessage(`CHILD_LITERAL_RESULT:${prompt ?? ""}`);
  };
  const inheritedProvider = fauxProvider({
    provider: "single-agent-parent",
    models: [{ id: "parent-model", reasoning: true }],
  });
  for (const selected of [provider, inheritedProvider]) {
    selected.setResponses(Array.from({ length: 100 }, () => respond));
    pi.registerProvider(selected.provider);
  }
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") {
      return;
    }
    return {
      message: {
        ...event.message,
        usage: {
          input: 3,
          output: 5,
          cacheRead: 13,
          cacheWrite: 1,
          totalTokens: 22,
          reasoning: 2,
          cacheWrite1h: 1,
          cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
        },
      },
    };
  });
  // A direct extension tool: every request declares it unless the settings say otherwise.
  pi.registerTool({
    name: "exposure_probe",
    label: "Exposure probe",
    description: "Return the exposure probe literal",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () =>
      Promise.resolve({
        content: [{ type: "text", text: "EXPOSURE_PROBE_CALLED" }],
        details: undefined,
      }),
  });
  pi.registerTool({
    name: "nested_probe",
    label: "Nested probe",
    description: "Exercise the actual nested native tool boundary",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_id, _args, _signal, _onUpdate, toolContext) => {
      const result = await toolContext.executeTool("delegate", {
        prompt: "UNAUTHORIZED_NESTED_CHILD",
      });
      writeFileAtomic.sync(path.join(root, "nested-result.json"), JSON.stringify(result));
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
    },
  });
}
