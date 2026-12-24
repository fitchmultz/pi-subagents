import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { LAST_MESSAGE_PAGE_LIMIT } from "./types.ts";

export const intercomSchema = Type.Object(
  {
    action: StringEnum(["list", "send", "status", "last", "claim"] as const),
    scope: Type.Optional(
      StringEnum(["project", "all"] as const, {
        description: "list/status: all (default) or project; omit with device",
      }),
    ),
    children: Type.Optional(Type.Boolean({ description: "list: print child rows" })),
    device: Type.Optional(
      Type.String({ description: "list: remote alias or all; omit scope and children" }),
    ),
    to: Type.Optional(
      Type.String({ minLength: 1, description: "send/last: target; list: filter" }),
    ),
    message: Type.Optional(
      Type.String({ description: "send text, or claim note (≤256 chars; empty clears)" }),
    ),
    attachments: Type.Optional(
      Type.Array(
        Type.Object(
          {
            type: StringEnum(["file", "snippet", "context"] as const),
            name: Type.String(),
            content: Type.String(),
            language: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
        { description: "send: plain text (no ANSI)" },
      ),
    ),
    entryId: Type.Optional(Type.String({ minLength: 1, description: "last: response ID" })),
    offset: Type.Optional(Type.Integer({ minimum: 0, description: "last: UTF-16 offset" })),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: LAST_MESSAGE_PAGE_LIMIT,
        description: `last: UTF-16 page size (max ${LAST_MESSAGE_PAGE_LIMIT})`,
      }),
    ),
  },
  { additionalProperties: false },
);
