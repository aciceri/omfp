// A lost completion must outlive a worker. A refused draft must not create a session (DMN-1734).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireEvent } from "@omfp/core";
import { createJournal, openJournal } from "../../src/native/journal.ts";
import { RpcFailure } from "../../src/rpc.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "native-transcript-"));
  const owner = { threadId: "thread", revision: "a".repeat(64), sessionDir: dir };
  createJournal(owner);
  return {
    owner,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const message = wireEvent({ type: "message_end", message: { role: "user", timestamp: 1, content: "first" } });

// spec: DMN-1734
test("a cold reader taking a snapshot during the last message cannot interrupt terminal evidence", async () => {
  using f = fixture();
  using writer = openJournal(f.owner);
  using reader = new Database(join(f.owner.sessionDir, "native.sqlite"), { readonly: true });
  try {
    await writer.run("session", async () => {
      writer.note(message);
      reader.run("BEGIN");
      expect(reader.query("SELECT message FROM messages").all()).toHaveLength(1);
    });
    expect(writer.resume()).toBe("session");
  } finally {
    reader.run("ROLLBACK");
  }
});

// spec: DMN-1734
test("a cold transcript keeps its native ID and committed messages without opening either CLI", async () => {
  using f = fixture();
  {
    using journal = openJournal(f.owner);
    expect(journal.resume()).toBeUndefined();
    await expect(
      journal.run("empty", async () => {
        throw new RpcFailure("conflict", "Refused before dispatch.");
      }),
    ).rejects.toThrow("Refused");
    expect(journal.resume()).toBeUndefined();
    await journal.run("native", async () => {
      journal.note(message);
    });
  }
  using later = openJournal(f.owner);
  expect(later.resume()).toBe("native");
  const history = later.history();
  expect(history?.session.session_id).toBe("native");
  expect(history?.messages).toHaveLength(1);
  expect(Object.isFrozen(history?.messages[0])).toBe(true);
  await expect(later.run("other", async () => {})).rejects.toThrow(/original/);
  expect(() => openJournal({ ...f.owner, threadId: "other" })).toThrow(/owner/);
  expect(() => openJournal({ ...f.owner, revision: "b".repeat(64) })).toThrow(/owner/);
});

// spec: DMN-1734
test("a competing start, worker loss and reopening cannot silently repeat an uncertain send", async () => {
  using f = fixture();
  let sends = 0;
  {
    using journal = openJournal(f.owner);
    using rival = openJournal(f.owner);
    await expect(
      journal.run("assigned", async () => {
        ++sends;
        journal.note(message);
        await expect(
          rival.run("assigned", async () => {
            ++sends;
          }),
        ).rejects.toThrow(/uncertain/);
        throw new Error("No receipt");
      }),
    ).rejects.toThrow("No receipt");
  }
  using later = openJournal(f.owner);
  expect(later.history()?.messages).toHaveLength(1);
  expect(() => later.resume()).toThrow(/uncertain/);
  await expect(
    later.run("assigned", async () => {
      ++sends;
    }),
  ).rejects.toThrow(/uncertain/);
  expect(sends).toBe(1);
});
