/** A host for the supervisor tests: echoes, counts its starts, and can hang its own event loop on request. */

import { onDrain, serveHost } from "../../src/supervisor.ts";

let started = 0;

const endpoint = serveHost<{ tag: string }>((_endpoint, init) => {
  started++;
  return { tag: init.tag, started };
});

endpoint.handle("echo", (params) => params);

endpoint.handle("spin", () => {
  for (;;) {
    // a synchronous loop that never yields
  }
});

endpoint.handle("sleep", async (params) => {
  await Bun.sleep(Number(params));
  return "slept";
});

endpoint.handle("spinLater", async () => {
  await Promise.resolve();
  setTimeout(() => {
    for (;;) {
      // the loop starts after the call answered, so only the heartbeat sees it
    }
  }, 0);
  return "spinning soon";
});

endpoint.handle("throwTop", () => {
  setTimeout(() => {
    throw new Error("boom at the top level");
  }, 0);
  return "throwing soon";
});

endpoint.handle("drainSlowly", (params) => {
  onDrain(endpoint, async () => {
    endpoint.notify("late", "sent while draining");
    await Bun.sleep(Number(params));
  });
  return "draining slowly";
});
