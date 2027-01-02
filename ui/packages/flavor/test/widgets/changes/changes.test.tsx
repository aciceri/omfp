/** L4: `omfp:changes` over a fake client whose jobs the tests finish with git output. */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FileContent, JobInfo, WorkspaceFolder } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  type OmfpHost,
  OPEN_FILES,
  SELECTED_THREAD,
  type WidgetProps,
  WidgetScope,
} from "../../../../app/src/sdk/index.ts";
import { folder, thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { renderWithHost, type TestHost, testHost } from "../../../../app/test/support/host.tsx";
import { eventsUntil, fixtureEvents, isEvent } from "../../../../app/test/widgets/chat/fixtures.ts";
import { findRule, parseCss } from "../../../../kit/test/support/css.ts";
import { DIFF_MARK, diffCommand, REPO_MARK, statusCommand, UNTRACKED_MARK } from "../../../src/widgets/changes/git.ts";
import { ChangesWidget } from "../../../src/widgets/changes/index.ts";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
});

const PATCH = `diff --git a/src/lib.rs b/src/lib.rs
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1,2 +1,2 @@
 fn one() {}
-fn two() {}
+fn two() -> u8 { 2 }
`;

/** What the status job prints for a repository on `branch`, one commit ahead, `src/lib.rs` changed. */
function changed(branch = "feat"): string[] {
  return [
    REPO_MARK,
    "# branch.oid 1111111111111111111111111111111111111111",
    `# branch.head ${branch}`,
    "# branch.upstream origin/feat",
    "# branch.ab +1 -0",
    "1 .M N... 100644 100644 100644 1111111 1111111 src/lib.rs",
    DIFF_MARK,
    "1\t1\tsrc/lib.rs",
    UNTRACKED_MARK,
  ];
}

const CHANGED = changed();

/** What the status job prints for a clean repository on `branch`. */
function clean(branch: string, ahead = 0, behind = 0): string[] {
  const counts = ahead > 0 || behind > 0 ? [`# branch.ab +${ahead} -${behind}`] : [];
  return [REPO_MARK, `# branch.head ${branch}`, ...counts, DIFF_MARK, UNTRACKED_MARK];
}

/** The widget in the slot of the view's `omfp:changes` (what `useStored` and `useJob` key their state by). */
function inScope(ui: ReactNode, workspaceId: string | undefined): ReactNode {
  return <WidgetScope value={{ instance: "omfp:changes", reference: "omfp:changes", workspaceId }}>{ui}</WidgetScope>;
}

/** What `workspaces.read_file` answers: the file now (the patch's new side). */
let current: FileContent = {
  path: "fe/src/lib.rs",
  kind: "text",
  size: 33,
  hash: "h1",
  content: "fn one() {}\nfn two() -> u8 { 2 }\n",
  root: "fe",
};

interface SetupOptions {
  readonly select?: (host: OmfpHost) => void;
  readonly props?: WidgetProps;
  /** The top-level folders of `w1` (`fe` and `be` by default). */
  readonly folders?: readonly WorkspaceFolder[];
  readonly gitRoots?: readonly string[];
  /** The workspace of the widget's slot. */
  readonly workspaceId?: string;
  /** What the instance stored before (the views state's values). */
  readonly stored?: Readonly<Record<string, unknown>>;
}

type Setup = TestHost & { readonly started: readonly JobInfo[]; readonly user: UserEvent };

/** Commits the model, lets the jobs' starts store their ids, and commits again. */
async function settle(test: TestHost): Promise<void> {
  test.flush();
  await act(async () => {});
  test.flush();
}

/**
 * The widget for the thread `t1` of `w1`. `jobs.start` answers a running job (ids `job1`, `job2`, … started at 1, 2,
 * …) and `widgets.state_set` pushes the stored value back, as the daemon does.
 */
async function setup(options: SetupOptions = {}): Promise<Setup> {
  const { select = (host) => host.window.set(SELECTED_THREAD, "t1"), props = {}, workspaceId = "w1" } = options;
  const folders = options.folders ?? [folder("w1", "fe"), folder("w1", "be")];
  const base = testHost();
  const started: JobInfo[] = [];
  base.client.answers.set("jobs.start", (params) => {
    const { workspaceId: id, command } = params as { workspaceId: string; command: string };
    const job: JobInfo = {
      id: `job${started.length + 1}`,
      workspaceId: id,
      command,
      startedAt: started.length + 1,
      status: { state: "running" },
    };
    started.push(job);
    return job;
  });
  base.client.answers.set("widgets.state_set", (params) => {
    const {
      workspaceId: id,
      instance,
      key,
      value,
    } = params as {
      workspaceId: string;
      instance: string;
      key: string;
      value: unknown;
    };
    base.client.viewsEvents(id, { kind: "widget_stored", instance, key, value });
    return {};
  });
  base.client.answers.set("workspace.call", (params) => ({
    paths:
      (params as { workspaceId: string }).workspaceId === "w1"
        ? (options.gitRoots ?? [".", ...folders.map(({ name }) => name)])
        : [],
  }));
  base.client.answers.set("workspaces.read_file", () => current);
  select(base.host);
  const test = renderWithHost(inScope(<ChangesWidget {...props} />, workspaceId), base);
  test.client.connected();
  test.client.index({
    workspaces: [workspace("w1", [...folders]), workspace("w2")],
    threads: [thread("t1", "one", "w1"), thread("t2", "two", "w2")],
  });
  test.client.views(workspaceId, { stored: { "omfp:changes": { ...options.stored } } });
  await settle(test);
  return { ...test, started, user: userEvent.setup() };
}

/** Ends the latest job running `command` with `stdout`, exit code 0 unless `code` says otherwise. */
function finish(test: Setup, command: string, stdout: readonly string[], code = 0, stderr: readonly string[] = []) {
  const job = test.started.findLast((candidate) => candidate.command === command);
  if (job === undefined) {
    throw new Error(`no job runs ${command}`);
  }
  test.client.job({
    job: { ...job, status: { state: "exited", code, signal: null, endedAt: job.startedAt } },
    lines: [
      ...stdout.map((text) => ({ stream: "stdout" as const, text })),
      ...stderr.map((text) => ({ stream: "stderr" as const, text })),
    ],
    dropped: 0,
  });
  test.flush();
}

/** Ends the status job of each folder (`.`: the workspace folder) with its output. */
function statuses(test: Setup, outputs: Readonly<Record<string, readonly string[]>>): void {
  for (const [name, stdout] of Object.entries(outputs)) {
    finish(test, statusCommand(name), stdout);
  }
}

/** The `jobs.start` params since the `from`th start. */
function startsFrom(test: Setup, from: number): unknown[] {
  return test.client
    .callsTo("jobs.start")
    .slice(from)
    .map((call) => call.params);
}

function repoNames(): (string | undefined)[] {
  return screen.queryAllByTestId("changes-repo").map((element) => element.dataset.repo);
}

function repoSection(name: string): HTMLElement {
  const found = screen.getAllByTestId("changes-repo").find((element) => element.dataset.repo === name);
  if (found === undefined) {
    throw new Error(`no repository ${name}`);
  }
  return found;
}

const DIFF = diffCommand("fe", "src/lib.rs", false);

describe("omfp:changes", () => {
  // spec: UI-080
  test("status jobs list the discovered repositories' changed files with +/− counts", async () => {
    document.documentElement.dataset.motion = "none";
    const test = await setup();
    // The discovery reply determines which paths get status jobs.
    expect(startsFrom(test, 0)).toEqual(
      [".", "fe", "be"].map((name) => ({ workspaceId: "w1", command: statusCommand(name) })),
    );
    expect(screen.getByText("Looking for git repositories…")).toBeDefined();
    // The workspace folder is no repository's top: skipped silently.
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    expect(repoNames()).toEqual(["fe"]);
    const fe = repoSection("fe");
    expect([
      within(fe).getByTestId("changes-branch").textContent,
      within(fe).getByTestId("changes-ahead-behind").textContent,
      within(fe).getByTestId("changes-summary").textContent,
    ]).toEqual(["feat", "↑1 ↓0", "1 file +1 −1"]);
    const file = within(fe).getByTestId("changes-file");
    expect([file.dataset.path, file.dataset.status]).toEqual(["src/lib.rs", "modified"]);
    expect(within(file).getByTestId("changes-counts").textContent).toBe("+1 −1");
    // The clean repository went to the collapsed group (UI-342).
    expect(screen.getByTestId("changes-clean-toggle").textContent).toBe("1 clean repository");
  });

  // spec: UI-080
  test("a repository whose status job fails shows git's error; the others their changes", async () => {
    const test = await setup();
    statuses(test, { ".": [], be: CHANGED });
    finish(test, statusCommand("fe"), [REPO_MARK], 128, ["fatal: bad object HEAD"]);
    expect(repoNames()).toEqual(["fe", "be"]);
    const fe = repoSection("fe");
    expect(within(fe).getByTestId("changes-error").textContent).toBe(
      "Cannot read the git status: fatal: bad object HEAD",
    );
    // Counts, never DOM elements: a failing deep-equality diff of an element walks React's fibers (AGENTS.md).
    expect([
      within(fe).queryAllByTestId("changes-summary").length,
      within(fe).queryAllByTestId("changes-file").length,
    ]).toEqual([0, 0]);
    expect(within(repoSection("be")).getByTestId("changes-file").dataset.path).toBe("src/lib.rs");
    expect(within(repoSection("be")).queryAllByTestId("changes-error").length).toBe(0);
  });

  // spec: UI-342
  test("the clean repositories are one collapsed disclosure at the bottom whose state the instance keeps", async () => {
    const test = await setup();
    statuses(test, { ".": [], fe: clean("main"), be: clean("feat", 0, 2) });
    expect(repoNames()).toEqual([]);
    const toggle = screen.getByTestId("changes-clean-toggle");
    expect([toggle.textContent, toggle.getAttribute("aria-expanded")]).toEqual(["2 clean repositories", "false"]);
    const panel = toggle.getAttribute("aria-controls");
    expect(panel === null ? null : document.getElementById(panel)?.className).toContain("omfp-disclosure__panel");

    const stored = () =>
      test.client
        .callsTo("widgets.state_set")
        .map((call) => call.params as Record<string, unknown>)
        .filter((params) => params.key === "cleanExpanded");
    await test.user.click(toggle);
    expect(stored()).toEqual([{ workspaceId: "w1", instance: "omfp:changes", key: "cleanExpanded", value: true }]);
    test.flush();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // One line each: the head with name, branch and ahead/behind; no summary, no "no changes" line.
    expect(repoNames()).toEqual(["fe", "be"]);
    const be = repoSection("be");
    expect([
      within(be).getByTestId("changes-branch").textContent,
      within(be).getByTestId("changes-ahead-behind").textContent,
      within(be).queryAllByTestId("changes-summary").length,
      be.querySelectorAll(".omfp-changes__empty").length,
      be.children.length,
    ]).toEqual(["feat", "↑0 ↓2", 0, 0, 1]);

    // The keyboard toggles it too.
    toggle.focus();
    await test.user.keyboard("{Enter}");
    expect(stored().at(-1)).toEqual({
      workspaceId: "w1",
      instance: "omfp:changes",
      key: "cleanExpanded",
      value: false,
    });

    // Another mount of the instance opens as stored.
    cleanup();
    const again = await setup({ stored: { cleanExpanded: true } });
    statuses(again, { ".": [], fe: clean("main"), be: clean("main") });
    expect([screen.getByTestId("changes-clean-toggle").getAttribute("aria-expanded"), repoNames()]).toEqual([
      "true",
      ["fe", "be"],
    ]);
  });

  // spec: UI-342, UI-341
  test("the workspace folder's own repository stays first and on one line when clean, before the changed and the group", async () => {
    const test = await setup({ folders: ["api", "fe", "be"].map((name) => folder("w1", name)) });
    statuses(test, { ".": clean("main"), api: clean("main"), fe: CHANGED, be: clean("main") });
    expect(repoNames()).toEqual(["w1", "fe"]);
    const root = repoSection("w1");
    expect([
      within(root).getByTestId("changes-summary").textContent,
      root.querySelectorAll(".omfp-changes__empty, .omfp-changes__files").length,
      root.children.length,
    ]).toEqual(["clean", 0, 1]);
    const order = [...screen.getByTestId("changes").children]
      .map((element) => element.getAttribute("data-repo") ?? element.getAttribute("data-testid"))
      .filter((entry) => entry !== null);
    expect(order).toEqual(["w1", "fe", "changes-clean"]);
    expect(screen.getByTestId("changes-clean-toggle").textContent).toBe("2 clean repositories");
  });

  // spec: UI-343
  test("a repository's head names its repository and branch in full as their tooltips", async () => {
    const long = "grim-monolith-classifier-home-path";
    const branch = "feature/a-very-long-branch-name-that-cannot-fit";
    const test = await setup({ folders: [folder("w1", long)] });
    statuses(test, { ".": [], [long]: changed(branch) });
    const head = repoSection(long);
    expect([
      head.querySelector(".omfp-changes__repo-name")?.getAttribute("title"),
      within(head).getByTestId("changes-branch").getAttribute("title"),
    ]).toEqual([long, branch]);
  });

  // spec: UI-343
  test("a repository's head stays on one line: the name and the branch shrink with an ellipsis, the rest never", () => {
    // happy-dom lays nothing out: the rules themselves are checked.
    const rules = parseCss(readFileSync(join(import.meta.dir, "../../../../app/src/styles.css"), "utf8"));
    const rule = (selector: string) => findRule(rules, ["@layer omfp-widgets"], selector).declarations;
    expect(rule(".omfp-changes__repo-head").get("flex-wrap")).toBe("nowrap");
    expect(rule(".omfp-changes__repo-head > *").get("flex")).toBe("none");
    for (const shrinking of [".omfp-changes__repo-head > .omfp-changes__repo-name", ".omfp-changes__branch-name"]) {
      const declarations = rule(shrinking);
      expect([
        declarations.has("min-inline-size"),
        declarations.get("overflow"),
        declarations.get("text-overflow"),
      ]).toEqual([true, "hidden", "ellipsis"]);
    }
    expect(rule(".omfp-changes__repo-head > .omfp-changes__branch").get("flex")).toMatch(/^0 \d+ auto$/);
  });

  // spec: UI-341
  test("the workspace folder's own repository has the workspace icon, mark and name; the repositories keep their look", async () => {
    const test = await setup({ folders: [folder("w1", "fe")] });
    statuses(test, { ".": CHANGED, fe: CHANGED });
    const root = repoSection("w1");
    const fe = repoSection("fe");
    expect([root.dataset.workspace, root.getAttribute("aria-label")]).toEqual(["true", "w1, the workspace folder"]);
    expect(within(root).getByTestId("changes-workspace-mark").textContent).toBe("workspace");
    expect(root.querySelectorAll(".omfp-changes__workspace-icon").length).toBe(1);
    // Its files are paths of the workspace folder as they are; another repository's are under its folder.
    expect([
      within(root).getByTestId("changes-file").dataset.omfpPath,
      within(fe).getByTestId("changes-file").dataset.omfpPath,
    ]).toEqual(["src/lib.rs", "fe/src/lib.rs"]);
    expect([fe.dataset.workspace, fe.getAttribute("aria-label")]).toEqual([undefined, "fe"]);
    expect(within(fe).queryByTestId("changes-workspace-mark")).toBeNull();
    expect(fe.querySelectorAll(".omfp-changes__workspace-icon").length).toBe(0);
  });

  // spec: UI-1263, UI-267
  test("with a repo prop it runs and lists only that path, without discovery", async () => {
    const test = await setup({ props: { repo: "./area/services/be/" } });
    expect(startsFrom(test, 0)).toEqual([{ workspaceId: "w1", command: statusCommand("area/services/be") }]);
    expect(test.client.callsTo("workspace.call")).toEqual([]);
    statuses(test, { "area/services/be": clean("main") });
    expect(repoNames()).toEqual(["area/services/be"]);
  });

  // spec: UI-1263
  test("discovered nested repositories have workspace-relative file paths and discovery is refreshed", async () => {
    const paths = ["group/server"];
    const test = await setup({ gitRoots: paths });
    statuses(test, { "group/server": CHANGED });
    expect(within(repoSection("group/server")).getByTestId("changes-file").dataset.omfpPath).toBe(
      "group/server/src/lib.rs",
    );
    paths.push("group/client");
    await test.user.click(screen.getByTestId("changes-refresh"));
    await settle(test);
    expect(test.client.callsTo("workspace.call").map(({ params }) => params)).toEqual([
      { workspaceId: "w1", method: "git.roots" },
      { workspaceId: "w1", method: "git.roots" },
    ]);
    statuses(test, { "group/server": CHANGED, "group/client": CHANGED });
    expect(repoNames()).toEqual(["group/server", "group/client"]);
  });

  // spec: UI-146, UI-165
  test("the +/− counts count up from 0 at motion full and show at once below it", async () => {
    document.documentElement.dataset.motion = "full";
    statuses(await setup(), { ".": [], fe: CHANGED, be: clean("main") });
    const counts = () => within(repoSection("fe")).getByTestId("changes-counts").textContent;
    expect(counts()).toBe("+0 −0");
    await waitFor(() => expect(counts()).toBe("+1 −1"));
    cleanup();
    document.documentElement.dataset.motion = "reduced";
    statuses(await setup(), { ".": [], fe: CHANGED, be: clean("main") });
    expect(counts()).toBe("+1 −1");
  });

  // spec: UI-080
  test("a file expands to its patch job's diff: the whole file against its text before, in the unified merge view", async () => {
    const test = await setup();
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    await test.user.click(within(repoSection("fe")).getByTestId("changes-file-toggle"));
    await settle(test);
    expect(startsFrom(test, 3)).toEqual([{ workspaceId: "w1", command: DIFF }]);
    expect(screen.getByText("Reading the diff…")).toBeDefined();
    finish(test, DIFF, PATCH.slice(0, -1).split("\n"));
    const diff = await screen.findByTestId("changes-diff");
    expect(test.client.callsTo("workspaces.read_file").map((call) => call.params)).toEqual([
      { workspaceId: "w1", path: "fe/src/lib.rs" },
    ]);
    expect([diff.dataset.view, diff.dataset.layout, diff.getAttribute("aria-label")]).toEqual([
      "merge",
      "unified",
      "Diff of src/lib.rs",
    ]);
    await waitFor(() => expect(diff.querySelector(".cm-deletedChunk")?.textContent).toContain("fn two() {}"));
    expect(diff.querySelector(".cm-changedLine")?.textContent).toBe("fn two() -> u8 { 2 }");
  });

  // spec: UI-080, UI-090
  test("a file the patch does not fit (binary, changed since) shows the highlighted patch", async () => {
    current = { path: "fe/src/lib.rs", kind: "binary", size: 9, hash: "h2", root: "fe" };
    try {
      const test = await setup();
      statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
      await test.user.click(within(repoSection("fe")).getByTestId("changes-file-toggle"));
      await settle(test);
      finish(test, DIFF, PATCH.slice(0, -1).split("\n"));
      const diff = await screen.findByTestId("changes-diff");
      expect(diff.dataset.view).toBe("patch");
      expect([...diff.querySelectorAll("[data-kind=add]")].map((row) => row.textContent)).toEqual([
        "2+fn two() -> u8 { 2 }",
      ]);
      await waitFor(() => expect(diff.querySelector("[data-kind=add] .hljs-keyword")?.textContent).toBe("fn"));
    } finally {
      current = { ...current, kind: "text", content: "fn one() {}\nfn two() -> u8 { 2 }\n" };
    }
  });

  // spec: UI-116
  test("a changed file's path opens it in a file tab against HEAD, without expanding it", async () => {
    const test = await setup();
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    const file = within(repoSection("fe")).getByTestId("changes-file");
    expect([file.dataset.omfpPath, file.dataset.omfpDiff]).toEqual(["fe/src/lib.rs", ""]);
    await test.user.click(within(file).getByTestId("changes-open"));
    expect(test.host.window.get(OPEN_FILES).w1?.tabs).toEqual([
      { path: "fe/src/lib.rs", line: undefined, diff: true, seq: 1 },
    ]);
    await settle(test);
    expect(startsFrom(test, 3)).toEqual([]);
  });

  // spec: UI-080
  test("the end of an edit, write or bash run of the selected thread runs the status jobs again", async () => {
    const test = await setup();
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    test.client.thread("t1", eventsUntil("bash_tool_call", isEvent("tool_execution_end")));
    test.flush();
    expect(startsFrom(test, 3)).toEqual([]);
    const events = fixtureEvents("bash_tool_call");
    const end = events.findIndex(isEvent("tool_execution_end"));
    test.client.threadEvents("t1", ...events.slice(end));
    test.flush();
    // Each replaces its finished job under its key.
    expect(startsFrom(test, 3)).toEqual(
      [".", "fe", "be"].map((name, index) => ({
        workspaceId: "w1",
        command: statusCommand(name),
        replaces: `job${index + 1}`,
      })),
    );
  });

  // spec: UI-080
  test("the refresh button runs the status jobs again; the last reading stays meanwhile and an open diff follows", async () => {
    const test = await setup();
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    await test.user.click(within(repoSection("fe")).getByTestId("changes-file-toggle"));
    await settle(test);
    finish(test, DIFF, PATCH.slice(0, -1).split("\n"));
    await screen.findByTestId("changes-diff");

    await test.user.click(screen.getByTestId("changes-refresh"));
    await settle(test);
    expect(startsFrom(test, 4)).toEqual(
      [".", "fe", "be"].map((name, index) => ({
        workspaceId: "w1",
        command: statusCommand(name),
        replaces: `job${index + 1}`,
      })),
    );
    expect([repoNames(), screen.queryAllByTestId("changes-diff").length]).toEqual([["fe"], 1]);
    // The repository's new status is newer than the diff: the diff is read again, the old one shown meanwhile.
    statuses(test, { ".": [], fe: CHANGED, be: clean("main") });
    await settle(test);
    expect(startsFrom(test, 7)).toEqual([{ workspaceId: "w1", command: DIFF, replaces: "job4" }]);
    expect(screen.queryAllByTestId("changes-diff").length).toBe(1);
  });

  // spec: UI-2990
  test("revealed for another workspace, it discovers, runs Git and reads files there, not in the current one", async () => {
    const test = await setup({ select: (host) => host.window.set(SELECTED_THREAD, "t2"), props: { repo: "fe" } });
    statuses(test, { fe: ["# branch.head main", "1 .M N... 100644 100644 100644 a a a.ts"] });
    await settle(test);
    const targets = test.client.calls
      .filter(({ method }) => ["jobs.start", "workspace.call", "workspaces.read_file"].includes(method))
      .map(({ params }) => (params as { workspaceId: string }).workspaceId);
    expect([...new Set(targets)]).toEqual(["w1"]);
    cleanup();
    const discovering = await setup({ select: (host) => host.window.set(SELECTED_THREAD, "t2") });
    expect(discovering.client.callsTo("workspace.call").map(({ params }) => params)).toEqual([
      { workspaceId: "w1", method: "git.roots" },
    ]);
  });

  // spec: UI-080
  test("without a repository or a workspace there is nothing to list", async () => {
    await setup({ select: (host) => host.window.set(SELECTED_THREAD, "t2"), workspaceId: "w2" });
    expect(screen.getByTestId("changes-no-repo")).toBeDefined();
    cleanup();
    // A slot without a current workspace gives its widget none.
    renderWithHost(inScope(<ChangesWidget />, undefined), testHost());
    expect(screen.getByTestId("changes-none")).toBeDefined();
  });
});
