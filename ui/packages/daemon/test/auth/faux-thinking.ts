/** A scripted reasoning model for the thread model tests: it answers nothing, its thinking levels are pi's. */

import type { FauxScript } from "../../src/pi/faux.ts";

export default { responses: [], model: { id: "faux-1", name: "Faux 1", reasoning: true } } satisfies FauxScript;
