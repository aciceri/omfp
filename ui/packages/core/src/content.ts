/**
 * What a message's content holds for who shows or reads it. The reducer keeps a message of a `history` on its role
 * alone, its content as it came (ARC-011), so the types of `wire.ts` promise more than a saved message may hold: these
 * give the blocks that are blocks, and leave the rest out.
 */

import { isObject } from "./json.ts";
import type { AssistantContent, UserContent } from "./wire.ts";

/** The fields of a block that are text when they are there. */
const TEXTS = ["text", "thinking", "id", "name", "partialArgs", "data", "url", "mimeType"] as const;

function isBlock(value: unknown): value is AssistantContent {
  return (
    isObject(value) &&
    typeof value.type === "string" &&
    TEXTS.every((field) => value[field] === undefined || typeof value[field] === "string")
  );
}

function isUserBlock(value: unknown): value is UserContent {
  return isBlock(value) && (value.type === "text" || value.type === "image");
}

/** `content`'s items that pass `is`: the list itself when they all do, so that what is kept by identity stays. */
function those<T>(content: unknown, is: (value: unknown) => value is T): readonly T[] {
  if (!Array.isArray(content)) return [];
  return content.every(is) ? content : content.filter(is);
}

/** The blocks of an assistant message's content; text that came as such is one block. */
export function assistantBlocks(content: unknown): readonly AssistantContent[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : those(content, isBlock);
}

/** The blocks of a user's message or of a tool's result; text that came as such is one block. */
export function userBlocks(content: unknown): readonly UserContent[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : those(content, isUserBlock);
}
