// Files a window attaches (`PUT <fileBase>/<workspaceId>?name=…`) against a real daemon: any kind of file is kept
// byte for byte in the data directory, and a refused or broken upload leaves nothing.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { WorkspaceList } from "@omfp/protocol";
import { receiveUpload, uploadName } from "../../src/features/files/upload.ts";
import { type RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";
import { hello } from "./support.ts";

const running: TestDaemon[] = [];
const sockets: RawSocket[] = [];
const folders: string[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const test of running.splice(0)) {
    await test.stop();
    removeDir(test);
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function temporary(): string {
  const folder = mkdtempSync(join(tmpdir(), "omfp-upload-"));
  folders.push(folder);
  return folder;
}

async function setup() {
  const test = await testDaemon();
  running.push(test);
  const { socket, hello: result } = await hello(test.daemon);
  sockets.push(socket);
  const { workspaces } = resultOf(await socket.request("workspaces.list", {})) as WorkspaceList;
  const id = workspaces[0]?.id ?? "";
  const base = `http://127.0.0.1:${test.daemon.port}${result.fileBase}`;
  return { test, id, base, put: (name: string) => `${base}/${id}?name=${encodeURIComponent(name)}` };
}

/** Waits until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

/** Whatever `<data>/uploads` holds. */
const kept = (dataDir: string) => {
  const uploads = join(dataDir, "uploads");
  return existsSync(uploads) ? readdirSync(uploads) : [];
};

// spec: DMN-2093
test("a zip is kept byte for byte outside the workspace, for the daemon's user alone", async () => {
  const { test, base, put } = await setup();
  // The start of a zip, then every byte value, over more than one chunk of the connection.
  const zip = new Uint8Array(3 * 1024 * 1024).map((_, i) => i * 31);
  zip.set([0x50, 0x4b, 0x03, 0x04]);
  const answers = await Promise.all([1, 2].map(() => fetch(put("my files.zip"), { method: "PUT", body: zip })));
  const paths: string[] = [];
  for (const answer of answers) {
    expect(answer.status).toBe(201);
    const { path, size } = (await answer.json()) as { path: string; size: number };
    expect(size).toBe(zip.length);
    expect(basename(path)).toBe("my files.zip");
    expect(Buffer.compare(readFileSync(path), zip)).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    paths.push(path);
  }
  expect(new Set(paths).size).toBe(2);
  // Only with the secret base, a known workspace and a name; nothing else takes a body.
  const wrong = base.replace(/[^/]+$/, "wrongkey");
  expect((await fetch(put(".."), { method: "PUT", body: "x" })).status).toBe(400);
  expect((await fetch(`${base}/unknown?name=a.zip`, { method: "PUT", body: "x" })).status).toBe(405);
  expect((await fetch(`${wrong}/x?name=a.zip`, { method: "PUT", body: "x" })).status).toBe(405);
  expect((await fetch(put("a.zip"), { method: "POST", body: "x" })).status).toBe(405);
  expect(kept(test.dataDir)).toHaveLength(2);
});

// spec: DMN-2093
test("a file over the limit is refused and an interrupted one goes, leaving nothing", async () => {
  const data = temporary();
  const url = "http://localhost/files/key/w?name=a.zip";
  const declared = new Request(url, { method: "PUT", body: "12345", headers: { "content-length": "5" } });
  expect((await receiveUpload(declared, data, 4)).status).toBe(413);
  const chunks = (last: (controller: ReadableStreamDefaultController<Uint8Array>) => void) =>
    new Request(url, {
      method: "PUT",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(3));
          last(controller);
        },
      }),
    });
  const streamed = chunks((controller) => {
    controller.enqueue(new Uint8Array(3));
    controller.close();
  });
  expect((await receiveUpload(streamed, data, 4)).status).toBe(413);
  const broken = chunks((controller) => controller.error(new Error("gone")));
  await expect(receiveUpload(broken, data)).rejects.toThrow("gone");
  expect(kept(data)).toEqual([]);
});

// spec: DMN-2093
test("a window that disconnects during an upload leaves nothing", async () => {
  const { test, id, base } = await setup();
  const data = test.dataDir;
  const socket = connect(test.daemon.port, "127.0.0.1");
  socket.write(
    `PUT ${new URL(base).pathname}/${id}?name=a.zip HTTP/1.1\r\nHost: 127.0.0.1:${test.daemon.port}\r\nContent-Length: 1000000\r\n\r\npart`,
  );
  await until(() => kept(data).length === 1);
  socket.destroy();
  await until(() => kept(data).length === 0);
});

// spec: DMN-2093
test("a kept name is one segment that reads back from a quoted path", () => {
  expect(uploadName("report.zip")).toBe("report.zip");
  expect(uploadName("../../etc/pass\\wd")).toBe(".._.._etc_pass_wd");
  expect(uploadName('a"b\nc\u202ed.zip')).toBe("a_b_c_d.zip");
  expect(uploadName(".env")).toBe(".env");
  for (const none of ["", "  ", ".", ".."]) expect(uploadName(none)).toBeUndefined();
  const long = uploadName(`${"é".repeat(300)}.zip`) ?? "";
  expect(long.endsWith("é.zip")).toBe(true);
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
});
