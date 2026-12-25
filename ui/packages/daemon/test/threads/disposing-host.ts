/**
 * Real thread worker whose model runtime still writes a credential when it is disposed (DMN-1710).
 * Announce the pending write and wait for the test to release it before recording completion on disk.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import "../../src/hosts/thread.ts";
import { disposal } from "./disposal.ts";

const dispose = ModelRuntime.prototype.dispose;
ModelRuntime.prototype.dispose = async function () {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir === undefined) throw new Error("missing test host agentDir");
  using test = disposal(agentDir, "release");
  test.notify();
  await test.received;
  writeFileSync(join(agentDir, "disposed"), "");
  return dispose.call(this);
};
