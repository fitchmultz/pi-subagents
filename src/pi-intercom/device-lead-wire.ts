export type LeadFrames = ReadonlyMap<string, string>;
interface Header {
  readonly type: "publish-leads";
  readonly version: 1;
  readonly origin: string;
}

export function publishLeadHeader(origin: string): Header {
  return { type: "publish-leads", version: 1, origin };
}

export function sameLeadFrames(a: LeadFrames, b: LeadFrames): boolean {
  if (a === b) {
    return true;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const [id, frame] of a) {
    if (frame !== b.get(id)) {
      return false;
    }
  }
  return true;
}

export function* publicationFrames(
  header: Header,
  commit: string,
  previous: LeadFrames | undefined,
  next: LeadFrames,
): Generator<string> {
  // Empty is already a compact full reset. A new stream and old peers
  // always get a full snapshot; only an ACK can enable patches here.
  if (previous === undefined || next.size === 0 || previous.size === 0) {
    yield* next.values();
  } else {
    yield JSON.stringify({ ...header, patch: true });
    for (const [id, frame] of next) {
      if (frame !== previous.get(id)) {
        yield frame;
      }
    }
    for (const id of previous.keys()) {
      if (!next.has(id)) {
        yield JSON.stringify({ ...header, remove: id });
      }
    }
  }
  yield commit;
}
