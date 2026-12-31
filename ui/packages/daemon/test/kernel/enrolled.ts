/** The two ends use separate homes, login proofs and repositories (DMN-1754). */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Send } from "../../src/peer/enrollment.ts";
import type { TestDaemon } from "./support.ts";

export function enroll(t: Pick<TestDaemon, "dir">, imports: readonly Send[], exports: readonly unknown[]) {
  writeFileSync(join(t.dir, "peers.json"), JSON.stringify({ version: 1, imports, exports }), { mode: 0o600 });
}
export function permitWorker(
  worker: TestDaemon,
  source = "work",
  node = "local",
  profile = "Work",
  account = "business",
) {
  const grant = {
    project: "editor",
    profile,
    kind: "claude",
    account,
    token: randomBytes(32).toString("hex"),
  } as const;
  const incoming = { ...grant, workspace: worker.workspaces[0], source };
  enroll(worker, [], [incoming]);
  return {
    outgoing(t: TestDaemon, workspace = worker.dir): Send {
      return { ...grant, workspace, node, origin: `http://127.0.0.1:${t.daemon.port}` };
    },
    incoming,
  };
}
