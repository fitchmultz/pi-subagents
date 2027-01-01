import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import {
  SessionManager,
  type EventBus,
  type ExtensionAPI,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "../../src/agent/contracts.ts";
import agents from "../../src/agent/index.ts";
import { notifications, settle } from "../../src/agent/notifications.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "./agent-launch.ts";
import { createNativeSessionFixture, type NativeSessionFixture } from "./native-session.ts";

export const KiB = 1024;

export interface FinishedReport {
  readonly file: string;
  readonly launch: Launch;
  readonly output: string;
}

export interface ReportFixture {
  readonly agentDir: string;
  readonly base: string;
  readonly owner: string;
  readonly sessionManager: SessionManager;
  readonly finish: (output: string) => FinishedReport;
  readonly scan: (
    availableBytes?: number,
    unconsumedBytes?: number,
  ) => ReturnType<typeof notifications>;
}

export function createReportFixture(t: TestContext): ReportFixture {
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.inMemory(process.cwd());
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => {
    settle(owner, false);
    fs.rmSync(base, { recursive: true, force: true });
  });
  let sequence = 0;
  function finish(output: string): FinishedReport {
    const id = `report-${++sequence}`;
    const dir = runDirectory(base, id);
    const launch: Launch = {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      name: `Child ${sequence}`,
    };
    write(path.join(dir, "launch.json"), launch);
    const file = path.join(dir, "output.txt");
    fs.writeFileSync(file, output);
    write(path.join(dir, "result.json"), { owner, id, status: "completed", endedAt: sequence });
    return { file, launch, output };
  }
  const scan = (availableBytes?: number, unconsumedBytes = 0): ReturnType<typeof notifications> =>
    notifications({ sessionManager }, base, owner, {
      waveBudget:
        availableBytes === undefined
          ? undefined
          : { availableBytes, hasReports: unconsumedBytes > 0 },
    });
  return { agentDir, base, owner, sessionManager, finish, scan };
}

export interface AttachedDeliverySession extends ReportFixture, NativeSessionFixture {
  readonly inspect: (id: string) => Promise<unknown>;
}

export interface AttachedDeliveryOptions {
  readonly beforeSettle?: () => Promise<void>;
  readonly configure?: (pi: ExtensionAPI, fixture: ReportFixture) => void | Promise<void>;
  readonly eventBus?: EventBus;
  readonly settings?: Record<string, unknown>;
  readonly providerOptions?: Parameters<typeof createNativeSessionFixture>[0]["providerOptions"];
}

export async function createAttachedDeliverySession(
  t: TestContext,
  options: AttachedDeliveryOptions = {},
): Promise<AttachedDeliverySession> {
  const fixture = createReportFixture(t);
  const { agentDir, sessionManager } = fixture;
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
    ...(options.eventBus === undefined ? {} : { eventBus: options.eventBus }),
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.providerOptions === undefined ? {} : { providerOptions: options.providerOptions }),
    async configure(pi) {
      if (options.configure !== undefined) {
        await options.configure(pi, fixture);
        return;
      }
      agents(pi);
      if (options.beforeSettle !== undefined) {
        pi.on("agent_before_settle", options.beforeSettle);
      }
    },
  });
  const { session } = native;
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await native.dispose();
  });
  const inspect = async (id: string): Promise<unknown> => {
    const tool = session.agent.state.tools.find((item) => item.name === "agent_runs");
    assert.ok(tool);
    return tool.execute(id, { action: "inspect", id, length: 8 });
  };
  return { ...fixture, ...native, inspect };
}

export async function flushImmediates(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export type CompletionBranchEntry = Extract<SessionEntry, { type: "custom_message" }>;

export function branchCompletionEntries(sessionManager: SessionManager): CompletionBranchEntry[] {
  return sessionManager
    .getBranch()
    .filter(
      (entry): entry is CompletionBranchEntry =>
        entry.type === "custom_message" && entry.customType === "agent-completion",
    );
}
