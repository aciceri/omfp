/** The flavor's `pr://` and `issue://` reads (`github.ts`) through a fake `gh` and real git remotes. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "../../../daemon/src/workspace/api.ts";
import {
  GithubReader,
  github,
  ISSUE_DESCRIPTION,
  PR_DESCRIPTION,
  parseTarget,
  repoOfRemote,
} from "../../src/github.ts";

const PR = {
  number: 12,
  title: "Faster parser",
  state: "OPEN",
  isDraft: true,
  author: { login: "ada" },
  url: "https://github.com/acme/app/pull/12",
  createdAt: "2026-11-01T10:00:00Z",
  headRefName: "fast",
  baseRefName: "main",
  labels: [{ name: "perf" }],
  body: "Makes it fast.",
  statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }],
  reviews: [{ author: { login: "bob" }, state: "APPROVED", body: "Nice.", submittedAt: "2026-11-02T08:00:00Z" }],
  comments: [{ author: { login: "cy" }, body: "Ship it", createdAt: "2026-11-03T09:00:00Z" }],
};

let root: string;
/** The fake `gh`: logs its arguments, one call a line, and answers by its first two. */
let gh: string;
let log: string;
const signal = new AbortController().signal;

/** A git repository folder under `root` with `remotes`. */
function repo(name: string, remotes: Record<string, string>): string {
  const folder = join(root, name);
  mkdirSync(folder, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", folder]);
  for (const [remote, url] of Object.entries(remotes))
    Bun.spawnSync(["git", "-C", folder, "remote", "add", remote, url]);
  return folder;
}

/** The fake `gh`'s calls since the last. */
function calls(): string[][] {
  const lines = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "");
  writeFileSync(log, "");
  return lines.map((line) => JSON.parse(line) as string[]);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "omfp-flavor-github-"));
  log = join(root, "gh.log");
  writeFileSync(log, "");
  writeFileSync(join(root, "pr.json"), JSON.stringify(PR));
  writeFileSync(
    join(root, "list.json"),
    JSON.stringify([{ number: 4, title: "Crash", author: { login: "ada" }, updatedAt: "2026-11-05T00:00:00Z" }]),
  );
  gh = join(root, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
printf '[' >> ${log}
first=1
for arg in "$@"; do
  if [ $first = 1 ]; then first=0; else printf ',' >> ${log}; fi
  printf '"%s"' "$arg" >> ${log}
done
printf ']\\n' >> ${log}
case "$1 $2" in
  "pr view") cat ${join(root, "pr.json")} ;;
  "pr diff") printf 'diff --git a/x b/x\\n' ;;
  "pr list"|"issue list") cat ${join(root, "list.json")} ;;
  "issue view") echo 'could not resolve to an issue' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(gh, 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("github reads", () => {
  // spec: DMN-1222
  test("pr://<n> is the pull request of the repository the folders' remote names, as Markdown", async () => {
    const app = repo("app", { origin: "git@github.com:acme/app.git" });
    const text = await new GithubReader({ gh }).read("pr://12", { folders: [app], signal });
    expect(calls()).toEqual([["pr", "view", "12", "--repo", "acme/app", "--json", expect.any(String)]]);
    expect(text.contentType).toBe("text/markdown");
    expect(text.text).toBe(
      [
        "# PR acme/app#12: Faster parser",
        "",
        "https://github.com/acme/app/pull/12",
        "draft open · by @ada · fast → main · opened 2026-11-01 · labels: perf",
        "",
        "Makes it fast.",
        "",
        "## Checks",
        "",
        "- ci: success",
        "",
        "## Reviews",
        "",
        "### @bob approved, 2026-11-02",
        "",
        "Nice.",
        "",
        "## Comments",
        "",
        "### @cy, 2026-11-03",
        "",
        "Ship it",
        "",
      ].join("\n"),
    );
  });

  // spec: DMN-1222
  test("upstream wins over origin; the remotes and hosts tried are options", async () => {
    const fork = repo("fork", { origin: "https://github.com/me/app", upstream: "https://github.com/acme/app.git" });
    await new GithubReader({ gh }).read("pr://12", { folders: [fork], signal });
    expect(calls()[0]?.[4]).toBe("acme/app");
    await new GithubReader({ gh, remotes: ["origin"] }).read("pr://12", { folders: [fork], signal });
    expect(calls()[0]?.[4]).toBe("me/app");
    const enterprise = repo("enterprise", { origin: "git@ghe.example.com:corp/tool.git" });
    await expect(new GithubReader({ gh }).read("pr://1", { folders: [enterprise], signal })).rejects.toThrow(
      "pr://1: no folder of this workspace has a GitHub remote (upstream, origin); name the repository: <owner>/<repo>/<n>",
    );
    await new GithubReader({ gh, hosts: ["ghe.example.com"] }).read("pr://12", { folders: [enterprise], signal });
    expect(calls()[0]?.[4]).toBe("ghe.example.com/corp/tool");
  });

  // spec: DMN-1222
  test("several repositories ask for the long form; without folders the workspace's own remote counts", async () => {
    const one = repo("one", { origin: "git@github.com:acme/one.git" });
    const two = repo("two", { origin: "git@github.com:acme/two.git" });
    await expect(new GithubReader({ gh }).read("issue://3", { folders: [one, two], signal })).rejects.toThrow(
      "issue://3: this workspace has several GitHub repositories; name one: issue://acme/one/…, issue://acme/two/…",
    );
    await new GithubReader({ gh }, one).read("pr://12", { folders: [], signal });
    expect(calls()[0]?.[4]).toBe("acme/one");
  });

  // spec: DMN-1222
  test("<owner>/<repo>/<n> reads any repository; /diff is the diff; the bare scheme lists listLimit open ones", async () => {
    const reader = new GithubReader({ gh, listLimit: 5 });
    expect(await reader.read("pr://acme/lib/3/diff", { folders: [], signal })).toEqual({
      text: "diff --git a/x b/x\n",
      contentType: "text/plain",
    });
    expect(calls()).toEqual([["pr", "diff", "3", "--repo", "acme/lib"]]);
    expect((await reader.read("issue://acme/lib", { folders: [], signal })).text).toBe(
      "# Open issues of acme/lib\n\n- issue://acme/lib/4: Crash (@ada, 2026-11-05)\n",
    );
    expect(calls()).toEqual([
      ["issue", "list", "--repo", "acme/lib", "--limit", "5", "--json", "number,title,author,updatedAt"],
    ]);
  });

  // spec: DMN-1222
  test("a failing gh fails the read with its error output; malformed URIs name the forms", async () => {
    await expect(new GithubReader({ gh }).read("issue://acme/lib/9", { folders: [], signal })).rejects.toThrow(
      `${gh} issue view failed: could not resolve to an issue`,
    );
    expect(() => parseTarget("acme/9", true)).toThrow(
      "expected <n>, <owner>/<repo>/<n> (then /diff for the diff) or <owner>/<repo>: acme/9",
    );
    expect(() => parseTarget("a/b/c/d", false)).toThrow("expected <n>, <owner>/<repo>/<n> or <owner>/<repo>: a/b/c/d");
    expect(repoOfRemote("ssh://git@github.com:22/acme/app.git", ["github.com"])).toBe("acme/app");
    expect(repoOfRemote("https://gitlab.com/acme/app", ["github.com"])).toBeUndefined();
  });

  // spec: DMN-1219
  test("the plugin declares pr:// and issue:// in a workspace host", () => {
    const declared = new Map<string, { description: string }>();
    const ctx = {
      omfp: { path: root },
      agents: { uri: (scheme: string, definition: { description: string }) => declared.set(scheme, definition) },
    };
    github(ctx as unknown as Context, { gh });
    expect([...declared].map(([scheme, { description }]) => [scheme, description])).toEqual([
      ["pr", PR_DESCRIPTION],
      ["issue", ISSUE_DESCRIPTION],
    ]);
  });
});
