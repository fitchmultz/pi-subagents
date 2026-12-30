import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { hasErrorCode } from "../shared/unknown.ts";
import type { BackgroundWait } from "./background-work.ts";
import { commandSchema, type Command, type Launch } from "./contracts.ts";
import { AdmissionRetries, runCommandFenced } from "./run-state.ts";
import {
  fileStamp,
  read,
  runDirectory,
  safeId,
  savedLaunch,
  withRuntime,
  write,
} from "./storage.ts";

interface GuidanceRun {
  readonly launch: Launch;
  readonly baseline?: ReadonlySet<string>;
  readonly finalizing?: boolean;
  readonly wait?: BackgroundWait | undefined;
}

/** Reads the durable inbox and owns actor-local command admission receipts. */
export class CommandInbox {
  private readonly base: string;
  private readonly initial: Launch;
  private readonly token: string;
  private readonly started = new Set<string>();
  private readonly admissionRetries = new AdmissionRetries();
  // Actor-local validation metadata only; never retain command prompts or receipt authority.
  private readonly validated = new Map<string, { identity: string; id: string }>();

  constructor(base: string, initial: Launch, token: string) {
    this.base = base;
    this.initial = initial;
    this.token = token;
  }

  private get dir(): string {
    return runDirectory(this.base, this.initial.rootId);
  }

  get directory(): string {
    return path.join(this.dir, "commands");
  }

  private admissionPath(id: string): string {
    return path.join(this.dir, "admissions", `${safeId(id)}.json`);
  }

  launch(command: Command): Launch | undefined {
    const receipt = this.admissionPath(command.id);
    if (fs.existsSync(receipt) || this.started.has(command.id)) {
      return undefined;
    }
    if (command.action === "run" && runCommandFenced(this.base, command.runId)) {
      return undefined;
    }
    const launch = savedLaunch(this.base, command.runId, this.initial.owner);
    if (launch.rootId !== this.initial.rootId || launch.sessionFile !== this.initial.sessionFile) {
      throw new Error("Foreign conversation command.");
    }
    return withRuntime(launch, this.initial.sdk);
  }

  admit(
    command: Command,
    launch: Launch,
    work: GuidanceRun | undefined,
    session: Pick<AgentSession, "isIdle">,
    errors: string[],
  ): "accepted" | "deferred" | "ignored" {
    const disposition = this.disposition(command, launch, work, session);
    if (disposition === "pending") {
      return "ignored";
    }
    const receipt = this.admissionPath(command.id);
    // This is queue admission, never a claim of native journal publication.
    const admitted = this.admissionRetries.tryPublish(
      command.id,
      () =>
        write(
          receipt,
          {
            id: command.id,
            runId: launch.id,
            action: command.action,
            state: disposition,
            at: Date.now(),
          },
          true,
        ),
      errors,
    );
    if (admitted !== "admitted") {
      return admitted === "deferred" ? "deferred" : "ignored";
    }
    this.started.add(command.id);
    return disposition === "accepted" ? "accepted" : "ignored";
  }

  private disposition(
    command: Command,
    launch: Launch,
    work: GuidanceRun | undefined,
    session: Pick<AgentSession, "isIdle">,
  ): "accepted" | "pending" | "stale" {
    switch (command.action) {
      case "stop":
        return command.actorToken !== this.token ? "stale" : "accepted";
      case "steer":
        return this.guidanceDisposition(launch, work, session);
      case "run":
        return "accepted";
    }
  }
  private guidanceDisposition(
    launch: Launch,
    work: GuidanceRun | undefined,
    session: Pick<AgentSession, "isIdle">,
  ): "accepted" | "pending" | "stale" {
    if (work === undefined || work.launch.id !== launch.id || work.finalizing === true) {
      return "stale";
    }
    // Keep guidance on disk during preflight.
    if (work.baseline === undefined) {
      return "pending";
    }
    return session.isIdle && work.wait === undefined ? "stale" : "accepted";
  }

  private pendingCommand(file: string): Command | undefined {
    const identity = fileStamp(file);
    const cached = this.validated.get(file);
    if (
      identity !== undefined &&
      cached?.identity === identity &&
      fs.existsSync(this.admissionPath(cached.id))
    ) {
      return;
    }
    this.validated.delete(file);
    const command = read(file, commandSchema);
    if (command) {
      safeId(command.id);
      // A replacement during validation must not inherit the old body's validated identity.
      if (identity !== undefined && fileStamp(file) === identity) {
        this.validated.set(file, { identity, id: command.id });
      }
    }
    return command;
  }
  pending(): Command[] {
    const dir = this.directory;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return [];
      }
      throw error;
    }
    return entries
      .filter((file) => file.endsWith(".json"))
      .flatMap((file) => {
        const command = this.pendingCommand(path.join(dir, file));
        return command ? [command] : [];
      })
      .sort((a, b) => a.createdAt - b.createdAt);
  }
}
