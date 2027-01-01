import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { addAbortListener } from "node:events";
import { trySignalChildTree } from "../shared/post-exit-stdio-guard.ts";
import { createMessageReader, MAX_FRAME_SIZE_BYTES, writeFrame } from "./broker/framing.ts";
import { BoundedLineBuffer } from "./harness/line-buffer.ts";
import { READ_BATCH_READY, type RemoteBatch } from "./remote-protocol.ts";
import { shellQuote } from "./shell-quote.ts";
import { isRecord, nonNegativeInteger } from "./validation.ts";

export interface Exit {
  readonly error: ExecFileException | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly requested: boolean;
  readonly interruption: "timeout" | "cancelled" | undefined;
}
export type Reply = Readonly<Record<string, unknown>>;

export const NOT_INSTALLED = 44;
export const DETACH_PRIVATE_SSH = process.platform !== "win32";
const SSH_FAILED = 255;
const NOT_RUN: ReadonlyMap<unknown, string> = new Map([
  [NOT_INSTALLED, "its pi-subagents has no cross-device command; update pi-subagents there"],
  [127, "node is not on the PATH of its SSH commands"],
]);

export function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.trim() ?? "";
}

export function replyOf({ stdout }: Exit): Reply | undefined {
  try {
    const reply: unknown = JSON.parse(lastLine(stdout));
    return isRecord(reply) && reply["version"] === 1 ? reply : undefined;
  } catch {
    return undefined;
  }
}

export function noReply({ error, stderr, requested, interruption }: Exit): {
  readonly reason: string;
  readonly unreachable: boolean;
  readonly ran: boolean;
} {
  const words = lastLine(stderr)
    .slice(0, 200)
    .replace(/^ssh: /, "");
  const notRun = NOT_RUN.get(error?.code);
  if (notRun !== undefined) {
    return { reason: notRun, unreachable: false, ran: false };
  }
  if (error?.code === SSH_FAILED) {
    return { reason: words === "" ? "ssh failed" : words, unreachable: true, ran: requested };
  }
  return {
    reason: words === "" ? stopReason(error, interruption) : words,
    unreachable: false,
    ran: requested,
  };
}

function stopReason(error: ExecFileException | null, interruption: Exit["interruption"]): string {
  if (interruption === "timeout") {
    return "ssh timed out";
  }
  if (interruption === "cancelled") {
    return "The operation was aborted";
  }
  if (typeof error?.signal === "string") {
    return `ssh was stopped by ${error.signal}`;
  }
  if (typeof error?.code === "number") {
    return `exit status ${error.code}`;
  }
  return error?.message ?? "unreadable reply";
}

export function privateSshStop(child: ChildProcess): () => void {
  if (!DETACH_PRIVATE_SSH) {
    return () => {
      child.kill();
    };
  }
  let stopping = false;
  return () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    stopping = true;
    // libuv can reap several children before delivering their exit callbacks.
    // Let those callbacks finish before using the leader's numeric group ID.
    setImmediate(() => {
      if (child.exitCode === null && child.signalCode === null) {
        trySignalChildTree(child, "SIGKILL");
      }
    });
  };
}

type SshOutput = Pick<Exit, "error" | "stdout" | "stderr">;

export function stopSshRequest(child: ChildProcess, stop: () => void): void {
  stop();
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export function startSshRequest(
  args: readonly string[],
  maxBuffer: number,
  privateTransport: boolean,
): {
  readonly child: ChildProcess;
  readonly output: Promise<SshOutput>;
  readonly stop: () => void;
} {
  const output = Promise.withResolvers<SshOutput>();
  if (!privateTransport || !DETACH_PRIVATE_SSH) {
    const child = execFile(
      "ssh",
      args,
      { encoding: "utf8", killSignal: "SIGKILL", maxBuffer },
      (error, stdout, stderr) => output.resolve({ error, stdout, stderr }),
    );
    const stop = () => {
      child.kill("SIGKILL");
    };
    return { child, output: output.promise, stop };
  }

  // execFile does not support detached. Only private transports own a group:
  // a normal ControlPersist connection can leave a shared proxy in the original group.
  const child = spawn("ssh", args, { detached: true, stdio: "pipe" });
  const stop = privateSshStop(child);
  const stdout = new BoundedLineBuffer(maxBuffer);
  const stderr = new BoundedLineBuffer(maxBuffer);
  let error: ExecFileException | null = null;
  child.on("error", (cause) => {
    error ??= cause;
  });
  for (const [stream, buffer] of [
    [child.stdout, stdout],
    [child.stderr, stderr],
  ] as const) {
    stream.on("data", (chunk: Buffer) => {
      if (!buffer.append(chunk)) {
        error ??= new Error("ssh output exceeded its limit");
        stopSshRequest(child, stop);
      }
    });
  }
  child.once("close", (code, signal) => {
    if (error === null && code !== 0) {
      error = new Error("ssh failed");
      if (code !== null) {
        error.code = code;
      }
      if (signal !== null) {
        error.signal = signal;
      }
    }
    output.resolve({ error, stdout: stdout.take() ?? "", stderr: stderr.take() ?? "" });
  });
  return { child, output: output.promise, stop };
}

export function readDeviceBatchCommand(paths: readonly string[]): string {
  const script = [
    `for cli in ${paths.join(" ")}; do test -f "$cli" && break; done`,
    `test -f "$cli" || exit ${NOT_INSTALLED}`,
    `reader="\${cli%/*}/read-batch.js"`,
    // Let the framed request travel while Node starts, without promising a mode on hosts without Node.
    `if [ -f "$reader" ]; then command -v node >/dev/null 2>&1 || exit 127; printf '%s\\n' ${shellQuote(READ_BATCH_READY.trimEnd())} || exit; exec node "$reader"; fi`,
    `echo`,
    `exec node "$cli"`,
  ].join("; ");
  return `exec sh -c ${shellQuote(script)}`;
}

/** Run one read-only SSH channel. Legacy helpers get one JSON request followed by EOF. */
export async function readDeviceBatch(
  args: readonly string[],
  request: RemoteBatch,
  receive: (index: number, reply: Reply) => void,
  timeout: AbortSignal,
  signal?: AbortSignal,
): Promise<Exit> {
  signal?.throwIfAborted();
  const abort = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const ssh = spawn("ssh", args, { stdio: "pipe" });
  const limit = (request.requests.length + 1) * MAX_FRAME_SIZE_BYTES;
  const stdout = new BoundedLineBuffer(limit);
  const stderr = new BoundedLineBuffer(limit);
  let error: ExecFileException | null = null;
  let interruption: Exit["interruption"];
  let prefix = "";
  let mode: "waiting" | "legacy" | "framed" = "waiting";
  let stopped = false;
  const seen = new Set<number>();
  const result = Promise.withResolvers<Exit>();

  function stop(cause?: ExecFileException): void {
    error ??= cause ?? null;
    if (!stopped) {
      stopped = true;
      // Give the owned channel EOF, even when its stdin is held by a mux master.
      ssh.stdin.destroy();
      ssh.stdout.destroy();
      ssh.stderr.destroy();
      // Never signal a shared ControlMaster or process group.
      ssh.kill("SIGKILL");
    }
  }
  function complete(): boolean {
    return seen.size === request.requests.length;
  }
  const frames = createMessageReader(
    (message) => {
      if (!isRecord(message) || message["version"] !== 1) {
        throw new Error("Invalid remote last-message frame");
      }
      const { index, reply } = message;
      if (!nonNegativeInteger(index) || index >= request.requests.length) {
        throw new Error("Invalid remote last-message frame index");
      }
      if (seen.has(index)) {
        return;
      }
      if (!isRecord(reply) || reply["version"] !== 1) {
        throw new Error("Invalid remote last-message reply");
      }
      seen.add(index);
      receive(index, reply);
      if (complete()) {
        // The indexed replies are authoritative. Leave EOF and bounded SSH cleanup
        // running; neither the remote exit status nor a mux shutdown can change them.
        if (!ssh.stdin.destroyed) {
          ssh.stdin.end();
        }
        result.resolve({
          error: null,
          requested: true,
          interruption: undefined,
          stdout: "",
          stderr: "",
        });
      }
    },
    stop,
    MAX_FRAME_SIZE_BYTES,
    () => stopped || abort.aborted || complete(),
  );

  const cancellation = addAbortListener(abort, () => {
    interruption = abort.reason === timeout.reason ? "timeout" : "cancelled";
    stop();
  });
  ssh.on("error", stop);
  ssh.stdin.on("error", () => {
    // The channel may have exited before reading stdin; its exit status says why.
  });
  ssh.stdout.on("error", stop);
  ssh.stderr.on("error", stop);
  ssh.stderr.on("data", (chunk: Buffer) => {
    if (!stderr.append(chunk)) {
      stop(new Error("ssh output exceeded its limit"));
    }
  });
  ssh.stdout.on("data", (chunk: Buffer) => {
    if (stopped || abort.aborted || complete()) {
      return;
    }
    let body = chunk;
    if (mode === "waiting") {
      const lf = chunk.indexOf(10);
      const end = lf === -1 ? chunk.length : lf + 1;
      if (prefix.length + end > READ_BATCH_READY.length) {
        stop(new Error("Invalid remote last-message readiness line"));
        return;
      }
      prefix += chunk.toString("latin1", 0, end);
      if (lf === -1) {
        if (!READ_BATCH_READY.startsWith(prefix)) {
          stop(new Error("Invalid remote last-message readiness line"));
        }
        return;
      }
      if (prefix === READ_BATCH_READY) {
        mode = "framed";
        try {
          writeFrame(ssh.stdin, JSON.stringify(request));
        } catch (cause) {
          stop(cause instanceof Error ? cause : new Error("Cannot write last-message request"));
          return;
        }
      } else if (prefix === "\n") {
        mode = "legacy";
        ssh.stdin.end(JSON.stringify(request));
      } else {
        stop(new Error("Invalid remote last-message readiness line"));
        return;
      }
      body = chunk.subarray(end);
    }
    if (mode === "framed") {
      frames(body);
    } else if (!stdout.append(body)) {
      stop(new Error("ssh output exceeded its limit"));
    }
  });
  ssh.stdout.once("end", () => {
    if (mode === "framed" && !complete() && !stopped) {
      frames.finish();
    }
  });
  ssh.once("close", (code, killSignal) => {
    cancellation[Symbol.dispose]();
    if (error === null && code !== 0) {
      error = new Error("ssh failed");
      if (code !== null) {
        error.code = code;
      }
      if (killSignal !== null) {
        error.signal = killSignal;
      }
    } else if (error === null && mode === "framed" && !complete()) {
      error = new Error("Incomplete remote last-message batch");
    }
    result.resolve({
      error,
      requested: mode !== "waiting",
      interruption,
      stdout: stdout.take() ?? "",
      stderr: stderr.take() ?? "",
    });
  });
  return result.promise;
}
