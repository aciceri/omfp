/** Reconnecting subscriptions while the user host is still declaring local workspaces (DMN-1714). */

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, jobsTopic, type ThreadSummary, threadTopic, viewsTopic } from "@omfp/protocol";
import { client, RawSocket, removeDir, resultOf, testDaemon, testDaemonPaths, within } from "./support.ts";

// spec: DMN-1714
test("a reconnect can subscribe to a declared workspace and thread concurrently with the index", async () => {
  const paths = testDaemonPaths();
  const folder = join(paths.dir, "outside");
  const first = await testDaemon({ workspaces: [folder] }, paths);
  const user = client(first.daemon);
  let thread: ThreadSummary;
  try {
    const { workspaces } = await user.call("workspaces.list", {});
    thread = await user.call("threads.create", { workspace: { id: workspaces[0]?.id ?? "" } });
  } finally {
    user.close();
    await first.stop();
  }

  const userInit = join(paths.dir, "init.ts");
  writeFileSync(
    userInit,
    `export default async ctx => {
      await ctx.call("test.wait_for_reconnect", {});
      ctx.workspaces.local(${JSON.stringify(folder)});
    }`,
  );
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const again = await testDaemon(
    {
      userInit,
      workspaces: [],
      workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
      features: [
        {
          install(k) {
            k.methods.define("test.wait_for_reconnect", async () => {
              loading.resolve();
              await release.promise;
              return null;
            });
          },
        },
      ],
    },
    paths,
  );
  const socket = await RawSocket.ready(again.daemon);
  try {
    await within("the user init", loading.promise);
    const topics = [INDEX_TOPIC, threadTopic(thread.id), viewsTopic(thread.workspaceId), jobsTopic(thread.workspaceId)];
    const answers = topics.map((topic) => socket.request("subscribe", { topic }));
    // The daemon has received every subscription before the declaration is allowed to proceed.
    await socket.request("subscribe.pending", { request: "probe" });
    release.resolve();
    for (const answer of await Promise.all(answers)) expect(resultOf(answer)).toMatchObject({ mode: "snapshot" });
  } finally {
    release.resolve();
    socket.close();
    await again.stop();
    removeDir(again);
  }
});
