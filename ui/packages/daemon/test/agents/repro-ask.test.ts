import { afterEach, expect, test } from "bun:test";
import { INDEX_TOPIC } from "@omfp/protocol";
import { connect } from "../../../client/src/index.ts";
import { webSocketConnector } from "../../../client/src/websocket.ts";
import { until } from "../kernel/support.ts";
import { type Agents, agents, answer, callTool, newThread, prompt, stateOf } from "./support.ts";

const running: Agents[] = [];
afterEach(async () => {
  for (const a of running.splice(0)) await a.cleanup();
});

const chunks: Buffer[] = [];
function parse(): void {
  const all = Buffer.concat(chunks);
  // skip HTTP response headers
  let at = all.indexOf("\r\n\r\n") + 4;
  let n = 0;
  while (at < all.length) {
    const b0 = all[at] ?? 0;
    const b1 = all[at + 1] ?? 0;
    const fin = b0 >> 7;
    const rsv = (b0 >> 4) & 7;
    const op = b0 & 15;
    let len = b1 & 127;
    let hdr = 2;
    if (len === 126) {
      len = all.readUInt16BE(at + 2);
      hdr = 4;
    } else if (len === 127) {
      len = Number(all.readBigUInt64BE(at + 2));
      hdr = 10;
    }
    const payload = all.subarray(at + hdr, at + hdr + len);
    const text = payload.toString("utf8");
    if (op !== 1 || rsv !== 0 || fin !== 1) {
      console.log("BAD frame", n, { at, fin, rsv, op, len, hdr, head: all.subarray(at, at + 40).toString("hex") });
      console.log("PREV region", all.subarray(at - 200, at + 200).toString("utf8"));
      return;
    }
    // check utf8 roundtrip length
    if (Buffer.byteLength(text) !== len) console.log("NON-UTF8 payload frame", n, len, Buffer.byteLength(text));
    const bounds: number[] = [];
    let off = 0;
    for (const c of chunks) {
      off += c.length;
      if (off > at && off <= at + hdr + len) bounds.push(off - at);
    }
    console.log(`frame ${n} ${JSON.stringify({ at, len, hdr, bounds, text: text.slice(0, 200) })}`);
    n++;
    at += hdr + len;
  }
  console.log("all frames ok", n);
}

test("repro", async () => {
  const a = await agents();
  running.push(a);
  const port = a.test.daemon.port;
  const proxy = Bun.listen<{ up?: Bun.Socket<unknown>; pending: Buffer[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(down) {
        down.data = { pending: [] };
        void Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            data(_up, bytes) {
              chunks.push(Buffer.from(bytes));
              console.error(`CHUNK ${chunks.length - 1} ${bytes.length}`);
              down.write(bytes);
            },
            close() {
              down.end();
            },
          },
        }).then((up) => {
          down.data.up = up;
          for (const p of down.data.pending) up.write(p);
        });
      },
      data(down, bytes) {
        console.error(`CLIENT-SENT ${bytes.length} ${Buffer.from(bytes).subarray(0, 2).toString("hex")}`);
        if (down.data.up) down.data.up.write(bytes);
        else down.data.pending.push(Buffer.from(bytes));
      },
    },
  });
  a.client.close();
  a.client = connect({
    connector: webSocketConnector(`ws://127.0.0.1:${proxy.port}/api/ws`),
    token: a.test.daemon.token,
    client: "proxied",
    backoff: { initialMs: 20, maxMs: 200 },
  });
  a.client.subscribe(INDEX_TOPIC);
  await a.client.call("workspaces.list", {});
  try {
    const thread = await newThread(a);
    const html = '<form><label><input type="radio" name="store" value="sqlite" checked> SQLite</label></form>';
    const before = await prompt(a, thread, JSON.stringify({ calls: [{ name: "ask", args: { html } }] }));
    await until(a.client, "the ask form", (model) => (model.thread(thread)?.state.interactions.length ?? 0) > 0);
    const [request] = stateOf(a, thread).interactions;
    const interactionId = request?.id ?? "";
    await a.client.call("interaction.respond", {
      threadId: thread,
      interactionId,
      response: { data: { store: "redis" } },
    });
    const text = await answer(a, thread, "results: ", before);
    expect(text).toContain("User answers:");
    const exp = process.env.EXP ?? "";
    if (exp === "B") {
      await expect(a.client.call("thread.prompt", { threadId: "nope", text: "x" })).rejects.toThrow();
    } else if (exp === "C") {
      // nothing
    } else if (exp === "D") {
      await a.client.call("workspaces.list", {});
    } else if (exp.startsWith("L")) {
      const id = "q".repeat(Number(exp.slice(1)));
      await expect(
        a.client.call("interaction.respond", { threadId: thread, interactionId: id, response: { data: {} } }),
      ).rejects.toThrow(/already_resolved|not pending/);
    } else if (exp.startsWith("P")) {
      const id = "q".repeat(Number(exp.slice(1)));
      await expect(a.client.call("thread.prompt", { threadId: id, text: "x" })).rejects.toThrow();
    } else {
      await expect(
        a.client.call("interaction.respond", { threadId: thread, interactionId, response: { data: {} } }),
      ).rejects.toThrow(/already_resolved|not pending/);
    }
    console.error("SLEEPING");
    await new Promise((r) => setTimeout(r, 100));
    console.error("SLEPT");
    const unnamed = await callTool(a, thread, "ask", { html: "<form><p>hi</p></form>" });
    expect(unnamed.isError).toBe(true);
  } finally {
    await Bun.sleep(500);
    parse();
    proxy.stop(true);
  }
});
