// A lost completion must outlive a worker. A refused draft must not create a session (DMN-1734).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireEvent } from "@omfp/core";
import { NativeConversation, type Session, type Turn } from "../../src/native/conversation.ts";
import { createJournal, openJournal } from "../../src/native/journal.ts";
import { NativeResources } from "../../src/native/resources.ts";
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

// spec: DMN-2116, DMN-1734
test("cold history validates each saved message independently and never returns a corrupt prefix", async () => {
  using f = fixture();
  using journal = openJournal(f.owner);
  await journal.run("native", async () => journal.note(message));
  using db = new Database(join(f.owner.sessionDir, "native.sqlite"));
  const insert = db.query("INSERT INTO messages(message) VALUES (?)");
  const row = JSON.stringify({ role: "assistant", content: [], extra: Array(1024).fill(0) });
  db.transaction(() => {
    for (let i = 0; i < 1024; ++i) insert.run(row);
    insert.run(JSON.stringify({ role: "user", timestamp: 2, content: "last" }));
  })();
  const history = journal.history();
  expect(history?.messages).toHaveLength(1026);
  expect(history?.messages[0]?.content).toBe("first");
  expect(history?.messages.at(-1)?.content).toBe("last");
  expect(Object.isFrozen(history?.messages)).toBe(true);
  expect(Object.isFrozen(Reflect.get(history?.messages[1024] ?? {}, "extra"))).toBe(true);
  expect(() => journal.resumeHistory("wrong")).toThrow(/original native session/);
  expect(journal.resumeHistory("native").messages).toHaveLength(1026);

  for (const bad of ["{", '{"role":"forged"}', JSON.stringify({ role: "user", extra: Array(1_000_001).fill(0) })]) {
    const { lastInsertRowid } = insert.run(bad);
    expect(() => journal.history()).toThrow(/message 1027/);
    db.query("DELETE FROM messages WHERE seq=?").run(lastInsertRowid);
  }
  expect(journal.resume()).toBe("native");
});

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
  expect(() => later.resumeHistory("assigned")).toThrow(/uncertain/);
  await expect(
    later.run("assigned", async () => {
      ++sends;
    }),
  ).rejects.toThrow(/uncertain/);
  expect(sends).toBe(1);
});

// spec: DMN-1734, DMN-1824, PRT-658
test("a competing claim is refused before dispatch and does not clear another worker's pending turn", async () => {
  using f = fixture();
  using journal = openJournal(f.owner);
  using rival = openJournal(f.owner);
  let sends = 0;
  const agent = new NativeConversation(
    {
      async run(_input, turn) {
        ++sends;
        turn.accept();
      },
    },
    rival.note,
    (_, send) => rival.run("original", send),
  );
  await journal.run("original", async () => {
    const error: unknown = await agent.say({ text: "new draft", when: "alone" }).catch((error: unknown) => error);
    if (!(error instanceof RpcFailure)) throw new Error("The earlier worker still holds its receipt.");
    expect(error.details).toEqual({ previousEffect: "unknown" });
    expect(() => rival.resume()).toThrow(/uncertain/);
    expect(rival.history()?.messages).toEqual([]);
  });
  expect(sends).toBe(0);
  expect(journal.resume()).toBe("original");
});

// spec: DMN-1734, DMN-1824, PRT-635, PRT-658
test("losing the receipt after sending still reports uncertainty for this attempt and leaves the other claim alone", async () => {
  using f = fixture();
  using journal = openJournal(f.owner);
  using peer = new Database(join(f.owner.sessionDir, "native.sqlite"), { readwrite: true });
  const result: unknown = await journal
    .run("current", async () => {
      journal.note(message);
      peer.run("UPDATE receipt SET session='other' WHERE id=1 AND pending=1");
    })
    .catch((failure: unknown) => failure);
  if (!(result instanceof RpcFailure)) throw new Error("The changed claim must prevent settlement.");
  expect(result.details).toEqual({ effect: "unknown" });
  expect(result.message).toMatch(/may have run/);
  expect(peer.query("SELECT session, pending FROM receipt").all()).toEqual([{ session: "other", pending: 1 }]);
});

// spec: DMN-1734, DMN-1781, DMN-1782
test("only a local refusal can return a turn reservation after a cleanup fault", async () => {
  using f = fixture();
  using journal = openJournal(f.owner);
  const resources = new NativeResources();
  resources.defer("bridge", () => {
    throw Object.assign(new Error("private-path"), { code: "EIO" });
  });
  const primary = new RpcFailure("omp_error", "The agent refused the prompt.");
  const details = { cleanup: [{ resource: "bridge", code: "EIO" }] };
  await expect(journal.run("native", () => resources.failed(primary))).rejects.toMatchObject({
    code: "omp_error",
    details,
  });
  expect(journal.resume()).toBeUndefined();
  await expect(
    journal.run("native", async () => {
      throw new RpcFailure(primary.code, primary.message, details);
    }),
  ).rejects.toMatchObject({ code: "omp_error", details });
  expect(() => journal.resume()).toThrow(/uncertain/);
});

// spec: ARC-014, DMN-1729, DMN-1734
test("recording a turn keeps the adapter instance for prompts, steering and answers", async () => {
  using f = fixture();
  using journal = openJournal(f.owner);
  const calls: string[] = [];
  class Adapter implements Session {
    readonly #calls = calls;
    async run(_input: Parameters<Session["run"]>[0], turn: Turn) {
      this.#calls.push("prompt");
      turn.accept();
      const stopped = Promise.withResolvers<void>();
      turn.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
    }
    async steer() {
      this.#calls.push("steer");
    }
    async answer() {
      this.#calls.push("answer");
    }
  }
  const agent = new NativeConversation(new Adapter(), journal.note, (_, send) => journal.run("native", send));
  await agent.say({ text: "start", when: "alone" });
  try {
    expect(() => journal.resume()).toThrow(/uncertain/);
    await agent.say({ text: "adjust", when: "into-turn" });
    await agent.answer({
      interactionId: "edit",
      response: { confirmed: false },
      resolution: { client: "window", by: "client" },
    });
  } finally {
    await agent.stop(null);
  }
  expect(calls).toEqual(["prompt", "steer", "answer"]);
  expect(journal.resume()).toBe("native");
  expect(journal.history()?.messages).toHaveLength(2);
});

// spec: DMN-1729, DMN-1734
test("an adapter returning without acceptance leaves an uncertain receipt across restart", async () => {
  using f = fixture();
  {
    using journal = openJournal(f.owner);
    const agent = new NativeConversation({ async run() {} }, journal.note, (_, send) => journal.run("native", send));
    await expect(agent.say({ text: "missing receipt", when: "alone" })).rejects.toMatchObject({
      code: "thread_failed",
      details: { effect: "unknown" },
    });
  }
  using later = openJournal(f.owner);
  expect(() => later.resume()).toThrow(/uncertain/);
  expect(later.history()?.messages).toEqual([]);
});
