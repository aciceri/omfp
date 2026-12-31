/** The window harness must finish outstanding calls when a target vanishes (TST-033). */
import { expect, test } from "bun:test";
import { CdpClosed, cdp } from "./harness.ts";

// spec: TST-033
test.each([1000, 1006])(
  "closing a target with code %i settles only the outstanding command and event",
  async (code) => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        message(socket, text) {
          const frame: unknown = JSON.parse(String(text));
          if (
            typeof frame !== "object" ||
            frame === null ||
            !("method" in frame) ||
            !("id" in frame) ||
            typeof frame.id !== "number"
          ) {
            socket.close(1002);
            return;
          }
          if (frame.method === "Runtime.evaluate") {
            if (code === 1006) socket.terminate();
            else socket.close(1000);
          } else if (frame.method === "Page.enable") socket.send(JSON.stringify({ id: frame.id, result: {} }));
          else socket.send(JSON.stringify({ id: frame.id, error: { message: "unknown method" } }));
        },
      },
    });
    try {
      const target = await cdp(`ws://127.0.0.1:${server.port}/`);
      try {
        await expect(target.send("Bad.method")).rejects.toThrow("Bad.method: unknown method");
        expect(await target.send("Page.enable")).toEqual({});
        const [event, command] = await Promise.allSettled([
          target.next("Page.frameStoppedLoading"),
          target.evaluate("window.close()"),
        ]);
        for (const [result, operation] of [
          [event, "Page.frameStoppedLoading"],
          [command, "Runtime.evaluate"],
        ] as const) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected") {
            expect(result.reason).toBeInstanceOf(CdpClosed);
            expect(result.reason).toMatchObject({ operation, code });
          }
        }
        await expect(target.send("Page.enable")).rejects.toThrow("closed");
      } finally {
        target.close();
      }
    } finally {
      server.stop(true);
    }
  },
  5_000,
);
