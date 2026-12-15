/** Real thread worker with a retired-model credential lookup that never settles (DMN-1709). */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import "../../src/hosts/thread.ts";

const getAvailable = ModelRuntime.prototype.getAvailable;
ModelRuntime.prototype.getAvailable = async function (provider, options) {
  if (provider !== "openai") return getAvailable.call(this, provider, options);
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir === undefined) throw new Error("missing test host agentDir");
  options?.signal?.addEventListener("abort", () => writeFileSync(join(agentDir, "availability-aborted"), ""), {
    once: true,
  });
  // Record cancellation without cooperating with it: the host must stop awaiting us.
  return new Promise(() => {});
};
