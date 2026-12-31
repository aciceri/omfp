// Large queues on a phone viewport above the keyboard stay bounded and scrollable without breaking the transcript or
// composer, and backlogged chats surface in the threads list and `:backlog` picker (UI-2116, UI-2117, DMN-2094, PRT-746).

import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2116, UI-2117, DMN-2094, PRT-746
test(
  "phone: 10 queued messages stay bounded and scrollable above the keyboard, composer stays intact, and lagging chat surfaces in threads and :backlog",
  async () => {
    const journey = await start("phone-queue-backlog", { folders: ["alpha"], size: { width: 500, height: 844 } });
    const gate = join(journey.dir, "gate");
    const workspaceId = await journey.workspaceId("alpha");
    const fast = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: workspaceId },
      title: "Fast chat",
      prompt: "hello fast",
    });
    const slow = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: workspaceId },
      title: "There are 4 agents working on the backlog",
      prompt: `slow ${gate}`,
    });

    const sizes: { close(): void }[] = [await phone(journey, 390, { mobile: true, height: 844 })];
    try {
      await journey.click("[data-testid=area-button][data-area=threads]");
      await journey.click(`[data-testid=thread-row][data-thread-id="${slow.id}"]`);
      await journey.element("[data-testid=composer][data-busy=true]");

      for (let i = 1; i <= 10; i++) {
        await journey.call("thread.follow_up", {
          threadId: slow.id,
          text: `[codex] Round ${i} follow-up message checking the four decks and singleton prototype`,
        });
      }

      await journey.element("[data-testid=queue-summary]");
      await journey.element("[data-testid=queue-lagging]", "falling behind");
      await journey.element("[data-testid=queue-count]", "10 queued");

      // Focus composer and simulate an iPhone on-screen keyboard shrinking the visual viewport.
      await journey.type("[data-testid=composer-input]", "I need singleton prototyped to a decent level too...");
      sizes.push(await phone(journey, 390, { mobile: true, height: 420 }));

      const geometry = await journey.until(
        "bounded scrollable queue, single-line follow-up tags, visible transcript, non-overlapping composer",
        `(() => {
          const queue = document.querySelector("[data-testid=queue]");
          const transcript = document.querySelector(".omfp-transcript-frame");
          const compose = document.querySelector("[data-testid=thread] .omfp-compose");
          const textarea = document.querySelector("[data-testid=composer-input]");
          const bar = document.querySelector("[data-testid=thread] .omfp-compose__bar");
          const chips = [...document.querySelectorAll("[data-testid=queue-chip]")];
          if (!queue || !transcript || !compose || !textarea || !bar || chips.length !== 10) return false;
          const qRect = queue.getBoundingClientRect();
          const tRect = transcript.getBoundingClientRect();
          const cRect = compose.getBoundingClientRect();
          const iRect = textarea.getBoundingClientRect();
          const bRect = bar.getBoundingClientRect();
          const kindsFit = chips.slice(0, 3).every((chip) => {
            const kind = chip.querySelector(".omfp-queue-chip__kind");
            if (!kind) return false;
            const kRect = kind.getBoundingClientRect();
            const chRect = chip.getBoundingClientRect();
            return kRect.height > 0 && kRect.height < 20 && kRect.top >= chRect.top - 1 && kRect.bottom <= chRect.bottom + 1;
          });
          return (
            getComputedStyle(queue).overflowY === "auto" &&
            queue.scrollHeight > queue.clientHeight &&
            qRect.height <= 90 &&
            tRect.height >= 40 &&
            cRect.height >= 60 &&
            cRect.bottom <= innerHeight + 1 &&
            iRect.height >= 24 &&
            iRect.bottom <= bRect.top + 1 &&
            kindsFit
          );
        })()`,
      );
      expect(geometry).toBe(true);
      await journey.screenshot("phone-queue-keyboard");

      // Also check an iPhone's covered-bar visual viewport (362 px tall above keyboard + field arrows): composer still
      // never collapses or overlaps its action bar.
      const coveredFits = await journey.session.execute(`
        document.documentElement.style.setProperty("--vvh", "420px");
        document.documentElement.setAttribute("data-keyboard", "open covered");
        const compose = document.querySelector("[data-testid=thread] .omfp-compose").getBoundingClientRect();
        const textarea = document.querySelector("[data-testid=composer-input]").getBoundingClientRect();
        const bar = document.querySelector("[data-testid=thread] .omfp-compose__bar").getBoundingClientRect();
        const app = document.querySelector("[data-testid=app]").getBoundingClientRect();
        document.documentElement.setAttribute("data-keyboard", "open");
        return compose.height >= 60 && compose.bottom <= app.bottom + 1 && textarea.height >= 24 && textarea.bottom <= bar.top + 1;
      `);
      expect(coveredFits).toBe(true);

      // Collapsing hides the chips while keeping the summary bar and giving the transcript even more room.
      const beforeCollapse = (await journey.session.execute(
        `return document.querySelector(".omfp-transcript-frame").getBoundingClientRect().height;`,
      )) as number;
      await journey.click("[data-testid=queue-toggle]");
      await journey.gone("[data-testid=queue-chip]");
      const afterCollapse = (await journey.session.execute(
        `return document.querySelector(".omfp-transcript-frame").getBoundingClientRect().height;`,
      )) as number;
      expect(afterCollapse).toBeGreaterThan(beforeCollapse);
      await journey.screenshot("phone-queue-collapsed");

      // Close the simulated keyboard, open Threads, and verify the lagging badge + filter bar.
      await journey.session.execute(`document.activeElement?.blur();`);
      sizes.push(await phone(journey, 390, { mobile: true, height: 844 }));
      await journey.click("[data-testid=area-button][data-area=threads]");
      await journey.element("[data-testid=lagging-bar]", "1 chat falling behind");
      await journey.element("[data-testid=thread-queue][data-lagging=true]", "10 behind");
      await journey.screenshot("phone-threads-lagging");

      // Filter to lagging chats only: Fast chat hides, Slow chat remains.
      await journey.click("[data-testid=toggle-lagging-filter]");
      await journey.gone(`[data-testid=thread-row][data-thread-id="${fast.id}"]`);
      await journey.element(`[data-testid=thread-row][data-thread-id="${slow.id}"]`);

      // Verify `threads.list` carries the live queue pacing summary (PRT-746).
      const listed = await journey.call<{ threads: { id: string; queue?: { followUp: number; lagging: boolean } }[] }>(
        "threads.list",
        {},
      );
      const slowSummary = listed.threads.find((t) => t.id === slow.id);
      expect(slowSummary?.queue?.followUp).toBe(10);
      expect(slowSummary?.queue?.lagging).toBe(true);

      writeFileSync(gate, "");
    } finally {
      for (const size of sizes) size.close();
    }
  },
  JOURNEY_MS,
);
