// A daemon killed mid-turn (SIGKILL: no stop path runs) leaves the turns under way marked interrupted at the next
// start, and only those: a settled turn and a thread stopped on purpose stay unmarked. Runs `main.ts` on the fake hosts
// three times on the same data directory.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { PROTOCOL_VERSION, type ServerFrame } from "@omfp/protocol";
import { RawSocket, resultOf, WAIT_MS, within } from "../kernel/support.ts";

const id = decode.where(decode.str, (value) => value.length > 0);
const Thread = decode.struct({ id, interruptedAt: decode.optional(decode.int) });
const Workspaces = decode.struct({ workspaces: decode.bounded(decode.struct({ id }), 1) });
const Index = decode.struct({ threads: decode.bounded(Thread, 3) });

const folders: string[] = [];
const daemons: Bun.Subprocess[] = [];
afterEach(() => {
  for (const daemon of daemons.splice(0)) daemon.kill("SIGKILL");
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Starts `main.ts` with the fake hosts on `dir`'s data and workspace; answers it and a socket that said hello. */
async function main(dir: string): Promise<{ daemon: Bun.Subprocess<"ignore", "pipe", "ignore">; raw: RawSocket }> {
  const fixture = (name: string) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
  const daemon = Bun.spawn(
    [
      process.execPath,
      new URL("../../src/main.ts", import.meta.url).pathname,
      ...["--data", join(dir, "data"), "--home", join(dir, "home"), "--config", join(dir, "config")],
      ...["--workspace", join(dir, "workspace"), "--listen", "127.0.0.1:0", "--token", "crash-token"],
      ...["--thread-host", fixture("fake-thread-host.ts"), "--workspace-host", fixture("fake-workspace-host.ts")],
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  daemons.push(daemon);
  const first = await within("the daemon's address", daemon.stdout.getReader().read());
  const [url] = new TextDecoder().decode(first.value).trim().split(" ");
  const raw = await RawSocket.open(url ?? "");
  resultOf(await raw.request("system.hello", { token: "crash-token", protocol: PROTOCOL_VERSION, client: "raw" }));
  return { daemon, raw };
}

/** Creates a thread, subscribes to it, prompts it `text` and waits until its host reported the user's message. */
async function prompted(raw: RawSocket, workspaceId: string, text: string): Promise<string> {
  const { id } = Thread(resultOf(await raw.request("threads.create", { workspace: { id: workspaceId } })));
  const topic = `thread/${id}`;
  resultOf(await raw.request("subscribe", { topic }));
  resultOf(await raw.request("thread.prompt", { threadId: id, text }));
  const userMessage = (frame: ServerFrame) =>
    frame.type === "event" &&
    frame.topic === topic &&
    JSON.stringify(frame.event).includes('"type":"message_end"') &&
    JSON.stringify(frame.event).includes('"role":"user"');
  await raw.next(`${topic}'s user message`, userMessage);
  return id;
}

/** Keep every ID. A missing thread must not count as one with no interruption. */
async function marks(raw: RawSocket) {
  const { threads } = Index(resultOf(await raw.request("threads.list", {})));
  return Object.freeze(Object.fromEntries(threads.map((t) => [t.id, t.interruptedAt ?? null])));
}

// spec: DMN-1370
test(
  "only interrupted turns stay marked across two daemon crashes",
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-crash-")));
    folders.push(dir);
    mkdirSync(join(dir, "workspace"));
    const first = await main(dir);
    const { workspaces } = Workspaces(resultOf(await first.raw.request("workspaces.list", {})));
    const workspaceId = workspaces[0]?.id;
    if (!workspaceId) throw new Error("The new daemon listed no workspace for the crash test. No turn started.");
    const busy = await prompted(first.raw, workspaceId, "hang");
    const done = await prompted(first.raw, workspaceId, "hello");
    const stopped = await prompted(first.raw, workspaceId, "hang");
    resultOf(await first.raw.request("thread.stop", { threadId: stopped }));
    await first.raw.next(
      `${done}'s settled run`,
      (frame) =>
        frame.type === "event" &&
        frame.topic === `thread/${done}` &&
        JSON.stringify(frame.event).includes("agent_settled"),
    );
    // One more round trip: the daemon handled every event above before it answers.
    resultOf(await first.raw.request("threads.list", {}));

    first.daemon.kill("SIGKILL");
    await within("the daemon to die", first.daemon.exited);

    const second = await main(dir);
    const clear = Object.freeze({ [busy]: null, [done]: null, [stopped]: null });
    expect(Object.keys(clear)).toHaveLength(3);
    const saved = await marks(second.raw);
    expect(saved).toEqual({ ...clear, [busy]: expect.any(Number) });

    // The mark outlives another crash (DMN-371) and a message continues the turn (DMN-373).
    second.daemon.kill("SIGKILL");
    await within("the daemon to die", second.daemon.exited);
    const third = await main(dir);
    expect(await marks(third.raw)).toEqual(saved);
    resultOf(await third.raw.request("thread.prompt", { threadId: busy, text: "hello" }));
    expect(await marks(third.raw)).toEqual(clear);
  },
  // Three daemon starts share this deadline. Each protocol wait retains its own five-second guard.
  3 * WAIT_MS,
);
