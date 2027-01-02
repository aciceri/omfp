// What the calls approvals never ask about start (DMN-953, DMN-1720): each `omfp_call` of a method that reads a thread or
// a workspace, called as an agent for another, stopped thread and for a workspace whose host is down.

import { afterEach, expect, test } from "bun:test";
import {
  READS_OWN_THREAD,
  READS_OWN_WORKSPACE,
  STARTS_READ_THREAD,
  UNASKED_METHODS,
} from "../../src/features/agents/catalog.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { removeDir, type TestDaemon, testDaemon } from "../kernel/support.ts";

const daemons: TestDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
});

// spec: DMN-953, DMN-1720
test("the reads that run unasked start no host; the thread reads that start one are the ones asked about", async () => {
  let k: KernelContext | undefined;
  const daemon = await testDaemon({
    features: [
      {
        install(kernel) {
          k = kernel;
        },
      },
    ],
  });
  daemons.push(daemon);
  const [own, other] = k?.workspaces.list() ?? [];
  if (k === undefined || own === undefined || other === undefined) throw new Error("the daemon has two workspaces");
  const caller = k.threads.create({ workspaceId: own.id, client: "test" });
  const call = (method: string, params: unknown) =>
    k?.methods
      .call(
        method,
        params,
        // A call may fail (it has no window, no such file): what it started is what counts.
        { client: "test", connection: null, principal: { kind: "agent", threadId: caller.id } },
      )
      .catch(() => undefined);
  const started: string[] = [];
  for (const method of READS_OWN_THREAD) {
    const thread = k.threads.create({ workspaceId: other.id, client: "test" });
    await call(method, { threadId: thread.id });
    if (thread.hostState !== "stopped") started.push(method);
  }
  expect(started.sort()).toEqual([...STARTS_READ_THREAD].sort());
  await other.host.stop();
  const params = { workspaceId: other.id, path: "src", query: "src", name: "job", widget: "clock", jobId: "none" };
  for (const method of [...READS_OWN_WORKSPACE, ...UNASKED_METHODS]) {
    await call(method, params);
    expect([method, other.host.state]).toEqual([method, "stopped"]);
  }
});
