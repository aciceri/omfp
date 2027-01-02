/**
 * A host for the supervisor tests: echoes, counts its starts, reads and sets its environment, and can hang its own
 * event loop on request.
 */

import { onDrain, serveHost } from "../../src/supervisor.ts";

let started = 0;

const endpoint = serveHost<{ tag: string }>((_endpoint, init) => {
  started++;
  return { tag: init.tag, started };
});

endpoint.handle("echo", (params) => params);

endpoint.handle("nothing", () => {});

// Posts `params` as it is, as code running in a host can.
endpoint.handle("post", (params) => {
  postMessage(params);
  return null;
});

endpoint.handle("env", (params) => process.env[String(params)] ?? null);

endpoint.handle("setEnv", (params) => {
  const [name, value] = params as [string, string];
  process.env[name] = value;
  return null;
});

// Ends the worker at once, as a crash does.
endpoint.handle("die", () => process.exit(1));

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

endpoint.handle("drainAsksKernel", () => {
  // As a tool waiting for the kernel, then asking again once its call failed (a woken `job_wait`).
  const waiting = endpoint.call("test.never", null);
  onDrain(endpoint, async () => {
    await waiting.catch(() => endpoint.call("test.never", null)).catch(() => {});
  });
  return "asking";
});

endpoint.handle("drainSlowly", (params) => {
  onDrain(endpoint, async () => {
    endpoint.notify("late", "sent while draining");
    await Bun.sleep(Number(params));
  });
  return "draining slowly";
});
