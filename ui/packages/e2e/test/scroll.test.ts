/** Scrolling back up in an active chat keeps the reading position as history measures and new messages arrive (UI-042). */
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@omfp/protocol";
import { Cdp } from "../../browser/src/cdp.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

function longPrompt(turn: number): string {
  return Array.from(
    { length: 16 },
    (_, line) => `Turn ${turn} paragraph ${line + 1}: keeping the scrolled reading position steady while chat grows.`,
  ).join("\n\n");
}

/** Sends `prompt` on `threadId` (or waits for its initial turn) and resolves once the thread settles. */
async function sendAndSettle(url: string, token: string, threadId: string, prompt?: string): Promise<void> {
  const socket = new WebSocket(url);
  const answers = new Map<
    string,
    (frame: { ok: boolean; result?: unknown; error?: { message: string } | undefined }) => void
  >();
  let settledResolve: (() => void) | undefined;
  const settled = new Promise<void>((resolve) => {
    settledResolve = resolve;
  });
  const expectingNewSettle = prompt !== undefined;
  socket.onmessage = (event: MessageEvent<unknown>) => {
    const frame = JSON.parse(String(event.data)) as {
      type: string;
      id?: string;
      ok?: boolean;
      result?: { state?: { settled?: boolean } };
      error?: { message: string };
      event?: { kind?: string; event?: { type?: string } };
    };
    if (frame.type === "response" && frame.id !== undefined) {
      answers.get(frame.id)?.({ ok: frame.ok === true, result: frame.result, error: frame.error });
    } else if (frame.type === "event" && frame.event?.kind === "pi" && frame.event.event?.type === "agent_settled") {
      settledResolve?.();
    }
  };
  const opened = Promise.withResolvers<void>();
  socket.onopen = () => opened.resolve();
  socket.onclose = () => opened.reject(new Error("daemon closed the socket"));
  await opened.promise;
  let seq = 0;
  const req = (method: string, params: unknown) => {
    const id = `r${++seq}`;
    const { promise, resolve } = Promise.withResolvers<{
      ok: boolean;
      result?: unknown;
      error?: { message: string } | undefined;
    }>();
    answers.set(id, resolve);
    socket.send(JSON.stringify({ type: "request", id, method, params }));
    return promise;
  };
  try {
    const hello = await req("system.hello", { token, protocol: PROTOCOL_VERSION, client: "scroll-e2e" });
    if (!hello.ok) throw new Error(hello.error?.message ?? "hello failed");
    const sub = await req("subscribe", { topic: `thread/${threadId}` });
    if (!sub.ok) throw new Error(sub.error?.message ?? "subscribe failed");
    const initial = (sub.result as { state?: { settled?: boolean } } | undefined)?.state?.settled === true;
    if (!expectingNewSettle && initial) return;
    if (prompt !== undefined) {
      const sent = await req("thread.prompt", { threadId, text: prompt });
      if (!sent.ok) throw new Error(sent.error?.message ?? "prompt failed");
    }
    await settled;
  } finally {
    socket.close();
  }
}

// spec: UI-042
test(
  "scrolling back up in an active chat stays put across thread switches, unmeasured history and new replies",
  async () => {
    const j = await start("scroll", { folders: ["alpha"], size: { width: 1280, height: 800 } });
    await j.connected();
    const workspaceId = await j.workspaceId("alpha");
    const { url, token } = j.daemon;
    const threadA = await j.call<{ id: string }>("threads.create", {
      workspace: { id: workspaceId },
      prompt: longPrompt(0),
    });
    const threadB = await j.call<{ id: string }>("threads.create", {
      workspace: { id: workspaceId },
      prompt: "other thread",
    });
    await sendAndSettle(url, token, threadA.id);
    await sendAndSettle(url, token, threadB.id);
    for (let i = 1; i <= 10; i++) {
      await sendAndSettle(url, token, threadA.id, longPrompt(i));
    }
    for (let i = 0; i < 6; i++) {
      await sendAndSettle(url, token, threadA.id, `short ${i}`);
    }

    await j.click(`[data-testid=thread-row][data-thread-id="${threadA.id}"]`);
    await j.element(`[data-testid=transcript][data-thread-id="${threadA.id}"][data-pinned=true]`);
    await j.element("[data-testid=message]", "you said short 5");
    const measuredBottom = `(() => {
      const el = document.querySelector('[data-testid=transcript]');
      if (!el || el.scrollHeight <= el.clientHeight + 500 || el.scrollHeight - el.scrollTop - el.clientHeight > 2)
        return false;
      // A late measurement above the viewport changes scrollTop even when the visible message stays still.
      const rows = [...el.querySelectorAll('[data-testid=transcript-item]')];
      return rows.length > 0 && rows.every((row, i) => {
        const next = rows[i + 1];
        return !next || Math.abs(row.getBoundingClientRect().bottom - next.getBoundingClientRect().top) <= 1;
      });
    })()`;
    await j.until("transcript scrolled to bottom with the rendered rows measured", measuredBottom);

    // 1. Slow 1 px upward scroll steps without a wheel event unpin cleanly and resist new replies.
    const slowTop = (await j.session.execute(`
      const el = document.querySelector('[data-testid=transcript]');
      for (let i = 0; i < 40; i++) {
        el.scrollTop = el.scrollTop - 1;
        el.dispatchEvent(new Event('scroll'));
      }
      return Math.round(el.scrollTop);
    `)) as number;
    await j.element(`[data-testid=transcript][data-thread-id="${threadA.id}"][data-pinned=false]`);
    await sendAndSettle(url, token, threadA.id, "after slow scroll");
    await j.until(
      "scrollHeight grew after slow scroll reply",
      `(() => { const el = document.querySelector('[data-testid=transcript]'); return el && el.scrollHeight - el.scrollTop - el.clientHeight > 100; })()`,
    );
    const afterSlow = (await j.session.execute(`
      const el = document.querySelector('[data-testid=transcript]');
      return { top: Math.round(el.scrollTop), pinned: el.dataset.pinned };
    `)) as { top: number; pinned: string };
    expect(afterSlow).toEqual({ top: slowTop, pinned: "false" });

    // 2. Jump to bottom, switch away and back (must keep only measured sizes), then wheel up through unmeasured tall rows.
    await j.click("[data-testid=jump-to-bottom]");
    await j.element(`[data-testid=transcript][data-thread-id="${threadA.id}"][data-pinned=true]`);
    await j.click(`[data-testid=thread-row][data-thread-id="${threadB.id}"]`);
    await j.element(`[data-testid=transcript][data-thread-id="${threadB.id}"]`);
    await j.click(`[data-testid=thread-row][data-thread-id="${threadA.id}"]`);
    await j.element(`[data-testid=transcript][data-thread-id="${threadA.id}"][data-pinned=true]`);
    await j.until("returned thread settled at bottom with its rendered rows measured", measuredBottom);

    const [port, path] = readFileSync(join(j.dir, "profile", "DevToolsActivePort"), "utf8").split("\n");
    if (!port || !path) throw new Error("Chromium did not publish its DevTools endpoint");
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
    try {
      const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>(
        "Target.getTargets",
      );
      const current = await j.session.activeTarget();
      const target = targetInfos.find(({ type, targetId }) => type === "page" && targetId === current);
      if (!target) throw new Error("No matching Chromium target");
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      const point = (await j.session.execute(`
        const r = document.querySelector('[data-testid=transcript]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      `)) as { x: number; y: number };

      for (let step = 0; step < 5; step++) {
        const before = (await j.session.execute(`
          const el = document.querySelector('[data-testid=transcript]');
          const rect = el.getBoundingClientRect();
          const vis = [...el.querySelectorAll('[data-testid=transcript-item]')].find((item) => {
            const box = item.getBoundingClientRect();
            return box.top >= rect.top + 8 && box.top < rect.bottom - 40;
          });
          return { key: vis?.dataset.key ?? null, top: vis ? vis.getBoundingClientRect().top - rect.top : null };
        `)) as { key: string | null; top: number | null };
        await cdp.send(
          "Input.dispatchMouseEvent",
          { type: "mouseWheel", x: point.x, y: point.y, deltaX: 0, deltaY: -120 },
          sessionId,
        );
        await j.until(
          `wheel step ${step} moved anchor smoothly`,
          `(() => {
            const el = document.querySelector('[data-testid=transcript]');
            const rect = el?.getBoundingClientRect();
            const vis = args[0] ? el?.querySelector('[data-key="' + args[0] + '"]') : null;
            if (!rect || !vis) return false;
            return Math.abs((vis.getBoundingClientRect().top - rect.top) - (args[1] + 120)) <= 2;
          })()`,
          [before.key, before.top],
        );
      }

      // 3. While scrolled up in the middle of the chat, new replies arrive below without moving the visible row.
      const anchor = (await j.session.execute(`
        const el = document.querySelector('[data-testid=transcript]');
        const rect = el.getBoundingClientRect();
        const vis = [...el.querySelectorAll('[data-testid=transcript-item]')].find((item) => {
          const box = item.getBoundingClientRect();
          return box.top >= rect.top + 8 && box.top < rect.bottom - 40;
        });
        return {
          key: vis?.dataset.key ?? null,
          top: vis ? vis.getBoundingClientRect().top - rect.top : null,
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          pinned: el.dataset.pinned,
        };
      `)) as { key: string | null; top: number | null; scrollTop: number; scrollHeight: number; pinned: string };
      expect(anchor.pinned).toBe("false");
      expect(anchor.key).not.toBeNull();

      await sendAndSettle(url, token, threadA.id, longPrompt(20));
      await sendAndSettle(url, token, threadA.id, longPrompt(21));
      await j.until(
        "new replies grew transcript below viewport",
        `(() => { const el = document.querySelector('[data-testid=transcript]'); return el && el.scrollHeight > args[0] + 400; })()`,
        [anchor.scrollHeight],
      );

      const after = (await j.session.execute(
        `
        const el = document.querySelector('[data-testid=transcript]');
        const rect = el.getBoundingClientRect();
        const vis = el.querySelector('[data-key="' + arguments[0] + '"]');
        return {
          found: Boolean(vis),
          top: vis ? vis.getBoundingClientRect().top - rect.top : null,
          scrollTop: el.scrollTop,
          pinned: el.dataset.pinned,
        };
      `,
        [anchor.key],
      )) as { found: boolean; top: number | null; scrollTop: number; pinned: string };
      expect(after.found).toBe(true);
      expect(after.pinned).toBe("false");
      expect(Math.abs((after.top ?? 0) - (anchor.top ?? 0))).toBeLessThanOrEqual(1);
      expect(Math.abs(after.scrollTop - anchor.scrollTop)).toBeLessThanOrEqual(1);
    } finally {
      cdp.close();
    }
  },
  JOURNEY_MS,
);

function variedMobilePrompt(turn: number): string {
  if (turn % 3 === 0) return `short check ${turn}`;
  if (turn % 3 === 1) {
    return [
      `Turn ${turn} analysis`,
      "",
      ...Array.from(
        { length: 10 },
        (_, i) =>
          `Paragraph ${turn}.${i + 1}: scrolling up on a phone must preserve reading position without jitter as unmeasured turns measure above.`,
      ),
      "",
      "```ts",
      ...Array.from({ length: 8 }, (_, i) => `export const line_${turn}_${i} = ${i};`),
      "```",
    ].join("\n");
  }
  return Array.from(
    { length: 5 },
    (_, i) => `Medium turn ${turn} item ${i + 1}: checking narrow mobile wrapping.`,
  ).join("\n\n");
}

// spec: UI-042
test(
  "touch scrolling up on a phone resists near-bottom wobble, avoids jitter across unmeasured history and holds position through new replies",
  async () => {
    const j = await start("scroll-mobile", { folders: ["alpha"], size: { width: 900, height: 900 } });
    await j.connected();
    const workspaceId = await j.workspaceId("alpha");
    const { url, token } = j.daemon;
    const thread = await j.call<{ id: string }>("threads.create", {
      workspace: { id: workspaceId },
      prompt: variedMobilePrompt(0),
    });
    await sendAndSettle(url, token, thread.id);
    for (let i = 1; i <= 15; i++) {
      await sendAndSettle(url, token, thread.id, variedMobilePrompt(i));
    }

    const [port, path] = readFileSync(join(j.dir, "profile", "DevToolsActivePort"), "utf8").split("\n");
    if (!port || !path) throw new Error("Chromium did not publish its DevTools endpoint");
    const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
    try {
      const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>(
        "Target.getTargets",
      );
      const current = await j.session.activeTarget();
      const target = targetInfos.find(({ type, targetId }) => type === "page" && targetId === current);
      if (!target) throw new Error("No matching Chromium target");
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      });
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
        sessionId,
      );
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true }, sessionId);
      await j.element("[data-testid=app][data-layout=mobile]");

      // Open the thread from the mobile Threads tab so the transcript mounts fresh at 390 px width.
      await j.click("button", "Threads");
      await j.click(`[data-testid=thread-row][data-thread-id="${thread.id}"]`);
      await j.element(`[data-testid=transcript][data-thread-id="${thread.id}"][data-pinned=true]`);
      await j.until(
        "mobile transcript settled at bottom",
        `(() => {
          const el = document.querySelector('[data-testid=transcript]');
          return Boolean(el && el.scrollHeight > 6000 && el.scrollHeight - el.scrollTop - el.clientHeight <= 2);
        })()`,
      );

      const point = (await j.session.execute(`
        const r = document.querySelector('[data-testid=transcript]').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.45) };
      `)) as { x: number; y: number };

      const touchDrag = async (startY: number, steps: readonly number[]) => {
        await cdp.send(
          "Input.dispatchTouchEvent",
          { type: "touchStart", touchPoints: [{ x: point.x, y: startY, id: 1 }] },
          sessionId,
        );
        for (const y of steps) {
          await cdp.send(
            "Input.dispatchTouchEvent",
            { type: "touchMove", touchPoints: [{ x: point.x, y, id: 1 }] },
            sessionId,
          );
          await Bun.sleep(16);
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
      };

      // 1. Small upward scroll near bottom (within 32 px threshold) + 4 px thumb-lift wobble back must stay unpinned
      //    and hold position when a new reply arrives.
      await touchDrag(point.y, [point.y + 10, point.y + 20, point.y + 26, point.y + 22]);
      await Bun.sleep(120);
      const afterWobble = (await j.session.execute(`
        const el = document.querySelector('[data-testid=transcript]');
        const rect = el.getBoundingClientRect();
        const vis = [...el.querySelectorAll('[data-testid=transcript-item]')].find((item) => {
          const box = item.getBoundingClientRect();
          return box.top >= rect.top + 8 && box.top < rect.bottom - 40;
        });
        return {
          pinned: el.dataset.pinned,
          key: vis?.dataset.key ?? null,
          top: vis ? vis.getBoundingClientRect().top - rect.top : null,
          scrollHeight: el.scrollHeight,
        };
      `)) as { pinned: string; key: string | null; top: number | null; scrollHeight: number };
      expect(afterWobble.pinned).toBe("false");
      expect(afterWobble.key).not.toBeNull();

      await sendAndSettle(url, token, thread.id, variedMobilePrompt(16));
      await j.until(
        "new reply grew mobile transcript",
        `(() => { const el = document.querySelector('[data-testid=transcript]'); return el && el.scrollHeight > args[0] + 100; })()`,
        [afterWobble.scrollHeight],
      );
      const heldAfterReply = (await j.session.execute(
        `
        const el = document.querySelector('[data-testid=transcript]');
        const rect = el.getBoundingClientRect();
        const vis = el.querySelector('[data-key="' + arguments[0] + '"]');
        return { pinned: el.dataset.pinned, top: vis ? vis.getBoundingClientRect().top - rect.top : null };
      `,
        [afterWobble.key],
      )) as { pinned: string; top: number | null };
      expect(heldAfterReply.pinned).toBe("false");
      expect(Math.abs((heldAfterReply.top ?? 0) - (afterWobble.top ?? 0))).toBeLessThanOrEqual(2);

      // 2. Continuous touch drags UP through unmeasured tall turns: monitor every rAF frame for backward reversals,
      //    inter-item spread jitter, negative translateY, or hitting scrollTop = 0 mid-chat.
      await j.session.execute(`
        window.__scrollProbe = { running: true, reversals: 0, maxRev: 0, spreads: 0, maxSpread: 0, negTr: 0, hitTopMid: 0, prev: null };
        const step = () => {
          const p = window.__scrollProbe;
          if (!p.running) return;
          const el = document.querySelector('[data-testid=transcript]');
          if (el) {
            const rect = el.getBoundingClientRect();
            const map = new Map();
            let minIdx = Infinity;
            for (const item of el.querySelectorAll('[data-testid=transcript-item]')) {
              const idx = Number(item.dataset.index);
              if (idx < minIdx) minIdx = idx;
              const m = /translateY\\((-?[\\d.]+)px\\)/.exec(item.style.transform);
              if (m && Number(m[1]) < -1) p.negTr++;
              const box = item.getBoundingClientRect();
              if (box.bottom > rect.top && box.top < rect.bottom) {
                map.set(item.dataset.key, box.top - rect.top);
              }
            }
            if (el.scrollTop <= 1 && minIdx > 0) p.hitTopMid++;
            if (p.prev) {
              const deltas = [];
              for (const [k, top] of map) {
                if (p.prev.has(k)) deltas.push(top - p.prev.get(k));
              }
              if (deltas.length >= 2) {
                deltas.sort((a, b) => a - b);
                const med = deltas[Math.floor(deltas.length / 2)];
                const spread = deltas[deltas.length - 1] - deltas[0];
                if (med < -3) { p.reversals++; p.maxRev = Math.max(p.maxRev, -med); }
                if (spread > 3) { p.spreads++; p.maxSpread = Math.max(p.maxSpread, spread); }
              }
            }
            p.prev = map;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      `);

      for (let d = 0; d < 8; d++) {
        await touchDrag(220, [260, 310, 370, 440, 520, 590]);
        await Bun.sleep(60);
      }
      await Bun.sleep(250);

      const probe = (await j.session.execute(`
        window.__scrollProbe.running = false;
        const el = document.querySelector('[data-testid=transcript]');
        const { reversals, maxRev, spreads, maxSpread, negTr, hitTopMid } = window.__scrollProbe;
        return { reversals, maxRev, spreads, maxSpread, negTr, hitTopMid, pinned: el.dataset.pinned };
      `)) as {
        reversals: number;
        maxRev: number;
        spreads: number;
        maxSpread: number;
        negTr: number;
        hitTopMid: number;
        pinned: string;
      };
      expect(probe).toEqual({
        reversals: 0,
        maxRev: 0,
        spreads: 0,
        maxSpread: 0,
        negTr: 0,
        hitTopMid: 0,
        pinned: "false",
      });
    } finally {
      cdp.close();
    }
  },
  JOURNEY_MS,
);
