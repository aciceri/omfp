// The packaged desktop shell's app (Electron's resources/app, contrib/release/lib.sh `electron_app`): it finds the
// omfp tree of its package (resources/../.. on Linux, Contents/Resources/omfp on macOS), names the `omfp` command and
// the daemon there for the shell (so an app opened from the desktop, without the `omfp` launcher, starts the bundled
// daemon), then runs the shell's main process, ui/packages/desktop/src/shell/main.ts.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const root = [join(here, "..", "omfp"), join(here, "..", "..", "..")].find((dir) =>
  existsSync(join(dir, "bin", "omfp-daemon")),
);
if (root === undefined) throw new Error(`omfp: no omfp tree next to ${here}`);
process.env.OMFP_BIN ||= join(root, "bin", "omfp");
process.env.OMFP_DAEMON_BIN ||= join(root, "bin", "omfp-daemon");
await import(pathToFileURL(join(root, "ui", "packages", "desktop", "src", "shell", "main.ts")).href);
