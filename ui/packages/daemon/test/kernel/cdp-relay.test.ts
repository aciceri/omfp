// The desktop's DevTools relay (`kernel/cdp-relay.ts`) with stand-in sockets: who serves the agents' clients, what
// happens to them when the serving desktop changes, and the permits of shells that have not said their token yet.
import { expect, test } from "bun:test";
import { CdpRelay, type CdpRelayOptions, type CdpSocketData } from "../../src/kernel/cdp-relay.ts";

/** A stand-in for Bun's socket: what was sent to it, and how it was closed (`gone` once it was). */
function socket(cdp: CdpSocketData | undefined) {
  const sent: string[] = [];
  const closed: { code: number | undefined; reason: string | undefined }[] = [];
  const gone = Promise.withResolvers<void>();
  const fake = {
    data: { cdp },
    sent,
    closed,
    gone: gone.promise,
    buffered: 0,
    getBufferedAmount: () => fake.buffered,
    send: (text: string) => sent.push(text),
    close: (code?: number, reason?: string) => {
      closed.push({ code, reason });
      gone.resolve();
    },
  };
  return fake;
}

const TOKEN = "owner";

function relay(options: CdpRelayOptions = {}) {
  const cdp = new CdpRelay((candidate) => candidate === TOKEN, options);
  // The relay takes Bun's sockets; the stand-ins have what it uses of them.
  type Socket = Parameters<CdpRelay["open"]>[0];
  const shell = (token: string | null = TOKEN) => {
    const shell = socket(cdp.accept(new URL("http://d/api/cdp?role=shell"), null));
    cdp.open(shell as unknown as Socket);
    if (token !== null) cdp.message(shell as unknown as Socket, JSON.stringify({ token }));
    return shell;
  };
  const client = () => {
    const client = socket(cdp.accept(new URL(`http://d/api/cdp?key=${cdp.key}`), null));
    cdp.open(client as unknown as Socket);
    return client;
  };
  const send = (from: ReturnType<typeof socket>, frame: unknown) =>
    cdp.message(from as unknown as Socket, JSON.stringify(frame));
  const close = (which: ReturnType<typeof socket>) => cdp.close(which as unknown as Socket);
  return { cdp, shell, client, send, close };
}

// spec: DMN-1236
test("an agent's client goes to the latest desktop; another one taking over closes it, and tells the former one", () => {
  const { shell, client, send } = relay();
  const first = shell();
  const agent = client();
  expect(first.sent.map((text) => JSON.parse(text))).toEqual([{ client: 1, open: true }]);
  send(agent, { id: 1, method: "Target.getTargets" });
  expect(JSON.parse(first.sent.at(-1) ?? "")).toMatchObject({ client: 1 });

  // A second desktop on the same daemon: the agent's sessions live in the first one, so it must connect again.
  const second = shell();
  expect(agent.closed).toEqual([{ code: 1013, reason: "another desktop window took over" }]);
  expect(JSON.parse(first.sent.at(-1) ?? "")).toEqual({ client: 1, closed: true });
  const again = client();
  expect(second.sent.map((text) => JSON.parse(text))).toEqual([{ client: 2, open: true }]);
  send(again, { id: 1, method: "Target.getTargets" });
  expect(second.sent).toHaveLength(2);
  expect(first.sent).toHaveLength(3);
});

// spec: DMN-1236
test("agents are refused while no desktop serves, and clients go when the serving one leaves", () => {
  const { shell, client, close } = relay();
  expect(client().closed[0]?.code).toBe(1013);
  const desktop = shell();
  const agent = client();
  close(desktop);
  expect(agent.closed).toEqual([{ code: 1013, reason: "the desktop window left" }]);
});

// spec: DMN-1236
test("a shell gives back its permit once its token checked out or it went, and is closed without one in time", async () => {
  let released = 0;
  const { shell, send, close } = relay({ releasePermit: () => released++, tokenTimeoutMs: 0 });
  const good = shell();
  expect(released).toBe(1);
  close(good);
  expect(released).toBe(1);
  const wrong = shell("guess");
  expect(wrong.closed).toEqual([{ code: 4401, reason: "invalid token" }]);
  close(wrong);
  expect(released).toBe(2);
  // A first frame that is no object is no token either.
  const nothing = shell(null);
  send(nothing, null);
  expect(nothing.closed).toEqual([{ code: 4401, reason: "invalid token" }]);
  close(nothing);
  expect(released).toBe(3);
  const silent = shell(null);
  await silent.gone;
  expect(silent.closed).toEqual([{ code: 4401, reason: "no token in time" }]);
  expect(released).toBe(3);
  close(silent);
  expect(released).toBe(4);
});

// spec: DMN-1236
test("a backed-up relay peer is closed in either direction instead of buffering more", () => {
  const { shell, client, send } = relay({ bufferLimitBytes: 16 });
  const desktop = shell();
  const agent = client();
  agent.buffered = 17;
  send(desktop, { client: 1, message: "result" });
  expect(agent.closed[0]?.code).toBe(1013);
  expect(agent.sent).toEqual([]);
  desktop.buffered = 17;
  send(agent, { id: 1 });
  expect(desktop.closed[0]?.code).toBe(1013);
  expect(desktop.sent).toHaveLength(1);
});
