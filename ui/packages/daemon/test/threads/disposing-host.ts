/** Real thread worker whose model runtime still writes a credential when it is disposed (DMN-1710). */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import "../../src/hosts/thread.ts";

const dispose = ModelRuntime.prototype.dispose;
ModelRuntime.prototype.dispose = async function () {
  // A credential write in progress: it lands a timer later, after the drain asked for the dispose.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir === undefined) throw new Error("missing test host agentDir");
  writeFileSync(join(agentDir, "disposed"), "");
  return dispose.call(this);
};
