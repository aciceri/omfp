// What the live voice is told of a thread whose saved messages hold anything (`live/context.ts`).

import { expect, test } from "bun:test";
import { emptyThreadState, reduce, type ThreadEvent } from "@omfp/core";
import { ODD_CONTENTS } from "../../../core/test/contents.ts";
import { liveInstructions } from "../../src/live/context.ts";

// spec: ARC-011
test("the voice's instructions take a transcript of any contents, and keep the texts in it", () => {
  const messages = ODD_CONTENTS.flatMap((content) => [
    { role: "user", content },
    { role: "assistant", content },
  ]);
  const history = { kind: "history", session: { session_id: "s1", resumed: false }, messages };
  const state = reduce(emptyThreadState(), history as unknown as ThreadEvent);
  expect(state.transcript.length).toBe(messages.length);
  const told = liveInstructions({ workspace: "notes", folder: "/srv/notes", folders: [] }, "Odd", state);
  expect(told).toContain("User: text");
  expect(told).toContain("kept");
});
