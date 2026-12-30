import * as fs from "node:fs";
import { Socket } from "node:net";
import { assertValid } from "../shared/schema.ts";
import { isRecord, recordAt } from "../shared/unknown.ts";
import { attachmentSchema, type Attachment } from "./contracts.ts";
import { errorText } from "./host.ts";
import { observeAlive } from "./process.ts";
import { missing, read } from "./storage.ts";

interface ObservedAttachment {
  readonly attachment: Attachment;
  readonly publishedAt: number | undefined;
}

function readAttachment(file: string): ObservedAttachment | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    const raw = fs.readFileSync(fd, "utf8");
    const after = fs.fstatSync(fd, { bigint: true });
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new SyntaxError("Invalid JSON record");
    }
    assertValid(attachmentSchema, value);
    // The open fd pins the inode across atomic renames; omit the timestamp if mutated in place.
    const publishedAt =
      before.mtimeNs === after.mtimeNs && before.size === after.size
        ? Number(after.mtimeNs) / 1_000_000
        : undefined;
    return { attachment: value, publishedAt };
  } finally {
    fs.closeSync(fd);
  }
}

type BirthReader = (pid: number) => number | undefined;

/** Bind the OS process table lazily: the ordinary control pipe never needs it. */
function darwinBirthReader(): BirthReader | null {
  const ffi = process.getBuiltinModule("node:ffi");
  if (!isRecord(ffi) || typeof ffi["dlopen"] !== "function") {
    return null;
  }
  const library: unknown = Reflect.apply(ffi["dlopen"], ffi, [
    "/usr/lib/libproc.dylib",
    {
      proc_pidinfo: {
        arguments: ["int32", "int32", "uint64", "buffer", "int32"],
        return: "int32",
      },
    },
  ]);
  const info = recordAt(library, "functions")?.["proc_pidinfo"];
  if (typeof info !== "function") {
    return null;
  }
  // Darwin <sys/proc_info.h>: PROC_PIDTBSDINFO (3), struct proc_bsdinfo, LP64.
  const row = Buffer.alloc(136);
  return (pid): number | undefined => {
    const size: unknown = Reflect.apply(info, library, [pid, 3, 0n, row, row.length]);
    // pbi_status (SZOMB = 5), pbi_pid, pbi_pgid: require a live group leader.
    if (
      size !== row.length ||
      row.readUInt32LE(4) === 5 ||
      row.readUInt32LE(12) !== pid ||
      row.readUInt32LE(100) !== pid
    ) {
      return undefined;
    }
    const seconds = Number(row.readBigUInt64LE(120));
    return seconds > 0 ? seconds * 1000 + Number(row.readBigUInt64LE(128)) / 1000 : undefined;
  };
}

/** A parent liveness verdict acts only while its check and attachment generation are current. */
export class ParentCheck {
  private birth?: BirthReader | null;
  private current?: { readonly generation: string; readonly check: Promise<boolean[]> } | undefined;
  private startup?: NodeJS.Timeout;
  private control?: { readonly owner: string; readonly socket: Socket; ended: boolean } | undefined;
  private cancelGeneration = 0;
  private readonly file: string;
  private readonly detached: () => void;
  private readonly errors: string[];

  constructor(file: string, detached: () => void, errors: string[]) {
    this.file = file;
    this.detached = detached;
    this.errors = errors;
  }

  async watch(owner: string | undefined): Promise<void> {
    // SDK loading and session_start may block indefinitely before the command loop ticks.
    this.startup = setInterval(() => {
      this.check().catch(this.report);
    }, 1000).unref();
    if (owner !== undefined) {
      this.watchControl(owner);
    }
    await this.check();
  }

  /** Join a slow startup tick, then verify the current (possibly adopted) owner. */
  async beforeAdmission(): Promise<void> {
    clearInterval(this.startup);
    await this.current?.check;
    await this.check();
  }

  private watchControl(owner: string): void {
    const socket = new Socket({ fd: 3, readable: true, writable: false }).unref();
    const control = { owner, socket, ended: false };
    this.control = control;
    socket.once("end", () => {
      if (this.control !== control) {
        return;
      }
      control.ended = true;
      // EOF proves only the spawner's death. An adopted attachment still needs a birth check.
      this.check().catch(this.report);
    });
    socket.on("error", (failure) => {
      if (this.control !== control) {
        return;
      }
      this.control = undefined;
      socket.destroy();
      this.report(failure);
      this.scheduleCheck();
    });
    socket.resume();
  }

  private scheduleCheck(): void {
    void this.check().catch(this.report);
  }

  private readonly report = (error: unknown): void => {
    this.errors.push(errorText(error));
  };

  async check(): Promise<void> {
    const observed = readAttachment(this.file);
    if (
      observed === undefined ||
      (!observed.attachment.attached && observed.attachment.retainsChildren !== true)
    ) {
      this.detached();
      return;
    }
    if (!this.checkControl(observed.attachment)) {
      await this.checkBirth(observed);
    }
  }

  private checkControl({ pid, lifetime, generation }: Attachment): boolean {
    const control = this.control;
    if (control === undefined || lifetime === undefined || control.owner !== `${pid}:${lifetime}`) {
      return false;
    }
    if (control.ended && this.isCurrent(generation)) {
      this.detached();
    }
    return true;
  }

  // The launcher's worker can exit on restart, so the actor must check the launcher itself.
  // A start before publication satisfies the existing UTC birth bound. Anything else
  // still needs the ordinary check; this observation never authorizes a stop or signal.
  private runningAtPublication(pid: number, publishedAt: number | undefined): boolean {
    if (process.platform !== "darwin" || publishedAt === undefined) {
      return false;
    }
    try {
      if (this.birth === undefined) {
        this.birth = darwinBirthReader();
      }
      const start = this.birth?.(pid);
      return start !== undefined && start <= publishedAt;
    } catch {
      // FFI can be disabled by the host's permission policy.
      this.birth = null;
      return false;
    }
  }

  private async checkBirth(observed: ObservedAttachment): Promise<void> {
    const cancelGeneration = this.cancelGeneration;
    let currentObserved = observed;
    for (;;) {
      const inflight = this.current;
      if (inflight !== undefined) {
        await inflight.check;
        if (this.cancelGeneration !== cancelGeneration) {
          return;
        }
        const next = readAttachment(this.file);
        if (
          next === undefined ||
          (!next.attachment.attached && next.attachment.retainsChildren !== true)
        ) {
          this.detached();
          return;
        }
        if (
          this.checkControl(next.attachment) ||
          next.attachment.generation === inflight.generation
        ) {
          return;
        }
        currentObserved = next;
        continue;
      }
      const { attachment, publishedAt } = currentObserved;
      const claim = { ...attachment, published: publishedAt };
      if (claim.identity !== "unverified" && this.runningAtPublication(claim.pid, publishedAt)) {
        return;
      }
      const check = observeAlive([claim]);
      const entry = { generation: attachment.generation, check };
      this.current = entry;
      try {
        const [live] = await check;
        if (this.current === entry && live !== true && this.isCurrent(attachment.generation)) {
          this.detached();
        }
      } finally {
        if (this.current === entry) {
          this.current = undefined;
        }
      }
      return;
    }
  }

  private isCurrent(generation: string): boolean {
    return read(this.file, attachmentSchema)?.generation === generation;
  }

  cancel(): void {
    this.cancelGeneration++;
    clearInterval(this.startup);
    this.current = undefined;
    this.control?.socket.destroy();
    this.control = undefined;
  }
}
