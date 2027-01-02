/** What the `content` of a saved message may hold besides the blocks it should (ARC-011), for the tests of who reads it. */

import type { JsonValue } from "../src/index.ts";

export const ODD_CONTENTS: JsonValue[] = [
  5,
  {},
  [null],
  "text",
  [{ type: "toolCall" }],
  [{ type: "toolCall", id: 7 }],
  [{ type: "toolCall", id: "call-1", name: {}, arguments: 3 }],
  [{ type: "text" }],
  [
    { type: "text", text: 5 },
    { type: "text", text: "kept" },
  ],
  [{ type: "thinking", thinking: [] }],
  [{ type: "image", data: 1 }],
  [{ type: 3 }, "loose text", []],
];
