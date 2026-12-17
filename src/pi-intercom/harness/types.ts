export type HarnessKind = "agy" | "claude" | "codex";

export const EXTERNAL_HARNESS_KINDS: readonly HarnessKind[] = ["agy", "claude", "codex"];

const EXTERNAL_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

export interface OwnedEndpoint {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface ExternalActiveSubagent {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly persistent?: true | undefined;
  readonly readOnly?: true | undefined;
  readonly status: "running";
  readonly pid: number;
  readonly createdAt: number;
  readonly paused?: string | undefined;
  readonly waiting?: string | undefined;
}

export interface ExternalSubagentsStatus {
  readonly version: 1;
  readonly harness?: HarnessKind | undefined;
  readonly conversationId: string;
  readonly owner: string;
  readonly mcpPid: number;
  readonly updatedAt: number;
  readonly activeCount: number;
  readonly active: readonly ExternalActiveSubagent[];
}

export interface WakeDeliveryResult {
  readonly ok: boolean;
  readonly reason?: string | undefined;
}

export function isHarnessKind(value: unknown): value is HarnessKind {
  return value === "agy" || value === "claude" || value === "codex";
}

declare const externalSessionId: unique symbol;
type ExternalSessionId = string & { readonly [externalSessionId]: true };

export function isValidExternalSessionId(value: unknown): value is ExternalSessionId {
  return typeof value === "string" && EXTERNAL_SESSION_ID_RE.test(value);
}

export function harnessDisplayLabel(harness: HarnessKind): string {
  switch (harness) {
    case "agy":
      return "Antigravity";
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
  }
}

export function externalPeerId(harness: HarnessKind, sessionId: string): string {
  if (!isValidExternalSessionId(sessionId)) {
    throw new Error(`Invalid ${harnessDisplayLabel(harness)} session ID: ${sessionId}`);
  }
  return `${harness}-${sessionId}`;
}

export function parseExternalPeerId(
  owner: string,
): { readonly harness: HarnessKind; readonly sessionId: string } | undefined {
  for (const harness of EXTERNAL_HARNESS_KINDS) {
    const prefix = `${harness}-`;
    if (owner.startsWith(prefix)) {
      const sessionId = owner.slice(prefix.length);
      return isValidExternalSessionId(sessionId) ? { harness, sessionId } : undefined;
    }
  }
  return undefined;
}
