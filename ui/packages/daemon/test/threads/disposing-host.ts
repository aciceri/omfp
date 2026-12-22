/**
 * Real thread worker whose model runtime still writes a credential when it is disposed (DMN-1710): the dispose writes
 * `disposing` in the agent folder, holds until the test writes `release` there, then writes `disposed`.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import "../../src/hosts/thread.ts";
import { appeared } from "./appeared.ts";

const dispose = ModelRuntime.prototype.dispose;
ModelRuntime.prototype.dispose = async function () {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir === undefined) throw new Error("missing test host agentDir");
  const released = appeared(agentDir, "release");
  writeFileSync(join(agentDir, "disposing"), "");
  // The credential write in progress lands only once the test releases it.
  await released;
  writeFileSync(join(agentDir, "disposed"), "");
  return dispose.call(this);
};
