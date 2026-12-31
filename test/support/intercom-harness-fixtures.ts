import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { json, text } from "./assertions.ts";
import { deferCleanup, removeTempDir } from "./cleanup.ts";

const sourceRoot = new URL("../../src/pi-intercom/", import.meta.url);

export function harnessScript(harness: string, filename: string): string {
  return fileURLToPath(new URL(`${harness}/${filename}.ts`, sourceRoot));
}

export function harnessTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(text(process.env["HOME"]), "harness-"));
  deferCleanup(t, () => removeTempDir(dir));
  return dir;
}

export function spawnHarnessProcess(
  t: TestContext,
  args: string[],
): { proc: ChildProcessWithoutNullStreams; closed: Promise<unknown[]> } {
  const proc = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  proc.stdin.on("error", () => {
    // Test input may outlive a deliberately closed child.
  });
  proc.stderr.resume();
  const closed = once(proc, "close");
  deferCleanup(t, async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
    }
    await closed;
  });
  return { proc, closed };
}

export async function harnessControlServer(
  t: TestContext,
  socketPath: string,
  handle: (socket: net.Socket, input: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  const active = new Set<net.Socket>();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    active.add(socket);
    socket.on("error", () => {
      // The reader closes when it reaches its input cap.
    });
    socket.on("close", () => active.delete(socket));
    const rl = createInterface({ input: socket });
    rl.once("line", (line) => {
      rl.close();
      handle(socket, json(line));
    });
  });
  deferCleanup(t, async () => {
    for (const socket of active) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
  });
  server.listen(socketPath);
  await once(server, "listening");
}
