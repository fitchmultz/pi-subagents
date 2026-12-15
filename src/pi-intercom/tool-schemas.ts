import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { LAST_MESSAGE_PAGE_LIMIT } from "./types.ts";

export const intercomSchema = Type.Object(
  {
    action: StringEnum(["list", "send", "status", "last", "claim"] as const),
    scope: Type.Optional(
      StringEnum(["project", "all"] as const, {
        description: "list/status: all (default) or project (repo and worktrees); omit with device",
      }),
    ),
    children: Type.Optional(
      Type.Boolean({ description: "local list only: print child rows instead of a count" }),
    ),
    device: Type.Optional(
      Type.String({
        description: "list only: mains on another device (alias) or all; omit scope and children",
      }),
    ),
    to: Type.Optional(
      Type.String({ minLength: 1, description: "send/last: name or ID; list: name or ID filter" }),
    ),
    message: Type.Optional(
      Type.String({
        description:
          "Text for send, or workingOn note for claim (one line, max 256 UTF-16 code units after normalization; empty clears)",
      }),
    ),
    attachments: Type.Optional(
      Type.Array(
        Type.Object(
          {
            type: StringEnum(["file", "snippet", "context"] as const),
            name: Type.String({ description: "Nonempty name" }),
            content: Type.String(),
            language: Type.Optional(Type.String({ description: "Omit if unknown" })),
          },
          { additionalProperties: false },
        ),
        { description: "send only: plain text without ANSI escapes" },
      ),
    ),
    entryId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "last only: pin a completed response (default latest)",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, description: "last only: UTF-16 code units (default 0)" }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: LAST_MESSAGE_PAGE_LIMIT,
        description: `last only: UTF-16 code units (default and max ${LAST_MESSAGE_PAGE_LIMIT})`,
      }),
    ),
  },
  { additionalProperties: false },
);
