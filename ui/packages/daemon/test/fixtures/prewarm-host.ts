/** Records module loads and thread bindings separately, for the thread worker standby tests. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveHost } from "../../src/supervisor.ts";

const directory = process.env.OMFP_TEST_PREWARM_DIR;
if (directory === undefined) throw new Error("missing prewarm test directory");
const id = crypto.randomUUID();
const launchEnv = process.env.OMFP_TEST_PREWARM_ENV ?? null;
writeFileSync(join(directory, `loaded-${id}`), "");

serveHost<{ agentDir: string }>((endpoint, { agentDir }) => {
  writeFileSync(join(directory, `bound-${id}`), agentDir);
  endpoint.handle("identity", () => ({ id, agentDir, launchEnv }));
  endpoint.handle("crash", () => {
    queueMicrotask(() => {
      throw new Error("a bound worker crashed");
    });
  });
});
