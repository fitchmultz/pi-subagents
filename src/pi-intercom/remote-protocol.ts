import { isRecord } from "../shared/unknown.ts";
import { isLastMessageQuery, type LastMessageQuery, type SendOptions } from "./types.ts";

export const READ_BATCH_READY = "intercom-read-v1\n";

export function parseLastQuery(query: unknown): LastMessageQuery | undefined {
  if (!isRecord(query) || !isLastMessageQuery(query)) {
    return;
  }
  return {
    ...(typeof query["entryId"] === "string" ? { entryId: query["entryId"] } : {}),
    ...(typeof query["offset"] === "number" ? { offset: query["offset"] } : {}),
    ...(typeof query["limit"] === "number" ? { limit: query["limit"] } : {}),
  };
}

export interface RemoteList extends RemoteRequest {
  readonly command: "list";
  readonly recovery?: 1;
}

export interface RemoteRequest {
  readonly version: 1;
  readonly command: string;
  readonly origin: string;
}

interface RemoteSendItem {
  readonly command: "send" | "send-exact";
  readonly device: string;
  readonly from: { readonly id: string; readonly name: string; readonly cwd: string };
  readonly nativeSender?: true;
  readonly to: string;
  readonly message: SendOptions & { readonly messageId: string };
}

interface RemoteLastItem {
  readonly command: "last";
  readonly device?: string;
  readonly to: string;
  readonly exact?: true;
  readonly query: LastMessageQuery;
}

export type RemoteBatchItem = RemoteSendItem | RemoteLastItem;
export type RemoteMessage = RemoteRequest & RemoteSendItem;
export type RemoteLast = RemoteRequest & RemoteLastItem;
export interface RemoteBatch extends RemoteRequest {
  readonly command: "batch";
  readonly requests: readonly RemoteBatchItem[];
}
