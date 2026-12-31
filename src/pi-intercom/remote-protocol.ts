import type { LastMessageQuery, SendOptions } from "./types.ts";

export const MAX_REMOTE_BATCH_ITEMS = 16;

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
  readonly message: SendOptions;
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
