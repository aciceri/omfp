/** DMN-1819. A daemon-owned bare repository under dataDir, not a checkout or an input to the agent.
 * Fast import produces immutable objects. Remember the resulting OIDs before moving main with a Git CAS.
 * After a crash either tip is known. A reader's divergent branch is never reset, imported or executed.
 * Only constant paths and instructions enter the stream. All declaration text is length-framed data.
 */
import { lstat, mkdir, mkdtemp, opendir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isObject } from "@omfp/core";
import { OverlayRepository } from "@omfp/protocol";
import type { KernelContext } from "../../kernel/context.ts";
import { ulid } from "../../kernel/ids.ts";
import type { Journal, Revision } from "./journal.ts";

const oid = /^[0-9a-f]{40}$/;
const branch = "refs/heads/main";
const git = Bun.which("git");
const environment = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  PATH: process.env.PATH ?? "",
};
class PublicationError extends Error {
  constructor(
    readonly stage: string,
    readonly reason: "unavailable" | "diverged",
    readonly detail: string,
  ) {
    super(
      `Could not publish the workspace Git copy during ${stage} (${detail}). The journal is still authoritative. Check the copy before retrying.`,
    );
  }
}
function code(e: unknown) {
  return isObject(e) && typeof e.code === "string" && /^E[A-Z]{1,16}$/.test(e.code) ? e.code : "unknown";
}
async function run(directory: string, stage: string, args: readonly string[], input?: string) {
  if (!git) throw new PublicationError(stage, "unavailable", "Git was not found");
  const proc = Bun.spawn(
    [
      git,
      "--git-dir=.",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "gc.auto=0",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    {
      cwd: directory,
      env: environment,
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
    },
  );
  // The only successful output is one hash per imported revision (at most sixteen).
  const reader = proc.stdout.getReader();
  const buffer = Buffer.alloc(2048);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.length > buffer.length) {
        proc.kill("SIGKILL");
        await proc.exited;
        throw new PublicationError(stage, "unavailable", "response limit");
      }
      buffer.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const output = buffer.toString("utf8", 0, length);
  const status = await proc.exited;
  if (status === 1 && stage === "read tip") return "";
  if (status !== 0 || proc.signalCode)
    throw new PublicationError(
      stage,
      stage === "advance main" ? "diverged" : "unavailable",
      String(proc.signalCode ?? `exit ${status}`),
    );
  return output.trim();
}
async function privateDir(path: string) {
  let created = false;
  try {
    await mkdir(path, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (code(error) !== "EEXIST") throw error;
  }
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))
    throw new PublicationError(
      "open private directory",
      "unavailable",
      "expected an owned directory with no group or other permissions",
    );
  return created;
}
/** Only promote a fully initialized repository into an empty, private directory. A crash before
 * the rename leaves the destination empty. Never run init over an existing reader's repository. */
async function prepare(dir: string) {
  if (!(await privateDir(dir))) {
    const entries = await opendir(dir);
    try {
      if (await entries.read()) return;
    } finally {
      await entries.close();
    }
  }
  const scratch = await mkdtemp(`${dir}.creating-`);
  try {
    await run(scratch, "initialize", [
      "init",
      "--quiet",
      "--bare",
      "--object-format=sha1",
      "--initial-branch=main",
      "--template=",
    ]);
    await rename(scratch, dir);
  } catch (primary) {
    try {
      await rm(scratch, { recursive: true, force: true });
    } catch (cleanup) {
      const cause = primary instanceof PublicationError ? primary.message : code(primary);
      throw new PublicationError("initialize", "unavailable", `${cause}, staging cleanup failed (${code(cleanup)})`);
    }
    throw primary;
  }
}
function data(value: string) {
  return `data ${Buffer.byteLength(value)}\n${value}\n`;
}
function batch(rows: readonly Revision[], tip: string) {
  const temporary = `refs/omfp/staging-${ulid()}`;
  let stream = "";
  for (const [index, row] of rows.entries()) {
    const entry = row.entry;
    const mark = `:${index + 1}`;
    const from = index ? `:${index}` : tip;
    stream +=
      "commit " +
      temporary +
      "\nmark " +
      mark +
      "\ncommitter OMFP " +
      entry.actor.kind +
      " <overlay@localhost> " +
      Math.floor(entry.time / 1000) +
      " +0000\n";
    stream += data(`${entry.summary}\n`);
    if (from) stream += `from ${from}\n`;
    stream += `deleteall\nM 100644 inline overlay.json\n${data(`${JSON.stringify(row.document, null, 2)}\n`)}`;
    stream += `M 100644 inline revision.json\n${data(`${JSON.stringify(entry, null, 2)}\n`)}\nget-mark ${mark}\n`;
  }
  // Never leave a second branch. The objects are retained by the following update-ref.
  return `${stream}reset ${temporary}\n\ndone\n`;
}

type Pending = { readonly promise: Promise<OverlayRepository>; target: Revision };
export class OverlayGit {
  readonly #active = new Map<string, Pending>();
  readonly #reported = new Map<string, string>();
  #stopped = false;
  constructor(
    private readonly k: KernelContext,
    private readonly history: Journal,
  ) {
    k.onStop(async () => {
      this.#stopped = true;
      await Promise.all([...this.#active.values()].map((item) => item.promise));
    });
    k.workspaces.onRemoved(({ id }) => {
      this.#reported.delete(id);
    });
  }
  async publish(id: string, row: Revision): Promise<OverlayRepository> {
    const path = `overlays/${id}/${row.generation}.git`;
    try {
      const result = await this.#share(id, path, row);
      if (result.kind === "pending") return result;
      const commit = this.history.published(id, row, result.commit);
      if (!commit) return OverlayRepository({ kind: "pending", path, reason: "busy" });
      this.#reported.delete(id);
      return OverlayRepository({ kind: "synced", path, commit });
    } catch (e) {
      return this.#failure(id, path, e);
    }
  }
  #failure(id: string, path: string, e: unknown) {
    const error = e instanceof PublicationError ? e : new PublicationError("maintain Git copy", "unavailable", code(e));
    if (this.#reported.get(id) !== error.message) {
      this.#reported.set(id, error.message);
      this.k.log(`Overlay ${id} ${error.message}`);
    }
    return OverlayRepository({ kind: "pending", path, reason: error.reason });
  }
  #share(id: string, path: string, row: Revision): Promise<OverlayRepository> {
    const current = this.#active.get(path);
    if (current) {
      if (current.target.ordinal < row.ordinal) current.target = row;
      return current.promise;
    }
    if (this.#stopped || this.#active.size >= 4)
      return Promise.resolve(OverlayRepository({ kind: "pending", path, reason: "busy" }));
    const promise = this.#publish(id, path, row)
      .catch((e: unknown) => this.#failure(id, path, e))
      .finally(() => this.#active.delete(path));
    this.#active.set(path, { target: row, promise });
    return promise;
  }
  async #publish(id: string, path: string, first: Revision): Promise<OverlayRepository> {
    const root = join(this.k.paths.dataDir, "overlays");
    const dir = join(this.k.paths.dataDir, path);
    await privateDir(root);
    await privateDir(join(root, id));
    await prepare(dir);
    // This directory belongs to the daemon. Do not follow a redirected HEAD or main.
    const head = await lstat(join(dir, "HEAD"));
    if (!head.isFile() || head.size > 80 || (await readFile(join(dir, "HEAD"), "utf8")).trim() !== `ref: ${branch}`)
      throw new PublicationError("read HEAD", "diverged", "expected main");
    let localMain: import("node:fs").Stats | undefined;
    try {
      localMain = await lstat(join(dir, branch));
    } catch (e) {
      if (code(e) !== "ENOENT") throw e;
    }
    if (
      localMain &&
      (!localMain.isFile() || localMain.size > 64 || !oid.test((await readFile(join(dir, branch), "utf8")).trim()))
    )
      throw new PublicationError("read main", "diverged", "expected a direct reference");
    let tip = await run(dir, "read tip", ["rev-parse", "--verify", "--quiet", branch]);
    let position = tip === "" ? 0 : oid.test(tip) ? this.history.cursor(id, first.generation, tip) : undefined;
    if (position === undefined) throw new PublicationError("match tip", "diverged", "main is not an OMFP revision");
    for (let group = 0; group <= 4; group++) {
      const target = this.#active.get(path)?.target ?? first;
      if (position >= target.ordinal && tip) return OverlayRepository({ kind: "synced", path, commit: tip });
      if (group === 4 || this.#stopped) break;
      const rows = this.history.page(id, first.generation, position, target.ordinal);
      const last = rows.at(-1);
      if (!last || last.ordinal !== position + rows.length)
        throw new PublicationError("read journal", "unavailable", "incomplete revision range");
      const imported = await run(dir, "write objects", ["fast-import", "--quiet", "--done"], batch(rows, tip));
      const hashes = imported.split("\n");
      const next = hashes.at(-1);
      if (!next || hashes.length !== rows.length || hashes.some((h) => !oid.test(h)))
        throw new PublicationError("write objects", "unavailable", "missing commit identifiers");
      this.history.remember(id, first.generation, rows, hashes);
      await run(dir, "advance main", ["update-ref", "--no-deref", branch, next, tip || "0".repeat(40)]);
      position = last.ordinal;
      tip = next;
    }
    return OverlayRepository({ kind: "pending", path, reason: "busy" });
  }
}
