// Exercise private local storage with separate store instances, as after a restart (DMN-1640).
import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoiceMemoryStore, type VoiceMemory } from "../../src/live/voice-memory.ts";

// spec: DMN-1640
test("atomically stores bounded, private finalized snapshots by thread and ignores insecure or malformed files", async () => {
  const root = await mkdtemp(join(tmpdir(), "omfp-voice-memory-"));
  const thread = "../../same-thread";
  const store = createVoiceMemoryStore(root);
  const memory: VoiceMemory = {
    turns: 2,
    lines: [{ role: "user", text: "Find the result.", turn: 1, final: true }],
    conversation: [
      { role: "user", text: "Find the result." },
      { role: "lookup", query: "Milan result", result: null, foundSources: true },
    ],
    recentSearch: "Milan result",
  };
  try {
    const partial = { role: "assistant" as const, turn: 2, text: "Not final.", final: false };
    await store.remember(thread, { ...memory, lines: [...memory.lines, partial] });
    const readFresh = () => createVoiceMemoryStore(root).read(thread);
    expect(await readFresh()).toEqual(memory);
    expect(await store.read("different-thread")).toBeUndefined();
    const directory = join(root, "claude-voice-memory");
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    const [leaf] = await readdir(directory);
    if (!leaf) throw new Error("Expected a memory file");
    const file = join(directory, leaf);
    expect((await lstat(file)).mode & 0o777).toBe(0o600);
    await chmod(file, 0o644);
    expect(await readFresh()).toBeUndefined();
    await chmod(file, 0o600);
    await writeFile(file, JSON.stringify({ version: 1, ...memory, turns: -1 }));
    expect(await readFresh()).toBeUndefined();
    await writeFile(file, " ".repeat(257 * 1024));
    expect(await readFresh()).toBeUndefined();
    const saving = store.remember(thread, memory);
    await store.forget(thread); // A lifecycle purge must win over the already-queued atomic write.
    await saving;
    expect(await readFresh()).toBeUndefined();
    expect(await store.read(thread)).toBeUndefined();
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// spec: DMN-1640
test("voice storage caps lines and thread files while retaining newest turn IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "omfp-voice-memory-limits-"));
  const store = createVoiceMemoryStore(root);
  try {
    const memory: VoiceMemory = { turns: 80, lines: [], conversation: [] };
    for (let turn = 1; turn <= 80; turn++)
      memory.lines.push({ role: "user", text: `Speech ${turn}.`, turn, final: true });
    const small: VoiceMemory = { turns: 0, lines: [], conversation: [] };
    for (let thread = 0; thread < 128; thread++) await store.remember(`other-${thread}`, small);
    await store.remember("newest", memory);
    const restored = await createVoiceMemoryStore(root).read("newest");
    expect(restored?.lines).toEqual(memory.lines.slice(-64));
    expect(restored?.turns).toBe(80);
    expect(await readdir(join(root, "claude-voice-memory"))).toHaveLength(128);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
