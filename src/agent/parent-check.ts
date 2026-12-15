import { Socket } from "node:net";
import { isRecord, recordAt } from "../shared/unknown.ts";
import { attachmentSchema, type Attachment } from "./contracts.ts";
import { errorText } from "./host.ts";
import { observeAlive, published } from "./process.ts";
import { read } from "./storage.ts";

type BirthReader = (pid: number) => number | undefined;

/** Bind the OS process table lazily: the ordinary control pipe never needs it. */
function darwinBirthReader(): BirthReader | null {
  const ffi = process.getBuiltinModule("node:ffi");
  if (!isRecord(ffi) || typeof ffi.dlopen !== "function") {
    return null;
  }
  const library: unknown = Reflect.apply(ffi.dlopen, ffi, [
    "/usr/lib/libproc.dylib",
    {
      proc_pidinfo: {
        arguments: ["int32", "int32", "uint64", "buffer", "int32"],
        return: "int32",
      },
    },
  ]);
  const info = recordAt(library, "functions")?.proc_pidinfo;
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
  private current?: Promise<boolean[]> | undefined;
  private startup?: NodeJS.Timeout;
  private control?: { readonly owner: string; readonly socket: Socket; ended: boolean } | undefined;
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
    await this.current;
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
    socket.on("error", (error) => {
      this.control = undefined;
      this.report(error);
    });
    socket.resume();
  }

  private readonly report = (error: unknown): void => {
    this.errors.push(errorText(error));
  };

  async check(): Promise<void> {
    const attachment = read(this.file, attachmentSchema);
    if (attachment === undefined || (!attachment.attached && attachment.retainsChildren !== true)) {
      this.detached();
      return;
    }
    if (!this.checkControl(attachment)) {
      await this.checkBirth(attachment);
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

  private async checkBirth(attachment: Attachment): Promise<void> {
    if (this.current !== undefined) {
      await this.current;
      return;
    }
    const claim = published(this.file, attachment);
    if (claim.identity !== "unverified" && this.runningAtPublication(claim.pid, claim.published)) {
      return;
    }
    const check = observeAlive([claim]);
    this.current = check;
    try {
      const [live] = await check;
      if (this.current === check && live !== true && this.isCurrent(attachment.generation)) {
        this.detached();
      }
    } finally {
      if (this.current === check) {
        this.current = undefined;
      }
    }
  }

  private isCurrent(generation: string): boolean {
    return read(this.file, attachmentSchema)?.generation === generation;
  }

  cancel(): void {
    clearInterval(this.startup);
    this.current = undefined;
    this.control?.socket.destroy();
    this.control = undefined;
  }
}
