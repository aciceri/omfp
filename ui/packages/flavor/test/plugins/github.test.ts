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
  // spec: DMN-1825
  test("gh gets the workspace's current environment", async () => {
    const binary = join(root, "gh-env");
    writeFileSync(binary, "#!/bin/sh\nprintf '%s\\n' \"$OMFP_TEST_GH_ENV\"\n", { mode: 0o755 });
    const previous = process.env.OMFP_TEST_GH_ENV;
    process.env.OMFP_TEST_GH_ENV = "current-value";
    try {
      const output = await new GithubReader({ gh: binary }).read("pr://acme/app/12/diff", { signal });
      expect(output.text).toBe("current-value\n");
    } finally {
      if (previous === undefined) delete process.env.OMFP_TEST_GH_ENV;
      else process.env.OMFP_TEST_GH_ENV = previous;
    }
  });

  // spec: DMN-1445
  test("pr://<n> reads the repository containing the thread's working directory, as Markdown", async () => {
    const app = repo("app", { origin: "git@github.com:acme/app.git" });
    const cwd = join(app, "docs");
    mkdirSync(cwd);
    const text = await new GithubReader({ gh }, cwd).read("pr://12", { signal });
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

  // spec: DMN-1445
  test("upstream wins over origin; the remotes and hosts tried are options", async () => {
    const fork = repo("fork", { origin: "https://github.com/me/app", upstream: "https://github.com/acme/app.git" });
    await new GithubReader({ gh }, fork).read("pr://12", { signal });
    expect(calls()[0]?.[4]).toBe("acme/app");
    await new GithubReader({ gh, remotes: ["origin"] }, fork).read("pr://12", { signal });
    expect(calls()[0]?.[4]).toBe("me/app");
    const enterprise = repo("enterprise", { origin: "git@ghe.example.com:corp/tool.git" });
    await expect(new GithubReader({ gh }, enterprise).read("pr://1", { signal })).rejects.toThrow(
      "no GitHub remote (upstream, origin)",
    );
    await new GithubReader({ gh, hosts: ["ghe.example.com"] }, enterprise).read("pr://12", { signal });
    expect(calls()[0]?.[4]).toBe("ghe.example.com/corp/tool");
  });

  // spec: DMN-1445
  test("a path hint picks the nearest tree; without one a plain workspace asks for an explicit repository", async () => {
    const outer = repo("outer", { origin: "git@github.com:acme/outer.git" });
    const inner = repo("outer/area/nested project", { origin: "git@github.com:acme/inner.git" });
    const file = join(inner, "file.txt");
    writeFileSync(file, "file\n");

    const reader = new GithubReader({ gh }, outer);
    await reader.read("pr://12/diff?path=area/nested%20project/file.txt", { signal });
    expect((await reader.read(`issue://?path=${encodeURIComponent(file)}`, { signal })).text).toContain(
      "Open issues of acme/inner",
    );
    await reader.read("pr://12", { signal });
    expect(calls().map((args) => args[args.indexOf("--repo") + 1])).toEqual(["acme/inner", "acme/inner", "acme/outer"]);
    await expect(new GithubReader({ gh }, root).read("issue://3", { signal })).rejects.toThrow("<owner>/<repo>/<n>");
    await expect(reader.read("pr://12?path=missing", { signal })).rejects.toThrow("<owner>/<repo>/<n>");
    expect(calls()).toEqual([]);
  });

  // spec: DMN-1445
  test("<owner>/<repo>/<n> reads any repository; /diff is the diff; the bare scheme lists listLimit open ones", async () => {
    const reader = new GithubReader({ gh, listLimit: 5 });
    expect(await reader.read("pr://acme/lib/3/diff?path=missing", { signal })).toEqual({
      text: "diff --git a/x b/x\n",
      contentType: "text/plain",
    });
    expect(calls()).toEqual([["pr", "diff", "3", "--repo", "acme/lib"]]);
    expect((await reader.read("issue://acme/lib", { signal })).text).toBe(
      "# Open issues of acme/lib\n\n- issue://acme/lib/4: Crash (@ada, 2026-11-05)\n",
    );
    expect(calls()).toEqual([
      ["issue", "list", "--repo", "acme/lib", "--limit", "5", "--json", "number,title,author,updatedAt"],
    ]);
  });

  // spec: DMN-1445
  test("a failing gh fails the read with its error output; malformed URIs name the forms", async () => {
    await expect(new GithubReader({ gh }).read("issue://acme/lib/9", { signal })).rejects.toThrow(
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
