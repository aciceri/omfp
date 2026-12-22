// File readers (`ctx.agents.reader`) piece by piece, in this process: the declaration and its check, the workspace
// host's reads of a declared reader (answers, cuts, cancels) and of a declared scheme, and the thread host's choice of
// the reader and selector of a `read` path. `test/agents/declared-readers.test.ts` runs them through the whole daemon.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "cordis";
import type { DeclaredReader, FileRead } from "../../src/contracts.ts";
import { FileReaders } from "../../src/pi/features/readers.ts";
import { type AgentReaderDefinition, checkReader } from "../../src/workspace/readers.ts";
import { Declarations, HOST_ORIGIN, Origins } from "../../src/workspace/registry.ts";
import { AgentsService } from "../../src/workspace/services.ts";
import { DeclaredReads, MAX_URI_TEXT } from "../../src/workspace/uris.ts";

const dir = mkdtempSync(join(tmpdir(), "omfp-readers-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The reads of a host declaring `definition`, its controllers and a read of `path` with `extra`. */
function host(definition: AgentReaderDefinition) {
  const declarations = new Declarations(() => {});
  const reads = new Set<AbortController>();
  declarations.readers.add(definition.name, { declared: checkReader(definition), definition, reads }, "init.ts");
  const reader = new DeclaredReads(declarations);
  const read = (readId: string, extra: Partial<FileRead> = {}) =>
    reader.file({ readId, reader: definition.name, path: "/w/a.memo", threadId: "t1", folders: ["/w"], ...extra });
  return { reader, reads, read };
}

describe("declarations", () => {
  // spec: DMN-1241
  test("a declaration keeps its extensions lowercase and once each", () => {
    expect(
      checkReader({ name: "memo", description: "Memos.", extensions: [".Memo", ".memo", ".MEMO.gz"], read: () => "" }),
    ).toEqual({ name: "memo", description: "Memos.", extensions: [".memo", ".memo.gz"] });
    expect(() => checkReader(null)).toThrow("agents.reader(undefined): the name is 1-64 lowercase letters");
    expect(() => checkReader({ name: "x", description: "", extensions: [7], read: () => "" })).toThrow(", not 7");
    expect(() => checkReader({ name: "x", description: "", extensions: [".a"] })).toThrow(
      "agents.reader(x): expected { name, description: string, extensions: string[], read(path, call) }",
    );
  });

  // spec: DMN-1241
  test("ctx.agents.reader declares the reader until its plugin goes, which aborts its running reads", async () => {
    const root = new Context();
    const declarations = new Declarations(() => {});
    new AgentsService(root, { declarations, origins: new Origins(dir) });
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    let aborted = false;
    const plugin = root.plugin({
      name: "memo-plugin",
      apply(ctx: Context) {
        ctx.agents.reader({
          name: "memo",
          description: "Memos.",
          extensions: [".MEMO"],
          read: (_path, { signal }) => {
            start();
            const { promise, reject } = Promise.withResolvers<string>();
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("stopped"));
            });
            return promise;
          },
        });
      },
    });
    await plugin;
    expect(declarations.registry().readers).toEqual([
      { name: "memo", description: "Memos.", extensions: [".memo"], origin: HOST_ORIGIN },
    ]);
    const reading = new DeclaredReads(declarations).file({
      readId: "r1",
      reader: "memo",
      path: "/w/a.memo",
      threadId: "t1",
      folders: [],
    });
    await started;
    await plugin.dispose();
    await expect(reading).rejects.toThrow("reading /w/a.memo was cancelled");
    expect(aborted).toBe(true);
    expect(declarations.registry().readers).toEqual([]);
  });

  // spec: DMN-1216
  test("a declared scheme's read goes to its list for the bare scheme, else to its read", async () => {
    const declarations = new Declarations(() => {});
    declarations.uris.add(
      "memo",
      {
        declared: { scheme: "memo", description: "" },
        definition: { description: "", read: (uri, call) => `${uri} for ${call.threadId}`, list: () => "all" },
        reads: new Set(),
      },
      "init.ts",
    );
    const reads = new DeclaredReads(declarations);
    const read = (uri: string) => reads.uri({ readId: uri, uri, threadId: "t1", folders: [] });
    expect(await read("memo://")).toEqual({ text: "all", contentType: "text/markdown" });
    expect(await read("memo://x")).toEqual({ text: "memo://x for t1", contentType: "text/markdown" });
    await expect(read("other://x")).rejects.toThrow("no URI scheme other://");
  });
});

describe("the workspace host's reads", () => {
  // spec: DMN-1242
  test("a read gets the path, selector and page; strings are Markdown, paged answers say so, long text is cut", async () => {
    const seen: unknown[] = [];
    const { read } = host({
      name: "memo",
      description: "",
      extensions: [".memo"],
      read: (path, { selector, offset, limit, threadId, folders }) => {
        seen.push({ path, selector, offset, limit, threadId, folders });
        if (selector === "long") return "x".repeat(MAX_URI_TEXT + 1);
        return selector === "paged" ? { text: "rows", contentType: "text/plain", paged: true } : "text";
      },
    });
    expect(await read("r1")).toEqual({ text: "text", contentType: "text/markdown", paged: false });
    expect(await read("r2", { selector: "paged", offset: 3, limit: 2 })).toEqual({
      text: "rows",
      contentType: "text/plain",
      paged: true,
    });
    expect(seen[1]).toEqual({
      path: "/w/a.memo",
      selector: "paged",
      offset: 3,
      limit: 2,
      threadId: "t1",
      folders: ["/w"],
    });
    expect((await read("r3", { selector: "long" })).text).toEndWith(
      `\n\n[cut at ${MAX_URI_TEXT} characters of ${MAX_URI_TEXT + 1}]`,
    );
  });

  // spec: DMN-1242
  test("a throw or a wrong answer fails the read; an unknown reader is not found", async () => {
    const throwing = host({
      name: "bad",
      description: "",
      extensions: [".b"],
      read: () => Promise.reject(new Error("no")),
    });
    await expect(throwing.read("r1")).rejects.toThrow("no");
    const odd = host({ name: "odd", description: "", extensions: [".o"], read: () => ({ text: 1 }) as never });
    await expect(odd.read("r1")).rejects.toThrow(
      "the odd reader answered: expected a string or { text, contentType? }",
    );
    await expect(
      odd.reader.file({ readId: "r2", reader: "nope", path: "/x", threadId: "t", folders: [] }),
    ).rejects.toThrow("no file reader nope");
  });

  // spec: DMN-1244
  test("a cancel aborts the running read's signal, and a cancel before the read keeps it from running", async () => {
    let started = 0;
    const { reader, reads, read } = host({
      name: "slow",
      description: "",
      extensions: [".s"],
      read: (_path, { signal }) => {
        started++;
        const { promise, reject } = Promise.withResolvers<string>();
        signal.addEventListener("abort", () => reject(new Error("stopped")));
        return promise;
      },
    });
    const running = read("r1");
    await Promise.resolve();
    expect(reads.size).toBe(1);
    reader.cancel({ readId: "r1" });
    await expect(running).rejects.toThrow("reading /w/a.memo was cancelled");
    expect(reads.size).toBe(0);
    reader.cancel({ readId: "r2" });
    await expect(read("r2", { selector: "x" })).rejects.toThrow("reading /w/a.memo:x was cancelled");
    expect(started).toBe(1);
  });

  // spec: DMN-1244
  test("early cancels are consumed by a valid read and the oldest fall out first", async () => {
    const { reader, read } = host({ name: "memo", description: "", extensions: [".memo"], read: () => "text" });
    for (let id = 0; id < 256; id++) reader.cancel({ readId: String(id) });
    reader.cancel({ readId: "0" }); // A duplicate cancel does not refresh its position.
    reader.cancel({ readId: "256" });
    expect((await read("0")).text).toBe("text");

    await expect(read("1", { reader: "missing" })).rejects.toThrow("no file reader missing");
    await expect(read("1")).rejects.toThrow("reading /w/a.memo was cancelled");
    expect((await read("1")).text).toBe("text");
  });
});

describe("the thread host's choice of reader", () => {
  const root = join(dir, "work");
  const local = join(dir, "local");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(local, { recursive: true });
  writeFileSync(join(root, "a.tar.gz"), "");
  writeFileSync(join(root, "b.ZIP"), "");
  writeFileSync(join(root, "c.zip"), "");
  writeFileSync(join(root, "c.zip:odd"), "");
  writeFileSync(join(root, "@scoped.zip"), "");
  writeFileSync(join(local, "kept.zip"), "");
  mkdirSync(join(root, "dir.zip"));
  const READERS: DeclaredReader[] = [
    { name: "zz", description: "Z.", extensions: [".gz", ".zip"] },
    { name: "archive", description: "Archives.", extensions: [".zip", ".tar.gz"] },
  ];
  const readers = new FileReaders(READERS);

  // spec: DMN-1242
  test("a path is a file with a declared extension, then what follows its colon", () => {
    expect(readers.match("a.tar.gz", root, local)).toEqual({ reader: "archive", path: join(root, "a.tar.gz") });
    expect(readers.match("b.ZIP:x:y", root, local)).toEqual({
      reader: "archive",
      path: join(root, "b.ZIP"),
      selector: "x:y",
    });
    // A leading `@` is part of the name, as in pi's own `read`.
    expect(readers.match("@scoped.zip", root, local)).toEqual({ reader: "archive", path: join(root, "@scoped.zip") });
    expect(readers.match(`${join(root, "b.ZIP")}:`, "/", local)).toEqual({
      reader: "archive",
      path: join(root, "b.ZIP"),
    });
    expect(readers.match("local://kept.zip:m", root, local)).toEqual({
      reader: "archive",
      path: join(local, "kept.zip"),
      selector: "m",
    });
  });

  // spec: DMN-1241
  test("the longest extension wins, and an extension two readers declare is the first's by name", () => {
    expect(readers.match("a.tar.gz:m", root, local)?.reader).toBe("archive");
    writeFileSync(join(root, "only.gz"), "");
    expect(readers.match("only.gz", root, local)?.reader).toBe("zz");
    expect(readers.note()).toContain("- `.tar.gz`, `.zip`: Archives.\n- `.gz`: Z.");
  });

  // spec: DMN-1243
  test("missing files, folders, other extensions and paths leaving local:// are no reader's", () => {
    expect(readers.match("missing.zip:x", root, local)).toBeUndefined();
    expect(readers.match("dir.zip", root, local)).toBeUndefined();
    // A file named `c.zip:odd` reads as it is, even beside a `c.zip`; another selector of `c.zip` is the reader's.
    expect(readers.match("c.zip:odd", root, local)).toBeUndefined();
    expect(readers.match("c.zip:even", root, local)).toEqual({
      reader: "archive",
      path: join(root, "c.zip"),
      selector: "even",
    });
    expect(readers.match("notes.txt", root, local)).toBeUndefined();
    expect(readers.match("local://../work/b.ZIP", root, local)).toBeUndefined();
    expect(new FileReaders().match("b.ZIP", root, local)).toBeUndefined();
    expect(new FileReaders().note()).toBe("");
  });
});
