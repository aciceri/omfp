/**
 * L1: whether a window can hold a call (UI-188); whether the voice is behind the chat (UI-199); the panel's lines
 * (UI-534).
 */

import { describe, expect, test } from "bun:test";
import type { AgentMessage, ThreadState } from "@omfp/core";
import type { LiveThread } from "../../../src/live/types.ts";
import { IDLE, liveBehind, liveLines, livePanelView, liveSupport, NO_LIVE } from "../../../src/live/window/vm.ts";

describe("live support", () => {
  // spec: UI-188, UI-180
  test("WebRTC in a secure context, else why not", () => {
    const at = (secure: boolean, webrtc: boolean) => liveSupport({ secure, webrtc });
    // A browser on localhost or HTTPS, wherever the daemon runs.
    expect(at(true, true)).toBe("webrtc");
    // A browser on a LAN address.
    expect(at(false, true)).toBe("insecure");
    // A webview or browser without WebRTC.
    expect(at(true, false)).toBe("unsupported");
    expect(at(false, false)).toBe("unsupported");
  });
});

describe("the voice behind the chat", () => {
  const entry = (message: AgentMessage) => ({ message_id: null, message });
  const live: LiveThread = {
    session: { owner: { client: "omfp/web", window: 2 }, phase: "listening", transcript: [], context_end: 1 },
    error: null,
  };
  const transcript = (later: AgentMessage[]): ThreadState["transcript"] => [
    entry({ role: "user", content: "fix the login" }),
    ...later.map(entry),
  ];

  // spec: UI-199
  test("only a prompt typed after the session started puts the voice behind", () => {
    expect(liveBehind(live, transcript([]))).toBe(false);
    expect(
      liveBehind(live, transcript([{ role: "custom", customType: "live-delegation", content: "run the tests" }])),
    ).toBe(false);
    expect(liveBehind(live, transcript([{ role: "user", content: "a reminder", synthetic: true }]))).toBe(false);
    expect(liveBehind(live, transcript([{ role: "user", content: "and the logout?" }]))).toBe(true);
    expect(liveBehind(NO_LIVE, [])).toBe(false);
  });

  // spec: UI-1300
  test("ordinary prompts, spoken or typed, don't leave Claude behind the chat", () => {
    if (live.session === null) throw new Error("missing test session");
    const claude: LiveThread = { ...live, session: { ...live.session, backend: "claude" } };
    expect(liveBehind(claude, transcript([{ role: "user", content: "dictated request" }]))).toBe(false);
  });

  // spec: UI-199
  test("another window's session shows it too", () => {
    const view = livePanelView(
      "t1",
      live,
      transcript([{ role: "user", content: "and the logout?" }]),
      IDLE,
      7,
      undefined,
    );
    expect(view.kind === "elsewhere" && view.behind).toBe(true);
  });
});

// spec: UI-1308
test.each(["search", "delegation"] as const)("shows Claude %s independently of the call phase", (activity) => {
  const local = { kind: "running", threadId: "t1", speaking: true, connected: true, muted: false } as const;
  const session: NonNullable<LiveThread["session"]> = {
    owner: { client: "omfp/web", window: 2 },
    phase: "listening",
    transcript: [],
    context_end: 0,
  };
  const claude: LiveThread = { session: { ...session, backend: "claude", activity }, error: null };
  expect(livePanelView("t1", claude, [], local, 2, undefined)).toMatchObject({
    kind: "own",
    status: "speaking",
    activity,
  });
  expect(livePanelView("t1", claude, [], IDLE, 7, undefined)).toMatchObject({
    kind: "elsewhere",
    status: "listening",
    activity,
  });
  expect(livePanelView("t1", claude, [], { ...local, connected: false }, 2, undefined)).not.toHaveProperty("activity");
  const codex: LiveThread = { session: { ...session, phase: "working" }, error: null };
  expect(livePanelView("t1", codex, [], local, 2, undefined)).not.toHaveProperty("activity");
});

describe("the panel's lines", () => {
  const line = (role: "user" | "assistant", turn: number, text: string) => ({ role, turn, text, final: true });

  // spec: UI-534
  test("they start at the user's first line: the voice's unasked talk before it never shows", () => {
    expect(liveLines([line("assistant", 1, "Mm-hmm. I'm omfp's voice,")])).toEqual([]);
    expect(
      liveLines([line("assistant", 1, "Mm-hmm. I'm omfp's voice,"), line("user", 1, "Ciao, quanto fa due più due?")]),
    ).toEqual([{ role: "user", text: "Ciao, quanto fa due più due?" }]);
    expect(
      liveLines([
        line("assistant", 1, "Mm-hmm."),
        line("user", 1, "Ciao"),
        line("assistant", 2, "Fa quattro."),
        line("user", 2, "Grazie"),
      ]),
    ).toEqual([
      { role: "assistant", text: "Fa quattro." },
      { role: "user", text: "Grazie" },
    ]);
  });
});
