/** The budget fixture on a model that supports `xhigh` but not `max`. */

import type { FauxScript } from "../../src/pi/faux.ts";
import script from "./faux-budget.ts";

export default {
  ...script,
  model: { ...script.model, thinkingLevelMap: { xhigh: "xhigh" } },
} satisfies FauxScript;
