/** Two administrative accounts enroll the same project in one direction (DMN-1751). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const token = "a".repeat(64);
export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-peers-")));
  const project = join(root, "project");
  const home = join(root, "home");
  const file = join(root, "peers.json");
  for (const dir of [project, home]) mkdirSync(dir);
  const common = { project: "tools", profile: "Home", workspace: project, kind: "claude", account: "personal", token };
  const incoming = { ...common, source: "work" };
  const outgoing = { ...common, node: "home", origin: "http://127.0.0.1:8080" };
  const profile = (extra: object = {}) =>
    writeFileSync(
      join(root, "harnesses.json"),
      JSON.stringify({
        version: 1,
        node: "home",
        profiles: [
          {
            id: "Home",
            kind: "claude",
            account: "personal",
            tools: "native",
            login: "person@example.invalid",
            home,
            access: "full",
            command: ["/local/claude"],
            sdk: "/local/sdk.mjs",
            slots: 1,
            workspaces: [project],
            ...extra,
          },
        ],
      }),
    );
  const write = (imports: unknown[], exports: unknown[]) =>
    writeFileSync(file, JSON.stringify({ version: 1, imports, exports }), { mode: 0o600 });
  profile();
  return {
    root,
    project,
    home,
    incoming,
    outgoing,
    profile,
    file,
    write,
    [Symbol.dispose]() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
