/** A test loopback link can hold a result in flight while both daemons restart (DMN-1758). */
import { route } from "../../src/peer/channel.ts";
import { RequestBody, ResponseBody } from "../../src/peer/protocol.ts";
import { within } from "./support.ts";

export function wire(port: () => number) {
  const actions: string[] = [];
  let offline = false,
    hold = false;
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<void>();
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.text();
      const { command } = RequestBody(JSON.parse(body));
      actions.push(command.action);
      if (offline) {
        if (command.action === "stop") rejected.resolve();
        return new Response(null, { status: 503 });
      }
      const response = await fetch(`http://127.0.0.1:${port()}${route}`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
      });
      if (!response.ok) return new Response(null, { status: response.status });
      const frame = ResponseBody(await response.json());
      if (hold && frame.reply.kind === "done") {
        arrived.resolve();
        await resume.promise;
      }
      return Response.json(frame);
    },
  });
  return {
    origin: proxy.url.origin,
    hold() {
      hold = true;
    },
    delivered: () =>
      within("a real worker result at the disconnected link", arrived.promise, () => actions.join(","), 12000),
    refused: () => within("an unconfirmed stop", rejected.promise, () => actions.join(","), 12000),
    actions: () => actions.slice(),
    disconnect() {
      offline = true;
    },
    release() {
      hold = false;
      resume.resolve();
    },
    reconnect() {
      offline = false;
    },
    async close() {
      resume.resolve();
      await proxy.stop(true);
    },
  };
}
