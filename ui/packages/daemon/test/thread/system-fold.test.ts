// Folding superseded copies of the system prompt out of a request (`pi/features/system-fold.ts`).

import { describe, expect, test } from "bun:test";
import { foldSystemMessages, type TranscriptMessage } from "../../src/pi/features/system-fold.ts";

const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const user = (text: string): TranscriptMessage => ({ role: "user", content: text, timestamp: 1 });
const system = (fields: Record<string, unknown>): TranscriptMessage =>
  ({ role: "system", content: "", timestamp: 1, ...fields }) as TranscriptMessage;

describe("foldSystemMessages", () => {
  // spec: AGT-508
  test("a section replaced or removed later folds every system message up to the last such one into the head", () => {
    const head = system({ content: "base", sections: { a: "A1", b: "B1" }, toolsAdded: [tool("read")] });
    const messages = [
      head,
      user("one"),
      system({ sections: { a: "A2" } }),
      user("two"),
      system({ sections: { b: null }, toolsAdded: [tool("bash")] }),
      user("three"),
      // After the last update: a new section and a tool change stay in place.
      system({ sections: { c: "C1" } }),
      system({ toolsRemoved: [{ name: "read" }] }),
      user("four"),
    ];
    const folded = foldSystemMessages(messages);
    expect(folded.map((message) => message.role)).toEqual([
      "system",
      "user",
      "user",
      "user",
      "system",
      "system",
      "user",
    ]);
    expect(folded[0]).toMatchObject({ role: "system", content: "base", sections: { a: "A2" } });
    expect(JSON.stringify(folded[0])).not.toContain("B1");
    expect(
      (folded[0] as { toolsAdded?: { name: string }[] }).toolsAdded?.map((declared) => declared.name).sort(),
    ).toEqual(["bash", "read"]);
    expect(folded.slice(4, 6)).toEqual([messages[6], messages[7]] as TranscriptMessage[]);
    expect(folded.filter((message) => message.role === "user")).toEqual(messages.filter((m) => m.role === "user"));
  });

  // spec: AGT-508
  test("system messages that only add sections or change tools leave the request as it is", () => {
    const messages = [
      system({ sections: { a: "A1" } }),
      user("one"),
      system({ sections: { b: "B1" } }),
      system({ toolsAdded: [tool("bash")] }),
      user("two"),
    ];
    expect(foldSystemMessages(messages)).toBe(messages);
    expect(foldSystemMessages([user("alone")])).toHaveLength(1);
  });
});
