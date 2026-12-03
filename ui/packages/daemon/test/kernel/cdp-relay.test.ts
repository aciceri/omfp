// The desktop's DevTools relay (`kernel/cdp-relay.ts`) with stand-in sockets: who serves the agents' clients, and what
// happens to them when the serving desktop changes.
import { expect, test } from "bun:test";
import { CdpRelay, type CdpSocketData } from "../../src/kernel/cdp-relay.ts";

/** A stand-in for Bun's socket: what was sent to it, and how it was closed. */
function socket(cdp: CdpSocketData | undefined) {
  const sent: string[] = [];
  const closed: { code: number | undefined; reason: string | undefined }[] = [];
  const fake = {
    data: { cdp },
    sent,
    closed,
    send: (text: string) => sent.push(text),
    close: (code?: number, reason?: string) => closed.push({ code, reason }),
  };
  return fake;
}

const TOKEN = "owner";

function relay() {
  const cdp = new CdpRelay((candidate) => candidate === TOKEN);
  // The relay takes Bun's sockets; the stand-ins have what it uses of them.
  type Socket = Parameters<CdpRelay["open"]>[0];
  const shell = () => {
    const shell = socket(cdp.accept(new URL("http://d/api/cdp?role=shell"), null));
    cdp.open(shell as unknown as Socket);
    cdp.message(shell as unknown as Socket, JSON.stringify({ token: TOKEN }));
    return shell;
  };
  const client = () => {
    const client = socket(cdp.accept(new URL(`http://d/api/cdp?key=${cdp.key}`), null));
    cdp.open(client as unknown as Socket);
    return client;
  };
  const send = (from: ReturnType<typeof socket>, frame: unknown) =>
    cdp.message(from as unknown as Socket, JSON.stringify(frame));
  return { cdp, shell, client, send };
}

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

test("agents are refused while no desktop serves, and clients go when the serving one leaves", () => {
  const { cdp, shell, client } = relay();
  expect(client().closed[0]?.code).toBe(1013);
  const desktop = shell();
  const agent = client();
  cdp.close(desktop as unknown as Parameters<CdpRelay["close"]>[0]);
  expect(agent.closed).toEqual([{ code: 1013, reason: "the desktop window left" }]);
});
