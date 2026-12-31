// Terminals against a real daemon (fake hosts, port 0, a temporary directory): PTY sessions started through the
// protocol, their `terminal/<id>` topic, input, resize, kill and the agent-readable screen.

import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ServerFrame, TerminalEvent, TerminalInfo, TerminalScreen, TerminalState } from "@omfp/protocol";
import { loginShell } from "../../src/features/terminals.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon } from "../kernel/support.ts";

let daemon: TestDaemon;
let socket: RawSocket;
let workspaceId: string;

beforeAll(async () => {
  daemon = await testDaemon();
  socket = await RawSocket.ready(daemon.daemon);
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  workspaceId = listed.workspaces.find((workspace) => workspace.path.endsWith("/alpha"))?.id ?? "";
});

afterAll(async () => {
  socket.close();
  await daemon.stop();
  removeDir(daemon);
});

async function call<T>(method: string, params: unknown): Promise<T> {
  return resultOf(await socket.request(method, params)) as T;
}

async function failure(method: string, params: unknown): Promise<string> {
  const response = await socket.request(method, params);
  if (response.ok) throw new Error(`${method} succeeded: ${JSON.stringify(response.result)}`);
  return response.error.code;
}

function start(command: string, extra: Record<string, unknown> = {}): Promise<TerminalInfo> {
  return call<TerminalInfo>("terminals.start", { workspaceId, command, cols: 80, rows: 24, ...extra });
}

const encode = (text: string) => Buffer.from(text).toString("base64");

type TerminalFrame = Extract<ServerFrame, { type: "event" }> & { event: TerminalEvent };

/** The snapshot each `follow` got: a terminal's output and exit may come before the subscription. */
const snapshots = new Map<string, TerminalState>();

/** Subscribes to terminal `id`, keeping its snapshot; its events follow as frames. */
async function follow(id: string): Promise<void> {
  const subscribed = await call<{ mode: string; state?: TerminalState }>("subscribe", { topic: `terminal/${id}` });
  if (subscribed.state !== undefined) snapshots.set(id, subscribed.state);
}

function terminalEvents(id: string): TerminalEvent[] {
  return socket.frames
    .filter((frame): frame is TerminalFrame => frame.type === "event" && frame.topic === `terminal/${id}`)
    .map((frame) => frame.event);
}

/** Every output byte of terminal `id` received so far: its snapshot's, then its events'. */
function outputOf(id: string): Buffer {
  const snapshot = snapshots.get(id)?.scrollback ?? [];
  return Buffer.concat([
    ...snapshot.map((chunk) => Buffer.from(chunk, "base64")),
    ...terminalEvents(id).flatMap((event) => (event.kind === "output" ? [Buffer.from(event.data, "base64")] : [])),
  ]);
}

/** Waits for terminal `id`'s output to hold `text`. */
async function outputHolds(id: string, text: string): Promise<void> {
  await socket.next(`output ${JSON.stringify(text)}`, () => outputOf(id).toString().includes(text));
}

/** Terminal `id`'s exit, in its snapshot or awaited as an event. */
async function exited(id: string): Promise<{ code?: number | null; endedAt: number }> {
  const status = snapshots.get(id)?.terminal.status;
  if (status?.state === "exited") return status;
  const frame = await socket.next(
    `terminal ${id} to exit`,
    (frame): frame is TerminalFrame =>
      frame.type === "event" && frame.topic === `terminal/${id}` && (frame.event as TerminalEvent).kind === "exited",
  );
  return frame.event as Extract<TerminalEvent, { kind: "exited" }>;
}

// spec: TRM-100, TRM-101
test("input reaches the program and its output comes back on the terminal's topic, then its exit", async () => {
  const terminal = await start(
    `printf 'ready\\n'; read line; printf 'got:%s\\n' "$line"; printf '%s' "$TERM $COLORTERM"`,
  );
  expect(terminal).toMatchObject({ workspaceId, cols: 80, rows: 24, status: { state: "running" } });
  expect(terminal.cwd.endsWith("/alpha")).toBe(true);
  await follow(terminal.id);
  await outputHolds(terminal.id, "ready");

  await call("terminals.input", { terminalId: terminal.id, data: encode("hello\r") });

  await outputHolds(terminal.id, "got:hello");
  expect((await exited(terminal.id)).code).toBe(0);
  expect(outputOf(terminal.id).toString()).toContain("xterm-256color truecolor");
});

// spec: DMN-1411
test("a terminal's program gets the daemon's URL and token", async () => {
  const terminal = await start(`printf 'url=%s token=%s\\n' "$OMFP_URL" "$OMFP_TOKEN"`);
  await follow(terminal.id);
  await outputHolds(terminal.id, `url=http://127.0.0.1:${daemon.daemon.port} token=${daemon.daemon.token}`);
});

// spec: TRM-101
test("bytes that are not UTF-8 survive in both directions", async () => {
  const terminal = await start(`stty raw -echo; head -c 3 | od -An -tx1; printf '\\377\\376'`);
  await follow(terminal.id);

  await call("terminals.input", { terminalId: terminal.id, data: Buffer.from([0xff, 0x00, 0x1b]).toString("base64") });

  await exited(terminal.id);
  const output = outputOf(terminal.id);
  expect(output.toString("latin1")).toMatch(/ff 00 1b/);
  expect([...output.subarray(-2)]).toEqual([0xff, 0xfe]);
});

// spec: TRM-102, TRM-103
test("a new subscriber gets the snapshot of the output so far and the status", async () => {
  const terminal = await start("printf 'first\\n'; exit 3");
  await follow(terminal.id);
  expect((await exited(terminal.id)).code).toBe(3);

  const late = await RawSocket.ready(daemon.daemon);
  try {
    const subscribed = resultOf(await late.request("subscribe", { topic: `terminal/${terminal.id}` })) as {
      mode: string;
      state: TerminalState;
    };
    expect(subscribed.mode).toBe("snapshot");
    expect(subscribed.state.dropped).toBe(0);
    expect(subscribed.state.terminal.status).toMatchObject({ state: "exited", code: 3 });
    expect(Buffer.concat(subscribed.state.scrollback.map((chunk) => Buffer.from(chunk, "base64"))).toString()).toBe(
      "first\r\n",
    );
  } finally {
    late.close();
  }
});

// spec: TRM-103
test("the snapshot keeps at most 1 MiB of output and counts what it dropped", async () => {
  const terminal = await start("head -c 1200000 /dev/zero | tr '\\0' x");
  await follow(terminal.id);
  await exited(terminal.id);

  const late = await RawSocket.ready(daemon.daemon);
  try {
    const { state } = resultOf(await late.request("subscribe", { topic: `terminal/${terminal.id}` })) as {
      state: TerminalState;
    };
    const kept = state.scrollback.reduce((total, chunk) => total + Buffer.from(chunk, "base64").length, 0);
    expect(kept).toBeLessThanOrEqual(1024 * 1024);
    expect(kept + state.dropped).toBe(1_200_000);
  } finally {
    late.close();
  }
});

// spec: TRM-100
test("bad starts are refused", async () => {
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 80, rows: 24, cwd: "/tmp" })).toBe(
    "bad_request",
  );
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 80, rows: 24, cwd: "../beta" })).toBe(
    "bad_request",
  );
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 80, rows: 24, cwd: "nope" })).toBe(
    "bad_request",
  );
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 0, rows: 24 })).toBe("bad_request");
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 401, rows: 24 })).toBe("bad_request");
  expect(await failure("terminals.start", { workspaceId, command: "true", cols: 80, rows: 201 })).toBe("bad_request");
  expect(await failure("terminals.start", { workspaceId, command: "  ", cols: 80, rows: 24 })).toBe("bad_request");
  expect(await failure("terminals.start", { workspaceId: "nope", command: "true", cols: 80, rows: 24 })).toBe(
    "not_found",
  );
  expect(await failure("terminals.input", { terminalId: "nope", data: "" })).toBe("not_found");
  expect(await failure("subscribe", { topic: "terminal/nope" })).toBe("not_found");

  const inSrc = await start("pwd", { cwd: "src" });
  expect(inSrc.cwd.endsWith("/alpha/src")).toBe(true);
});

// spec: TRM-101
test("kill ends the program and resize changes the PTY's size", async () => {
  const terminal = await start("stty size; read line; stty size; sleep 100");
  await follow(terminal.id);
  await outputHolds(terminal.id, "24 80");

  await call("terminals.resize", { terminalId: terminal.id, cols: 100, rows: 30 });
  await call("terminals.input", { terminalId: terminal.id, data: encode("\r") });
  await outputHolds(terminal.id, "30 100");

  await call("terminals.kill", { terminalId: terminal.id });
  await exited(terminal.id);
  expect(await call("terminals.kill", { terminalId: terminal.id })).toEqual({});
  expect(await failure("terminals.input", { terminalId: terminal.id, data: "!" })).toBe("bad_request");
});

// spec: TRM-106
test("the screen is the visible text with the cursor, and waits for a new revision", async () => {
  const terminal = await start(
    "printf 'one\\ntwo\\033[2;2H'; read line; printf '\\033[?1049h\\033[?25lfull'; read line",
  );
  await follow(terminal.id);
  await outputHolds(terminal.id, "two");
  let screen = await call<TerminalScreen>("terminals.screen", { terminalId: terminal.id });
  expect(screen).toMatchObject({
    cols: 80,
    rows: 24,
    contents: "one\ntwo",
    cursor: { row: 1, column: 1, visible: true },
    alternateScreen: false,
    status: { state: "running" },
  });

  const waiting = call<TerminalScreen>("terminals.screen", {
    terminalId: terminal.id,
    afterRevision: screen.revision,
    waitMs: 10_000,
  });
  await call("terminals.input", { terminalId: terminal.id, data: encode("\r") });
  screen = await waiting;
  await outputHolds(terminal.id, "full");
  screen = await call<TerminalScreen>("terminals.screen", { terminalId: terminal.id });
  // The alternate screen starts blank with the cursor where it was (row 2, after the echoed newline).
  expect(screen).toMatchObject({
    contents: "\n\nfull",
    alternateScreen: true,
    cursor: { row: 2, column: 4, visible: false },
  });

  const unchanged = await call<TerminalScreen>("terminals.screen", {
    terminalId: terminal.id,
    afterRevision: screen.revision - 1,
    waitMs: 10_000,
  });
  expect(unchanged.revision).toBe(screen.revision);
  expect(
    await failure("terminals.screen", { terminalId: terminal.id, afterRevision: screen.revision, waitMs: 30_001 }),
  ).toBe("bad_request");
  await call("terminals.kill", { terminalId: terminal.id });
});

/** What the fake agent of thread `threadId` said last that holds `marker`, parsed as the JSON result of its call. */
async function agentSaid<T>(threadId: string, marker: string): Promise<T> {
  const said = (frame: ServerFrame): string | undefined => {
    if (frame.type !== "event" || frame.topic !== `thread/${threadId}`) return undefined;
    const text = JSON.stringify(frame.event);
    if (!text.includes('"message_end"') || !text.includes('"role":"assistant"') || !text.includes(marker)) {
      return undefined;
    }
    const event = frame.event as { event: { message: { content: readonly { text: string }[] } } };
    return event.event.message.content[0]?.text;
  };
  const frame = await socket.next(`thread ${threadId} to say ${marker}`, (frame) => said(frame) !== undefined);
  return JSON.parse(said(frame) ?? "null") as T;
}

function startCall(command: string): string {
  return `call terminals.start ${JSON.stringify({ workspaceId, command, cols: 80, rows: 24 })}`;
}

// spec: TRM-200, PRT-085
test("a cascade stop kills the terminals its tree's agents started, not the user's", async () => {
  const user = await start("sleep 100 # user");
  const parent = await call<{ id: string }>("threads.create", { workspace: { id: workspaceId } });
  await call("subscribe", { topic: `thread/${parent.id}` });
  await call("thread.prompt", { threadId: parent.id, text: startCall("sleep 100 # parent") });
  const parentTerminal = await agentSaid<TerminalInfo>(parent.id, "# parent");
  const spawn = { workspace: { id: workspaceId }, prompt: startCall("sleep 100 # child") };
  await call("thread.prompt", { threadId: parent.id, text: `call threads.create ${JSON.stringify(spawn)}` });
  const child = await agentSaid<{ id: string }>(parent.id, "createdBy");
  // The child may have answered before this subscription: then its snapshot holds the answer.
  const subscribed = await call<{
    state?: { transcript?: { message: { role: string; content: { text?: string }[] } }[] };
  }>("subscribe", { topic: `thread/${child.id}` });
  const answered = subscribed.state?.transcript
    ?.map(({ message }) => message)
    .find((message) => message.role === "assistant" && message.content[0]?.text?.includes("# child") === true);
  const childTerminal =
    answered === undefined
      ? await agentSaid<TerminalInfo>(child.id, "# child")
      : (JSON.parse(answered.content[0]?.text ?? "null") as TerminalInfo);
  for (const terminal of [user, parentTerminal, childTerminal]) {
    await follow(terminal.id);
  }

  expect(await call("thread.stop", { threadId: parent.id, cascade: true })).toEqual({
    threadIds: [parent.id, child.id],
  });

  await exited(parentTerminal.id);
  await exited(childTerminal.id);
  const screen = await call<TerminalScreen>("terminals.screen", { terminalId: user.id });
  expect(screen.status).toEqual({ state: "running" });
  await call("terminals.kill", { terminalId: user.id });
});

// spec: TRM-200
test("removing a workspace kills and forgets its terminals", async () => {
  const listed = resultOf(await socket.request("workspaces.list", {})) as {
    workspaces: { id: string; path: string }[];
  };
  const beta = listed.workspaces.find((workspace) => workspace.path.endsWith("/beta"))?.id ?? "";
  const terminal = await call<TerminalInfo>("terminals.start", {
    workspaceId: beta,
    command: "sleep 100",
    cols: 80,
    rows: 24,
  });
  await follow(terminal.id);

  await call("workspaces.remove", { workspaceId: beta });

  await exited(terminal.id);
  expect(await failure("terminals.screen", { terminalId: terminal.id })).toBe("not_found");
});

// spec: TRM-200
test("archiving a thread kills the terminals its agent started", async () => {
  const thread = await call<{ id: string }>("threads.create", { workspace: { id: workspaceId } });
  await call("subscribe", { topic: `thread/${thread.id}` });
  await call("thread.prompt", { threadId: thread.id, text: startCall("sleep 100 # archived") });
  const terminal = await agentSaid<TerminalInfo>(thread.id, "# archived");
  await follow(terminal.id);

  await call("threads.archive", { threadId: thread.id });

  await exited(terminal.id);
});

// spec: TRM-203
test("the login shell is the password database's, else $SHELL, else /bin/sh", () => {
  expect(loginShell(() => "/usr/bin/fish", { SHELL: "/nix/store/x-bash/bin/bash" })).toBe("/usr/bin/fish");
  expect(loginShell(() => "", { SHELL: "/bin/zsh" })).toBe("/bin/zsh");
  expect(
    loginShell(
      () => {
        throw new Error("no passwd entry");
      },
      { SHELL: "/bin/zsh" },
    ),
  ).toBe("/bin/zsh");
  expect(loginShell(() => null, {})).toBe("/bin/sh");
});

// spec: TRM-203
test("a terminal's $SHELL is the user's login shell, whatever the daemon's is", async () => {
  const terminal = await start(`printf 'shell=%s;' "$SHELL"`);
  await follow(terminal.id);
  await exited(terminal.id);
  expect(outputOf(terminal.id).toString()).toContain(`shell=${loginShell()};`);
});
