/** Origins emitted by Subagents; structural so the official Pi SDK can still load it. */
export type MessageOrigin = {
  readonly kind: "parent" | "agent" | "extension" | "unknown";
  readonly name?: string;
};

export type Attributed<T> = T & { readonly origin: MessageOrigin };
