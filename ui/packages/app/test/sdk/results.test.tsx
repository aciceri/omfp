/** L4: the window's last results of the SDK's data hooks, shown again while they refresh (UI-392). */

import { afterEach, describe, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import { type FileContent, type JobLine, type JobState, viewsTopic } from "@omfp/protocol";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  OmfpProvider,
  OPEN_FILES,
  SELECTED_THREAD,
  useCall,
  useFile,
  useFileUrl,
  useJob,
  useOpenFile,
  type WidgetInfoScope,
  WidgetScope,
} from "../../src/sdk/index.ts";
import { ResultCache } from "../../src/sdk/results.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { type CallRecord, released, type TestHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const WS = "w1";
const SCOPE: WidgetInfoScope = { instance: "notes", reference: "./widgets/notes", workspaceId: WS };

/** Mounts `ui` in the widget slot `scope` of `test`'s host; returns the function unmounting it. */
function mount(test: TestHost, ui: ReactNode, scope: WidgetInfoScope = SCOPE): () => void {
  const { unmount } = render(
    <OmfpProvider host={test.host}>
      <WidgetScope value={scope}>{ui}</WidgetScope>
    </OmfpProvider>,
  );
  return unmount;
}

function text(testId: string): string | null {
  return screen.getByTestId(testId).textContent;
}

function last(calls: CallRecord[]): CallRecord {
  const call = calls.at(-1);
  if (call === undefined) {
    throw new Error("no call");
  }
  return call;
}

describe("ResultCache", () => {
  // spec: UI-392
  test("keeps the most recently used results within its entry and size bounds; a result over the size alone is not kept", () => {
    const cache = new ResultCache(2, 100);
    cache.set("a", "x".repeat(10));
    cache.set("b", "y".repeat(10));
    // Using `a` makes `b` the least recently used.
    expect(cache.get("a")?.value).toBe("x".repeat(10));
    cache.set("c", 1);
    expect([cache.get("a") !== undefined, cache.get("b") !== undefined, cache.get("c") !== undefined]).toEqual([
      true,
      false,
      true,
    ]);
    // Over the size: the oldest go until it fits.
    cache.set("d", "z".repeat(80));
    expect(cache.stats).toEqual({ entries: 2, size: 1 + 82 });
    expect(cache.get("a")).toBeUndefined();
    // Too big to keep: not kept, and the key's previous value is gone.
    cache.set("c", "w".repeat(200));
    expect(cache.get("c")).toBeUndefined();
    expect(cache.stats).toEqual({ entries: 1, size: 82 });
  });
});

function Session({ threadId }: { threadId: string | null }) {
  const session = useCall("thread.session", threadId === null ? null : { threadId });
  const error = session.error instanceof CallError ? session.error.message : String(session.error ?? "");
  return (
    <span data-testid="session">
      {[session.data?.sessionId ?? "-", session.refreshing ? "refreshing" : "done", error].join(" ")}
    </span>
  );
}

function sessionOf(sessionId: string): unknown {
  return { sessionId };
}

describe("useCall(method, params)", () => {
  // spec: UI-392
  test("a new mount shows the widget's last result at once, refreshing, then the new one; a failure keeps it", async () => {
    const test = testHost();
    const calls = () => test.client.callsTo("thread.session");
    let unmount = mount(test, <Session threadId="t1" />);
    expect(text("session")).toBe("- refreshing ");
    expect(calls().map((call) => call.params)).toEqual([{ threadId: "t1" }]);
    await act(async () => last(calls()).resolve(sessionOf("s1")));
    expect(text("session")).toBe("s1 done ");
    unmount();

    // Mounted again: the kept result at once, while the call runs.
    unmount = mount(test, <Session threadId="t1" />);
    expect(text("session")).toBe("s1 refreshing ");
    expect(calls().length).toBe(2);
    await act(async () => last(calls()).resolve(sessionOf("s2")));
    expect(text("session")).toBe("s2 done ");
    unmount();

    // A failure keeps the data, with the error.
    unmount = mount(test, <Session threadId="t1" />);
    expect(text("session")).toBe("s2 refreshing ");
    const failure = new CallError({ kind: "closed" });
    await act(async () => last(calls()).reject(failure));
    expect(text("session")).toBe(`s2 done ${failure.message}`);
    unmount();
  });

  // spec: UI-392
  test("results are kept per widget instance and params; null params call nothing", async () => {
    const test = testHost();
    const calls = () => test.client.callsTo("thread.session");
    const unmount = mount(test, <Session threadId="t1" />);
    await act(async () => last(calls()).resolve(sessionOf("s1")));
    unmount();
    // Another instance of the widget has none.
    mount(test, <Session threadId="t1" />, { ...SCOPE, instance: "other" });
    expect(text("session")).toBe("- refreshing ");
    cleanup();
    // Other params have none either; without params there is no call.
    mount(test, <Session threadId="t2" />);
    expect(text("session")).toBe("- refreshing ");
    cleanup();
    const before = calls().length;
    mount(test, <Session threadId={null} />);
    expect(text("session")).toBe("- done ");
    expect(calls().length).toBe(before);
  });
});

const NOTES: FileContent = {
  path: "notes.md",
  kind: "text",
  size: 5,
  hash: "h1",
  unchanged: false,
  content: "first",
  truncated: false,
  root: null,
  base: null,
};

function Notes({ follow }: { follow?: boolean }) {
  const { status, file, refreshing } = useFile("notes.md", follow === undefined ? undefined : { follow });
  return (
    <span data-testid="notes">{[status, file?.content ?? "-", refreshing ? "refreshing" : "done"].join(" ")}</span>
  );
}

function inWorkspace(test = testHost()): TestHost {
  test.client.connected();
  test.client.index({ workspaces: [workspace(WS)], threads: [thread("t1", "one", WS)] });
  test.host.window.set(SELECTED_THREAD, "t1");
  test.flush();
  return test;
}

describe("useFile", () => {
  // spec: AGT-027
  test("follows by default on the host's poll, until unmounted; a one-off read does not follow", async () => {
    const checks = new Set<() => void>();
    const test = inWorkspace(
      testHost(undefined, {
        filePoll: (check) => {
          checks.add(check);
          return () => checks.delete(check);
        },
      }),
    );
    const reads = () => test.client.callsTo("workspaces.read_file");
    const unmount = mount(test, <Notes />);
    expect(checks.size).toBe(1);
    await act(async () => last(reads()).resolve(NOTES));
    await act(async () => {
      for (const check of checks) check();
      expect(last(reads()).params).toEqual({ workspaceId: WS, path: "notes.md", knownHash: "h1" });
      last(reads()).resolve({ ...NOTES, unchanged: true });
    });
    expect(text("notes")).toBe("ready first done");
    unmount();
    expect(checks.size).toBe(0);

    mount(test, <Notes follow={false} />);
    expect(checks.size).toBe(0);
    expect(reads().length).toBe(3);
    await act(async () => last(reads()).resolve(NOTES));
  });

  // spec: UI-392
  test("a new mount shows the window's last copy of the file at once, refreshing, then what it reads", async () => {
    const test = inWorkspace();
    const reads = () => test.client.callsTo("workspaces.read_file");
    const mountNotes = () => mount(test, <Notes follow={false} />);
    let unmount = mountNotes();
    expect(text("notes")).toBe("loading - refreshing");
    await act(async () => last(reads()).resolve(NOTES));
    expect(text("notes")).toBe("ready first done");
    unmount();

    unmount = mountNotes();
    expect(text("notes")).toBe("ready first refreshing");
    await act(async () => last(reads()).resolve({ ...NOTES, content: "second", hash: "h2" }));
    expect(text("notes")).toBe("ready second done");
    unmount();
    // A file gone is no longer kept.
    unmount = mountNotes();
    expect(text("notes")).toBe("ready second refreshing");
    await act(async () =>
      last(reads()).reject(new CallError({ kind: "daemon", error: { code: "not_found", message: "gone" } })),
    );
    expect(text("notes")).toBe("missing - done");
    unmount();
    mountNotes();
    expect(text("notes")).toBe("loading - refreshing");
  });
});

const out = (line: string): JobLine => ({ stream: "stdout", text: line });

function jobState(id: string, lines: JobLine[]): JobState {
  return {
    job: { id, workspaceId: WS, command: "make test", startedAt: 1, status: { state: "running" } },
    lines,
    dropped: 0,
  };
}

function JobLines() {
  const job = useJob("make test");
  return (
    <span data-testid="job">
      {[job.status, job.lines.join("|") || "-", job.refreshing ? "refreshing" : "done"].join(" ")}
    </span>
  );
}

describe("useJob", () => {
  // spec: UI-392
  test("a new mount shows the window's last copy of the job until its topic's snapshot arrives", async () => {
    const test = testHost();
    // The frame follows the current workspace's views topic, whatever widgets mount.
    test.host.topics.retain(viewsTopic(WS));
    test.client.views(WS, { stored: { notes: { "job:make test": { id: "01JOB", runs: 1 } } } });
    test.flush();
    let unmount = mount(test, <JobLines />);
    expect(text("job")).toBe("pending - done");
    test.client.job(jobState("01JOB", [out("one"), out("two")]));
    test.flush();
    expect(text("job")).toBe("running one|two done");
    unmount();
    await released();
    test.flush();
    // The topic was released: its state left the model.
    expect(test.client.unsubscribed).toContain("job/01JOB");

    unmount = mount(test, <JobLines />);
    expect(text("job")).toBe("running one|two refreshing");
    test.client.job(jobState("01JOB", [out("one"), out("two"), out("three")]));
    test.flush();
    expect(text("job")).toBe("running one|two|three done");
    unmount();
  });
});

function Foreign() {
  const { file, save } = useFile("notes.md", { follow: false });
  const open = useOpenFile();
  return (
    <>
      <p data-testid="foreign">{`${file?.content ?? "-"} ${useFileUrl("notes.md") ?? "-"}`}</p>
      <button type="button" data-testid="foreign-save" onClick={() => void save("mine")} />
      <button type="button" data-testid="foreign-open" onClick={() => open("notes.md")} />
    </>
  );
}

describe("a widget of another workspace", () => {
  // spec: UI-2990
  test("reads, saves, links and opens the files of its own workspace, not the current one's", async () => {
    const test = testHost();
    const file = { path: "notes.md", content: "theirs", hash: "h1", size: 6 } as FileContent;
    test.client.answers.set("workspaces.read_file", () => file);
    test.client.answers.set("workspaces.write_file", () => ({ hash: "h2", size: 4 }));
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1"), workspace("w2")], threads: [thread("t1", "one", "w1")] });
    test.host.window.set(SELECTED_THREAD, "t1");
    test.host.frames.commit();
    mount(test, <Foreign />, { ...SCOPE, workspaceId: "w2" });
    await act(async () => {});
    expect(text("foreign")).toMatch(/^theirs \S+\/w2\/notes\.md$/);
    await act(async () => screen.getByTestId("foreign-save").click());
    act(() => screen.getByTestId("foreign-open").click());
    const files = test.client.calls.filter(({ method }) => method.startsWith("workspaces."));
    expect(files.map(({ method, params }) => [method, (params as { workspaceId: string }).workspaceId])).toEqual([
      ["workspaces.read_file", "w2"],
      ["workspaces.write_file", "w2"],
    ]);
    expect(Object.keys(test.host.window.get(OPEN_FILES))).toEqual(["w2"]);
  });
});
