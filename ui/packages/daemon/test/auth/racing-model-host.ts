/** Real thread worker with a deterministic intervening saved choice during authentication (DMN-1706). */

import { Database } from "bun:sqlite";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import "../../src/hosts/thread.ts";

const getAvailable = ModelRuntime.prototype.getAvailable;
ModelRuntime.prototype.getAvailable = async function (provider, options) {
  const models = await getAvailable.call(this, provider, options);
  if (provider === "openai") {
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    if (agentDir === undefined) throw new Error("missing test host agentDir");
    using db = new Database(join(agentDir, "..", "omfp.sqlite"));
    db.query("UPDATE thread_models SET model_id = ?, thinking_level = ? WHERE provider = ? AND model_id = ?").run(
      "gpt-6.2-astra",
      "medium",
      provider,
      "gpt-6.1-astra",
    );
  }
  return models;
};
