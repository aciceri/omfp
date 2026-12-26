/**
 * The flavor's file readers (`readers/`) on small files each test writes into a temporary folder: archives (zip, tar,
 * tar.gz, tar.zst), SQLite databases, JSON and JSON Lines through jq, PDF text and Jupyter notebooks.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync, gzipSync, zstdCompressSync } from "node:zlib";
import type { Context, FileReadCall, ReaderAnswer } from "../../../daemon/src/workspace/api.ts";
import { archiveReader } from "../../src/readers/archive.ts";
import { readers } from "../../src/readers/index.ts";
import { jsonReader } from "../../src/readers/json.ts";
import { notebookReader } from "../../src/readers/notebook.ts";
import { pdfReader } from "../../src/readers/pdf.ts";
import { sqliteReader } from "../../src/readers/sqlite.ts";
import { checkQuery } from "../../src/readers/sqlite-query.ts";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omfp-readers-"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A file of the test's folder holding `content`; its path. */
function file(name: string, content: string | Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** What a reader's `read` gets, with `extra` over the defaults. */
function call(extra: Partial<FileReadCall> = {}): FileReadCall {
  return { threadId: "t1", folders: [dir], signal: new AbortController().signal, ...extra };
}

/** The text of an answer. */
function textOf(answer: ReaderAnswer): string {
  return typeof answer === "string" ? answer : answer.text;
}

/**
 * A zip archive of `members` (deflated, or stored when `stored`; names UTF-8, or the raw bytes of `cp437`; `size` the
 * declared size when it is not the data's), with the archive comment `comment`.
 */
function zip(
  members: { name: string; data: string | Uint8Array; stored?: boolean; cp437?: Uint8Array; size?: number }[],
  comment: Uint8Array = new Uint8Array(),
): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const data = Buffer.from(member.data);
    const body = member.stored === true ? data : deflateRawSync(data);
    const name = member.cp437 === undefined ? Buffer.from(member.name) : Buffer.from(member.cp437);
    const fields = (header: Buffer, at: number) => {
      header.writeUInt16LE(20, at);
      header.writeUInt16LE(member.cp437 === undefined ? 0x800 : 0, at + 2);
      header.writeUInt16LE(member.stored === true ? 0 : 8, at + 4);
      header.writeUInt16LE(0, at + 6);
      header.writeUInt16LE(((2024 - 1980) << 9) | (5 << 5) | 17, at + 8);
      header.writeUInt32LE(crc32(data), at + 10);
      header.writeUInt32LE(body.length, at + 14);
      header.writeUInt32LE(member.size ?? data.length, at + 18);
      header.writeUInt16LE(name.length, at + 22);
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    fields(local, 4);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    fields(central, 6);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, end, comment]);
}

/**
 * A tar archive of `members` (GNU long-name and long-link entries before names and link targets over 100 bytes;
 * `link` makes a hard link, `symlink` a symbolic one, `sparse` a GNU sparse member of that logical size, `global` a
 * pax global header before the member).
 */
function tar(
  members: {
    name: string;
    data?: string;
    link?: string;
    symlink?: string;
    sparse?: number;
    global?: Record<string, string>;
  }[],
): Uint8Array {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string, target = "", realSize?: number) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0);
    block.write("0000644\0", 100);
    block.write("0000000\0", 108);
    block.write("0000000\0", 116);
    block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    block.write(`${(1_700_000_000).toString(8).padStart(11, "0")}\0`, 136);
    block.write(type, 156);
    block.write(target.slice(0, 100), 157);
    if (realSize !== undefined) block.write(`${realSize.toString(8).padStart(11, "0")}\0`, 483);
    block.write("ustar\0" + "00", 257);
    block.fill(" ", 148, 156);
    const sum = block.reduce((total, byte) => total + byte, 0);
    block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return block;
  };
  const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const member of members) {
    const data = Buffer.from(member.data ?? "");
    if (member.global !== undefined) {
      // Each record is `<length> <key>=<value>\n`, its length counting its own digits.
      const records = Object.entries(member.global).map(([key, value]) => {
        const body = ` ${key}=${value}\n`;
        let length = body.length + 1;
        while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
        return `${length}${body}`;
      });
      const pax = Buffer.from(records.join(""));
      blocks.push(header("pax_global_header", pax.length, "g"), padded(pax));
    }
    if (Buffer.byteLength(member.name) > 100) {
      const name = Buffer.from(`${member.name}\0`);
      blocks.push(header("././@LongLink", name.length, "L"), padded(name));
    }
    const directory = member.name.endsWith("/");
    const target = member.link ?? member.symlink;
    if (target !== undefined && Buffer.byteLength(target) > 100) {
      const long = Buffer.from(`${target}\0`);
      blocks.push(header("././@LongLink", long.length, "K"), padded(long));
    }
    const type =
      member.sparse !== undefined
        ? "S"
        : member.link !== undefined
          ? "1"
          : member.symlink !== undefined
            ? "2"
            : directory
              ? "5"
              : "0";
    const size = type === "0" || type === "S" ? data.length : 0;
    blocks.push(header(member.name, size, type, target, member.sparse), padded(data));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** A PDF of one Helvetica line of text per page. */
function pdf(pages: string[]): Uint8Array {
  const objects: string[] = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  pages.forEach((text, i) => {
    const stream = text === "" ? "" : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects[4 + i * 2] =
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> " +
      `/Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

describe("archives", () => {
  const MEMBERS = [
    { name: "README.md", data: "# Hello\n" },
    { name: "src/", data: "", stored: true },
    { name: "src/main.ts", data: "console.log(1);\n".repeat(50) },
    { name: "src/raw.txt", data: "stored as is", stored: true },
    { name: "logo.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]) },
  ];

  // spec: DMN-1246
  test("a zip lists its members; a member reads as text, a folder lists its members, binary is described", async () => {
    const path = file("project.zip", zip(MEMBERS));
    const reader = archiveReader();
    const listing = textOf(await reader.read(path, call()));
    expect(listing.split("\n")[0]).toBe(`${path}: 4 files, 828 B uncompressed`);
    expect(listing).toMatch(/ 800 B {2}2024-05-17 00:00 {2}src\/main\.ts$/m);
    expect(listing).toMatch(/^ {8}- {2}.{16} {2}src\/$/m);
    expect(textOf(await reader.read(path, call({ selector: "README.md" })))).toBe("# Hello\n");
    expect(textOf(await reader.read(path, call({ selector: "./src/raw.txt" })))).toBe("stored as is");
    expect(textOf(await reader.read(path, call({ selector: "src/main.ts" })))).toStartWith("console.log(1);\n");
    expect(textOf(await reader.read(path, call({ selector: "logo.png" })))).toBe(
      "logo.png is binary (8 B); it is not shown",
    );
    const folder = textOf(await reader.read(path, call({ selector: "src" }))).split("\n");
    expect(folder[0]).toBe(`${path}:src/: 2 files, 812 B uncompressed`);
    expect(folder.length).toBe(3);
    await expect(reader.read(path, call({ selector: "nope.txt" }))).rejects.toThrow(
      `${path} has no member nope.txt; read ${path} to list them`,
    );
    await expect(archiveReader({ maxMemberBytes: 100 }).read(path, call({ selector: "src/main.ts" }))).rejects.toThrow(
      "member src/main.ts is 800 bytes, over 100 (maxMemberBytes)",
    );
  });

  // spec: DMN-1246
  test("tar, tar.gz and tar.zst list and read their members, long names included", async () => {
    const long = `${"deep/".repeat(25)}file.txt`;
    const plain = tar([{ name: "a.txt", data: "alpha" }, { name: "dir/" }, { name: long, data: "far down" }]);
    const reader = archiveReader();
    for (const [name, bytes] of [
      ["bundle.tar", plain],
      ["bundle.tar.gz", gzipSync(plain)],
      ["bundle.tgz", gzipSync(plain)],
      ["bundle.tar.zst", zstdCompressSync(plain)],
    ] as const) {
      const path = file(name, bytes);
      const listing = textOf(await reader.read(path, call())).split("\n");
      expect(listing[0]).toBe(`${path}: 2 files, 13 B uncompressed`);
      expect(listing.slice(1).map((line) => line.split("  ").at(-1))).toEqual(["a.txt", "dir/", long]);
      expect(textOf(await reader.read(path, call({ selector: "a.txt" })))).toBe("alpha");
      expect(textOf(await reader.read(path, call({ selector: long })))).toBe("far down");
    }
  });

  // spec: DMN-1246
  test("the extensions are options", () => {
    expect(archiveReader({ zip: [".zip"], tar: [".tar"] }).extensions).toEqual([".zip", ".tar"]);
  });

  // spec: DMN-1246
  test("members stored as ./name read by either name; legacy zip names decode as CP437; a comment is no end record", async () => {
    const reader = archiveReader();
    const dotted = file(
      "dotted.tar",
      tar([
        { name: "./hello.txt", data: "hi" },
        { name: "./docs/a.md", data: "# A" },
      ]),
    );
    expect(textOf(await reader.read(dotted, call({ selector: "hello.txt" })))).toBe("hi");
    expect(textOf(await reader.read(dotted, call({ selector: "./hello.txt" })))).toBe("hi");
    expect(textOf(await reader.read(dotted, call({ selector: "docs" }))).split("\n")[1]).toEndWith("./docs/a.md");
    // `é` is 0x82 in CP437.
    const legacy = file(
      "legacy.zip",
      zip([{ name: "", data: "bonjour", cp437: new Uint8Array([0x63, 0x61, 0x66, 0x82]) }]),
    );
    expect(textOf(await reader.read(legacy, call()))).toEndWith("  café");
    expect(textOf(await reader.read(legacy, call({ selector: "café" })))).toBe("bonjour");
    // An archive comment ending like an end record is no end record.
    const fake = Buffer.concat([Buffer.from("note PK"), Buffer.from([0x05, 0x06]), Buffer.alloc(18)]);
    const commented = file("commented.zip", zip([{ name: "hello.txt", data: "hello" }], fake));
    expect(textOf(await reader.read(commented, call({ selector: "hello.txt" })))).toBe("hello");
    // Data before the archive (a launcher, an executable jar) shifts its offsets.
    const launcher = Buffer.from('#!/bin/sh\nexec java -jar "$0"\n');
    const prefixed = file("app.jar", Buffer.concat([launcher, zip([{ name: "hello.txt", data: "hello" }])]));
    expect(textOf(await reader.read(prefixed, call({ selector: "hello.txt" })))).toBe("hello");
  });

  // spec: DMN-1246
  test("a truncated member or a damaged header is refused; pax global headers apply; early reads of compressed tars close the file", async () => {
    const whole = tar([{ name: "test.txt", data: "x".repeat(100) }]);
    const cut = file("cut.tar", whole.subarray(0, 512 + 3));
    await expect(archiveReader().read(cut, call({ selector: "test.txt" }))).rejects.toThrow(
      "member test.txt is cut short: the archive is truncated",
    );
    // A header whose size was changed without its checksum is refused, not read as an empty member.
    const altered = Buffer.from(tar([{ name: "a.txt", data: "abc" }]));
    altered.write("00000000000\0", 124);
    await expect(archiveReader().read(file("altered.tar", altered), call({ selector: "a.txt" }))).rejects.toThrow(
      "the archive is damaged: a header fails its checksum",
    );
    // A pax global header holds for the members after it.
    const global = file("global.tar", tar([{ name: "header.txt", data: "abc", global: { path: "actual.txt" } }]));
    expect(textOf(await archiveReader().read(global, call()))).toEndWith("  actual.txt");
    expect(textOf(await archiveReader().read(global, call({ selector: "actual.txt" })))).toBe("abc");
    const big = randomBytes(4 * 1024 * 1024).toString("base64");
    const path = file(
      "big.tar.gz",
      gzipSync(
        tar([
          { name: "first.txt", data: "first" },
          { name: "big.txt", data: big },
        ]),
      ),
    );
    const open = () => readdirSync("/dev/fd").length;
    const before = open();
    for (let read = 0; read < 20; read++) {
      expect(textOf(await archiveReader().read(path, call({ selector: "first.txt" })))).toBe("first");
    }
    // The files close a moment after their streams are destroyed.
    for (let turn = 0; turn < 200 && open() > before; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(open()).toBeLessThanOrEqual(before);
  });

  // spec: DMN-1246
  test("a zip member short of its size or failing its CRC is refused; a read cancelled before it starts reads nothing", async () => {
    const damaged = file("damaged.zip", zip([{ name: "short.txt", data: "abc", stored: true, size: 100 }]));
    await expect(archiveReader().read(damaged, call({ selector: "short.txt" }))).rejects.toThrow(
      "member short.txt holds 3 bytes of its 100: the archive is damaged",
    );
    const bytes = Buffer.from(zip([{ name: "amount.txt", data: "amount=100", stored: true }]));
    bytes[bytes.indexOf("amount=100") + "amount=".length] = "9".charCodeAt(0);
    const corrupt = file("corrupt.zip", bytes);
    await expect(archiveReader().read(corrupt, call({ selector: "amount.txt" }))).rejects.toThrow(
      "member amount.txt fails its CRC-32 check: the archive is damaged",
    );
    const cancelled = new AbortController();
    cancelled.abort(new Error("the call was cancelled"));
    const plain = file("plain.tar", tar([{ name: "a.txt", data: "a" }]));
    for (const path of [damaged, plain]) {
      await expect(archiveReader().read(path, call({ signal: cancelled.signal }))).rejects.toThrow(
        "the call was cancelled",
      );
    }
  });

  // spec: DMN-1246
  test("tar links list their targets and read them; one leaving the archive is refused", async () => {
    const linked = file(
      "linked.tar",
      tar([
        { name: "dir/a.txt", data: "abc" },
        { name: `${"deep/".repeat(24)}far.txt`, data: "far" },
        { name: "long.txt", link: `${"deep/".repeat(24)}far.txt` },
        { name: "b.txt", link: "dir/a.txt" },
        { name: "dir/c.txt", symlink: "a.txt" },
        { name: "d.txt", symlink: "dir/c.txt" },
        { name: "e.txt", symlink: "../outside" },
      ]),
    );
    const reader = archiveReader();
    const listing = textOf(await reader.read(linked, call()));
    expect(listing).toContain("  b.txt => dir/a.txt");
    expect(listing).toContain("  dir/c.txt -> a.txt");
    for (const name of ["b.txt", "dir/c.txt", "d.txt"]) {
      expect(textOf(await reader.read(linked, call({ selector: name })))).toBe("abc");
    }
    // A GNU long link: its whole target, and no `././@LongLink` member.
    expect(textOf(await reader.read(linked, call({ selector: "long.txt" })))).toBe("far");
    expect(listing).not.toContain("@LongLink");
    await expect(reader.read(linked, call({ selector: "e.txt" }))).rejects.toThrow(
      "member e.txt is a symbolic link to ../outside, outside the archive",
    );
  });

  // spec: DMN-1246
  test("a sparse tar member lists its logical size and is refused, whatever maxMemberBytes", async () => {
    const sparse = file(
      "sparse.tar",
      tar([
        { name: "holes.bin", data: "packed", sparse: 10_005 },
        { name: "z.txt", data: "z" },
      ]),
    );
    const listing = textOf(await archiveReader().read(sparse, call()));
    expect(listing).toMatch(/^ {3}9\.8 KB {2}.{16} {2}holes\.bin$/m);
    await expect(archiveReader({ maxMemberBytes: 1 }).read(sparse, call({ selector: "holes.bin" }))).rejects.toThrow(
      "member holes.bin is a sparse file, which this reader does not read; extract it with tar",
    );
    expect(textOf(await archiveReader().read(sparse, call({ selector: "z.txt" })))).toBe("z");
  });
});

describe("SQLite", () => {
  let path: string;
  beforeAll(() => {
    path = join(dir, "shop.sqlite");
    const db = new Database(path);
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, note TEXT, avatar BLOB)");
    db.exec("CREATE VIEW names AS SELECT name FROM users");
    const insert = db.prepare("INSERT INTO users (name, note, avatar) VALUES (?, ?, ?)");
    insert.run("Ada", "likes | pipes\nand lines", new Uint8Array([1, 2, 3]));
    insert.run("Grace", null, null);
    insert.run("Linus", "x".repeat(50), null);
    db.exec("CREATE TABLE big (n INTEGER)");
    db.prepare("INSERT INTO big (n) VALUES (?)").run(9223372036854775807n);
    db.exec("CREATE TABLE sqliteData (x)");
    db.close();
  });

  // spec: DMN-1247
  test("the file shows the schema", async () => {
    const answer = await sqliteReader().read(path, call());
    expect(answer).toMatchObject({ contentType: "text/plain", paged: false });
    expect(textOf(answer).split("\n")).toEqual([
      `${path}: SQLite, 3 tables, 1 view. Read \`<file>:<table>\` for a table's rows or \`<file>:SELECT …\` for a query's.`,
      "",
      "CREATE TABLE big (n INTEGER);",
      "CREATE TABLE sqliteData (x);",
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, note TEXT, avatar BLOB);",
      "CREATE VIEW names AS SELECT name FROM users;",
    ]);
  });

  // spec: DMN-1247
  test("64-bit integers stay exact; a query may end with a line comment", async () => {
    expect(textOf(await sqliteReader().read(path, call({ selector: "big" })))).toContain("| 9223372036854775807 |");
    const commented = await sqliteReader().read(
      path,
      call({ selector: "SELECT name FROM users WHERE id = 2 -- Grace" }),
    );
    expect(textOf(commented)).toContain("| Grace |");
    // Column names are escaped like cells.
    const header = textOf(await sqliteReader().read(path, call({ selector: "SELECT 'a' || 'b'" }))).split("\n");
    expect(header.slice(0, 3)).toEqual(["| 'a' \\|\\| 'b' |", "| --- |", "| ab |"]);
  });

  // spec: DMN-1247
  test("a table's rows come a page at a time as a Markdown table", async () => {
    const reader = sqliteReader({ rows: 2, maxCellChars: 10 });
    const first = await reader.read(path, call({ selector: "Users" }));
    expect(first).toMatchObject({ contentType: "text/markdown", paged: true });
    expect(textOf(first).split("\n")).toEqual([
      "| id | name | note | avatar |",
      "| --- | --- | --- | --- |",
      "| 1 | Ada | likes \\| p… | <blob 3 bytes> |",
      "| 2 | Grace | NULL | NULL |",
      "",
      "[rows 1-2; read on with offset 3]",
    ]);
    const last = textOf(await reader.read(path, call({ selector: "users", offset: 3 }))).split("\n");
    expect(last.slice(2)).toEqual(["| 3 | Linus | xxxxxxxxxx… | NULL |", "", "[rows 3-3, the last]"]);
    expect(textOf(await reader.read(path, call({ selector: "names", offset: 2, limit: 1 })))).toContain("| Grace |");
  });

  // spec: DMN-1247
  test("a read-only query runs; anything that could write is refused and the database stays as it was", async () => {
    const reader = sqliteReader();
    const query = "WITH n AS (SELECT name FROM users WHERE name LIKE 'G%') SELECT name, 'a;b' AS s FROM n;";
    expect(
      textOf(await reader.read(path, call({ selector: query })))
        .split("\n")
        .slice(0, 3),
    ).toEqual(["| name | s |", "| --- | --- |", "| Grace | a;b |"]);
    for (const write of ["DELETE FROM users", "SELECT 1; DROP TABLE users", "PRAGMA journal_mode = WAL"]) {
      await expect(reader.read(path, call({ selector: write }))).rejects.toThrow();
    }
    await expect(reader.read(path, call({ selector: "WITH x AS (SELECT 1) DELETE FROM users" }))).rejects.toThrow();
    expect(() => checkQuery("UPDATE users SET name = 'x'")).toThrow("this reader only reads");
    expect(() => checkQuery("SELECT 1; SELECT 2")).toThrow("one statement at a time");
    expect(checkQuery(" -- the names\nSELECT name FROM users; -- done")).toBe(" -- the names\nSELECT name FROM users");
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 3 });
    db.close();
  });

  // spec: DMN-1247
  test("a query over its time is stopped; a file that is no database is refused", async () => {
    const endless = "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT count(*) FROM r";
    await expect(sqliteReader({ timeoutMs: 200 }).read(path, call({ selector: endless }))).rejects.toThrow(
      `reading ${path} took more than 200 ms`,
    );
    const other = file("notes.db", "just some text, no database");
    await expect(sqliteReader().read(other, call())).rejects.toThrow(
      `${other} is not a SQLite database; read it with raw: true`,
    );
  });
});

describe("JSON", () => {
  // spec: DMN-1825
  test("jq filters see the workspace's current environment", async () => {
    const path = file("env.json", "{}");
    const previous = process.env.OMFP_TEST_JQ_ENV;
    process.env.OMFP_TEST_JQ_ENV = "current-value";
    try {
      const answer = await jsonReader().read(path, call({ selector: "$ENV.OMFP_TEST_JQ_ENV" }));
      expect(textOf(answer)).toBe('"current-value"');
    } finally {
      if (previous === undefined) delete process.env.OMFP_TEST_JQ_ENV;
      else process.env.OMFP_TEST_JQ_ENV = previous;
    }
  });

  // spec: DMN-1248
  test("a JSON file reads pretty-printed, a filter answers jq's output, JSON Lines one value per line", async () => {
    const reader = jsonReader();
    const path = file("package.json", '{"name":"x","dependencies":{"b":"1","a":"2"}}');
    expect(await reader.read(path, call())).toEqual({
      text: '{\n  "name": "x",\n  "dependencies": {\n    "b": "1",\n    "a": "2"\n  }\n}',
      contentType: "application/json",
    });
    expect(textOf(await reader.read(path, call({ selector: ".dependencies | keys[]" })))).toBe('"a"\n"b"');
    const lines = file("events.jsonl", '{"level":"error","msg":"boom"}\n{"level":"info","msg":"ok"}\n');
    expect(textOf(await reader.read(lines, call()))).toBe(
      '{"level":"error","msg":"boom"}\n{"level":"info","msg":"ok"}',
    );
    expect(textOf(await reader.read(lines, call({ selector: 'select(.level == "error") | .msg' })))).toBe('"boom"');
    // The filter is never an option of jq's.
    expect(textOf(await reader.read(path, call({ selector: "-1" })))).toBe("-1");
  });

  // spec: DMN-1248
  test("a bad filter fails with jq's message; long output is cut; without jq the read says how to fix it", async () => {
    const path = file("numbers.json", JSON.stringify(Array.from({ length: 1000 }, (_, i) => i)));
    await expect(jsonReader().read(path, call({ selector: ".[" }))).rejects.toThrow("jq failed: jq: error");
    const cut = textOf(await jsonReader({ maxOutputBytes: 64 }).read(path, call({ selector: ".[]" })));
    expect(cut).toEndWith("\n\n[cut at 64 bytes of jq's output: narrow the filter]");
    expect(cut.startsWith("0\n1\n2\n")).toBe(true);
    await expect(jsonReader({ jq: join(dir, "no-jq") }).read(path, call())).rejects.toThrow(
      "install jq, set the readers' json.jq option, or read the file with raw: true",
    );
  });

  // spec: DMN-1248
  test("jq's error output never stalls it; a read cancelled before jq starts runs no jq", async () => {
    const path = file("null.json", "null");
    const noisy = await jsonReader({ timeoutMs: 20_000 }).read(
      path,
      call({ selector: "range(0;100000) | debug | empty" }),
    );
    expect(textOf(noisy)).toBe("");
    const cancelled = new AbortController();
    cancelled.abort(new Error("the call was cancelled"));
    await expect(jsonReader().read(path, call({ signal: cancelled.signal }))).rejects.toThrow("the call was cancelled");
  });
});

describe("PDF", () => {
  // spec: DMN-1249
  test("a PDF reads as text page by page; a selector picks pages; maxPages bounds a read", async () => {
    const path = file("report.pdf", pdf(["First page text", "", "Third page text"]));
    const all = textOf(await pdfReader().read(path, call()));
    expect(all.split("\n\n")).toEqual([
      `${path}: 3 pages`,
      "## Page 1",
      "First page text",
      "## Page 2",
      "(no text on this page: a scan or drawings)",
      "## Page 3",
      "Third page text",
    ]);
    expect(textOf(await pdfReader().read(path, call({ selector: "3" })))).toBe(
      `${path}: 3 pages\n\n## Page 3\n\nThird page text`,
    );
    const bounded = textOf(await pdfReader({ maxPages: 1 }).read(path, call()));
    expect(bounded).toEndWith(`[pages 1-1 of 3: read \`${path}:2-\` for more]`);
    await expect(pdfReader().read(path, call({ selector: "4" }))).rejects.toThrow("pages 4 are not within 1-3");
    await expect(pdfReader({ maxBytes: 10 }).read(path, call())).rejects.toThrow("(maxBytes); read it with raw: true");
    // The rest of a selection over maxPages, in its order.
    const some = textOf(await pdfReader({ maxPages: 1 }).read(path, call({ selector: "3,1-2" })));
    expect(some).toEndWith(`[1 pages shown of 3: read \`${path}:1-2\` for more]`);
  });
});

describe("notebooks", () => {
  const NOTEBOOK = {
    metadata: { kernelspec: { display_name: "Python 3", language: "python" }, language_info: { name: "python" } },
    cells: [
      { cell_type: "markdown", source: ["# Analysis\n", "Some words."] },
      {
        cell_type: "code",
        execution_count: 1,
        source: "print('hi')\n1 / 0",
        outputs: [
          { output_type: "stream", name: "stdout", text: ["hi\n"] },
          { output_type: "error", ename: "ZeroDivisionError", evalue: "division by zero", traceback: ["..."] },
        ],
      },
      {
        cell_type: "code",
        execution_count: 2,
        source: "df",
        outputs: [
          {
            output_type: "execute_result",
            data: { "text/plain": "x".repeat(30), "text/html": "<table></table>" },
          },
          { output_type: "display_data", data: { "image/png": "iVBOR..." } },
        ],
      },
    ],
  };

  // spec: DMN-1250
  test("a notebook reads as Markdown cells with summarized outputs; a selector picks cells", async () => {
    const path = file("analysis.ipynb", JSON.stringify(NOTEBOOK));
    const text = textOf(await notebookReader({ maxOutputChars: 10 }).read(path, call()));
    expect(text.split("\n\n")).toEqual([
      `# ${path}`,
      "Python 3, 3 cells",
      "## [1] markdown",
      "# Analysis\nSome words.",
      "## [2] code · run 1",
      "```python\nprint('hi')\n1 / 0\n```",
      "Output (stdout):\n```\nhi\n```",
      "Error: ZeroDivisionError: division by zero",
      "## [3] code · run 2",
      "```python\ndf\n```",
      "Result (text/html not shown):\n```\nxxxxxxxxxx\n… [20 more characters]\n```",
      "Display: (image/png not shown)",
    ]);
    const one = textOf(await notebookReader().read(path, call({ selector: "1" })));
    expect(one).toBe(`# ${path}\n\nPython 3, 3 cells\n\n## [1] markdown\n\n# Analysis\nSome words.`);
    await expect(notebookReader().read(path, call({ selector: "x" }))).rejects.toThrow(
      '"x" is no cell selector: use 3, 2-5, 4- or 1,4-6',
    );
  });
});

describe("the readers part", () => {
  /** The readers a fake context saw declared, by name with their extensions. */
  function declared(options?: Parameters<typeof readers>[1]) {
    const seen: [string, string[]][] = [];
    const ctx = {
      agents: {
        reader: ({ name, extensions }: { name: string; extensions: string[] }) => seen.push([name, extensions]),
      },
    };
    readers(ctx as unknown as Context, options);
    return seen;
  }

  // spec: DMN-1245
  test("declares every reader by default; false leaves one out, an object configures it", () => {
    expect(declared().map(([name]) => name)).toEqual(["archive", "sqlite", "json", "pdf", "notebook"]);
    expect(declared({ archive: false, pdf: false, sqlite: { extensions: [".sqlite"] } })).toEqual([
      ["sqlite", [".sqlite"]],
      ["json", [".json", ".jsonl", ".ndjson"]],
      ["notebook", [".ipynb"]],
    ]);
  });
});
