/** Accumulates raw bytes so split UTF-8 characters count exactly once. */
export class BoundedLineBuffer {
  private parts: Buffer[] = [];
  private bytes = 0;
  private oversized = false;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  append(part: Buffer): boolean {
    if (this.oversized) {
      return false;
    }
    if (part.length > this.limit - this.bytes) {
      this.parts = [];
      this.oversized = true;
      return false;
    }
    if (part.length > 0) {
      this.parts.push(part);
      this.bytes += part.length;
    }
    return true;
  }

  take(): string | undefined {
    const text = this.oversized
      ? undefined
      : Buffer.concat(this.parts, this.bytes).toString("utf8");
    this.parts = [];
    this.bytes = 0;
    this.oversized = false;
    return text;
  }
}
