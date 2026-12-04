import { Socket } from "node:net";
import { attachmentSchema, type Attachment } from "./contracts.ts";
import { errorText } from "./host.ts";
import { observeAlive, published } from "./process.ts";
import { read } from "./storage.ts";

/** A parent liveness verdict acts only while its check and attachment generation are current. */
export class ParentCheck {
  private current?: object | undefined;
  private control?: { readonly owner: string; readonly socket: Socket; ended: boolean } | undefined;
  private readonly file: string;
  private readonly detached: () => void;
  private readonly errors: string[];

  constructor(file: string, detached: () => void, errors: string[]) {
    this.file = file;
    this.detached = detached;
    this.errors = errors;
  }

  watch(owner: string | undefined): void {
    if (owner === undefined) {
      return;
    }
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

  private async checkBirth(attachment: Attachment): Promise<void> {
    if (this.current !== undefined) {
      return;
    }
    const check = {};
    this.current = check;
    try {
      const claim = published(this.file, attachment);
      const [live] = await observeAlive([claim]);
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
    this.current = undefined;
    this.control?.socket.destroy();
    this.control = undefined;
  }
}
