/** A host for the supervisor tests whose module keeps working at its top level after it started listening. */

import { serveHost } from "../../src/supervisor.ts";

const endpoint = serveHost<{ tag: string }>((_endpoint, init) => ({ tag: init.tag, started: 1 }));
endpoint.handle("echo", (params) => params);

// A top-level await after `serveHost`: the kernel must not lose its `init` meanwhile.
await Bun.sleep(300);
