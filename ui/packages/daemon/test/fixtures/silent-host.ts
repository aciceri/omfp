/** A host for the supervisor tests whose `init` never answers. */

import { serveHost } from "../../src/supervisor.ts";

serveHost(() => new Promise(() => {}));
