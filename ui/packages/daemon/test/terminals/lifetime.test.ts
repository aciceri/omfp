// What terminals leave behind over a long run (fake hosts, own daemons): finished sessions nobody follows are
// forgotten beyond a bound, and a daemon stop ends every program with whatever it started, before it resolves.

import { afterEach, expect, test } from "bun:test";
import type { ServerFrame, TerminalEvent, TerminalInfo, TerminalScreen, TerminalState } from "@omfp/protocol";
import { FINISHED_KEPT } from "../../src/features/terminals.ts";
import {
  captureLiveProcess,
  isSameLiveProcess,
  type ProcessIdentity,
  processesStillLive,
} from "../fixtures/process-identity.ts";
import { RawSocket, removeDir, resultOf, type TestDaemon, testDaemon, within } from "../kernel/support.ts";

const daemons: TestDaemon[] = [];
const sockets: RawSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const daemon of daemons.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
});

async function started(): Promise<{ daemon: TestDaemon; socket: RawSocket; workspaceId: string }> {
  const daemon = await testDaemon();
  daemons.push(daemon);
  const socket = await RawSocket.ready(daemon.daemon);
  sockets.push(socket);
  const listed = resultOf(await socket.request("workspaces.list", {})) as { workspaces: { id: string }[] };
  return { daemon, socket, workspaceId: listed.workspaces[0]?.id ?? "" };
}

// spec: TRM-201
test("finished sessions nobody follows are forgotten beyond the newest ones; a followed one stays", async () => {
  const { socket, workspaceId } = await started();
  const start = async (command: string) =>
    resultOf(await socket.request("terminals.start", { workspaceId, command, cols: 80, rows: 24 })) as TerminalInfo;
  /** Waits until terminal `id` exited (or was forgotten already); `false` when it is forgotten. */
  const finished = async (id: string): Promise<boolean> => {
    let after: number | undefined;
    for (;;) {
      const response = await socket.request("terminals.screen", {
        terminalId: id,
        afterRevision: after,
        waitMs: 5_000,
      });
      if (!response.ok) return false;
      const screen = response.result as TerminalScreen;
      if (screen.status.state === "exited") return true;
      after = screen.revision;
    }
  };

  const followed = await start("true");
  resultOf(await socket.request("subscribe", { topic: `terminal/${followed.id}` }));
  await within("the followed terminal to exit", finished(followed.id));
  const others: TerminalInfo[] = [];
  for (let n = 0; n <= FINISHED_KEPT; n++) others.push(await start("true"));
  for (const other of others) await within("a terminal to exit", finished(other.id));

  const known = await Promise.all(
    others.map(async (other) => (await socket.request("terminals.screen", { terminalId: other.id })).ok),
  );
  // 1 followed + FINISHED_KEPT + 1 others finished: the oldest unfollowed ones beyond the bound are gone.
  expect(known.filter((kept) => !kept)).toHaveLength(2);
  expect((await socket.request("terminals.screen", { terminalId: followed.id })).ok).toBe(true);
});

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "a daemon stop ends each program's whole process group, a stubborn one too, before it resolves",
  async () => {
    const { daemon, socket, workspaceId } = await started();
    const children: ProcessIdentity[] = [];
    for (const command of [
      "sleep 100 & echo child=$!; wait",
      // Ignores SIGTERM and SIGHUP, as its child does: only SIGKILL ends them.
      "trap '' TERM HUP; sleep 100 & echo child=$!; wait",
    ]) {
      const terminal = resultOf(
        await socket.request("terminals.start", { workspaceId, command, cols: 80, rows: 24 }),
      ) as TerminalInfo;
      const subscribed = resultOf(await socket.request("subscribe", { topic: `terminal/${terminal.id}` })) as {
        state?: { scrollback: string[] };
      };
      const outputOf = () =>
        [
          ...(subscribed.state?.scrollback ?? []),
          ...socket.frames.flatMap((frame: ServerFrame) =>
            frame.type === "event" && frame.topic === `terminal/${terminal.id}`
              ? (frame.event as TerminalEvent).kind === "output"
                ? [(frame.event as Extract<TerminalEvent, { kind: "output" }>).data]
                : []
              : [],
          ),
        ]
          .map((chunk) => Buffer.from(chunk, "base64").toString())
          .join("");
      await socket.next("the child's pid", () => /child=\d+/.test(outputOf()));
      children.push(captureLiveProcess(Number(/child=(\d+)/.exec(outputOf())?.[1])));
    }

    socket.close();
    sockets.splice(0);
    daemons.splice(0);
    await daemon.stop();
    removeDir(daemon);

    expect(children.filter((identity) => isSameLiveProcess(identity))).toEqual([]);
  },
  10_000,
);

/** Starts a program that ignores SIGHUP and SIGTERM, as does the child it starts; answers its terminal and both pids. */
async function stubborn(socket: RawSocket, workspaceId: string): Promise<{ terminalId: string; pids: number[] }> {
  const command = "trap '' HUP TERM; sleep 100 & echo pids=$$,$!; wait";
  const terminal = resultOf(
    await socket.request("terminals.start", { workspaceId, command, cols: 80, rows: 24 }),
  ) as TerminalInfo;
  const subscribed = resultOf(await socket.request("subscribe", { topic: `terminal/${terminal.id}` })) as {
    state?: { scrollback: string[] };
  };
  const outputOf = () =>
    [
      ...(subscribed.state?.scrollback ?? []),
      ...socket.frames.flatMap((frame: ServerFrame) =>
        frame.type === "event" &&
        frame.topic === `terminal/${terminal.id}` &&
        (frame.event as TerminalEvent).kind === "output"
          ? [(frame.event as Extract<TerminalEvent, { kind: "output" }>).data]
          : [],
      ),
    ]
      .map((chunk) => Buffer.from(chunk, "base64").toString())
      .join("");
  await socket.next("the pids", () => /pids=\d+,\d+/.test(outputOf()));
  const [, shell, child] = /pids=(\d+),(\d+)/.exec(outputOf()) ?? [];
  return { terminalId: terminal.id, pids: [Number(shell), Number(child)] };
}

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "removing a workspace ends a program that ignores the hang-up, after the grace period",
  async () => {
    const { socket, workspaceId } = await started();
    const { pids } = await stubborn(socket, workspaceId);
    const processes = pids.map((pid) => captureLiveProcess(pid));

    resultOf(await socket.request("workspaces.remove", { workspaceId }));

    expect(await processesStillLive(processes)).toEqual([]);
  },
);

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "terminals.kill ends a running program that ignores the hang-up, after daemon.terminalHangUpGraceMs",
  async () => {
    const { socket, workspaceId } = await started();
    resultOf(await socket.request("settings.set", { daemon: { terminalHangUpGraceMs: 100 } }));
    const { terminalId, pids } = await stubborn(socket, workspaceId);
    const processes = pids.map((pid) => captureLiveProcess(pid));
    // Repeated kills are hang-ups too, escalated once.
    resultOf(await socket.request("terminals.kill", { terminalId }));
    resultOf(await socket.request("terminals.kill", { terminalId }));

    expect(await processesStillLive(processes)).toEqual([]);
  },
);

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "a daemon stop right after a workspace's removal still ends its stubborn programs",
  async () => {
    const { daemon, socket, workspaceId } = await started();
    const { pids } = await stubborn(socket, workspaceId);
    const processes = pids.map((pid) => captureLiveProcess(pid));
    resultOf(await socket.request("workspaces.remove", { workspaceId }));

    socket.close();
    sockets.splice(0);
    daemons.splice(0);
    await daemon.stop();
    removeDir(daemon);

    expect(processes.filter((identity) => isSameLiveProcess(identity))).toEqual([]);
  },
  10_000,
);

/** Starts a program that leaves a child ignoring SIGHUP and SIGTERM behind and exits; answers the child's pid once the
 * session finished. */
async function leftBehind(socket: RawSocket, workspaceId: string): Promise<{ terminal: TerminalInfo; child: number }> {
  const command = "trap '' HUP TERM; sleep 100 </dev/null >/dev/null 2>&1 & echo child=$!; exit 0";
  const terminal = resultOf(
    await socket.request("terminals.start", { workspaceId, command, cols: 80, rows: 24 }),
  ) as TerminalInfo;
  // The program may finish before the subscription: its snapshot then holds the output and the exit.
  const subscribed = resultOf(await socket.request("subscribe", { topic: `terminal/${terminal.id}` })) as {
    state?: TerminalState;
  };
  const events = () => [
    ...(subscribed.state?.scrollback ?? []).map((data): TerminalEvent => ({ kind: "output", data })),
    ...(subscribed.state?.terminal.status.state === "exited" ? [{ kind: "exited", endedAt: 0 } as TerminalEvent] : []),
    ...socket.frames.flatMap((frame: ServerFrame) =>
      frame.type === "event" && frame.topic === `terminal/${terminal.id}` ? [frame.event as TerminalEvent] : [],
    ),
  ];
  await socket.next("the session to finish", () => events().some((event) => event.kind === "exited"));
  const output = events()
    .flatMap((event) => (event.kind === "output" ? [Buffer.from(event.data, "base64").toString()] : []))
    .join("");
  return { terminal, child: Number(/child=(\d+)/.exec(output)?.[1]) };
}

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "terminals.kill on a finished session kills what its program left running",
  async () => {
    const { socket, workspaceId } = await started();
    const { terminal, child } = await leftBehind(socket, workspaceId);
    const identity = captureLiveProcess(child);

    resultOf(await socket.request("terminals.kill", { terminalId: terminal.id }));

    expect(await processesStillLive([identity])).toEqual([]);
  },
);

// spec: TRM-200
// spec-platform: linux
test.skipIf(process.platform !== "linux")(
  "a daemon stop kills what a finished session's program left running",
  async () => {
    const { daemon, socket, workspaceId } = await started();
    const { child } = await leftBehind(socket, workspaceId);
    const identity = captureLiveProcess(child);

    socket.close();
    sockets.splice(0);
    daemons.splice(0);
    await daemon.stop();
    removeDir(daemon);

    expect(isSameLiveProcess(identity)).toBe(false);
  },
  10_000,
);
