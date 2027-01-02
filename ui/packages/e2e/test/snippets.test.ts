/** Copying code with a finger in the built app. Every clipboard write stays in this disposable browser. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const LONG = `error: ${"a line far wider than a phone, ".repeat(4)}and its last word`;
const PROMPT = `this:\n\n\`\`\`sh\njust check\ngit push\n\`\`\`\n\nIt prints:\n\n\`\`\`\n${LONG}\nok\n\`\`\``;

// spec: UI-2198, UI-415
test(
  "320 CSS px: one tap copies a block of a reply, and a whole file from a card scrolled to its end",
  async () => {
    const notes = Array.from({ length: 60 }, (_, at) => `note ${at + 1}`).join("\n");
    const j = await start("snippets", { home: { "atlas/notes.txt": `${notes}\n` } });
    const { session } = j;
    const reply = "[data-testid=message][data-role=assistant]";
    await j.openThread("atlas", PROMPT);
    await j.element(`${reply} pre`, "ok");
    const read = await j.call<{ id: string }>("threads.create", {
      workspace: { id: await j.workspaceId("atlas") },
      prompt: "read notes.txt",
    });
    const touch = await phone(j, 320, { mobile: true });
    const copied = async (css: string) => {
      // The string offered to the clipboard during a real tap, without touching the host clipboard.
      await session.execute(`
        delete document.documentElement.dataset.clip;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          async writeText(value) {
            document.documentElement.dataset.clip = navigator.userActivation.isActive ? value : 'missing user gesture';
          }
        }});
      `);
      await touch.tap(css);
      await j.element(`${css}[data-copied]`);
      return j.until("clipboard value", "document.documentElement.dataset.clip");
    };
    /** Taps `css` once it has not moved for ten frames: a chat that loads and a card that opens push it along. */
    const tapOnce = async (css: string) => {
      await session.executeAsync(
        `
        const [element, done] = arguments;
        let [top, frames] = [NaN, 0];
        requestAnimationFrame(function look() {
          const now = element.getBoundingClientRect().top;
          frames = now === top ? frames + 1 : 0;
          top = now;
          if (frames === 10) done(true);
          else requestAnimationFrame(look);
        });
      `,
        [session.reference(await j.element(css))],
      );
      await touch.tap(css);
    };
    try {
      const shell = `${reply} pre[data-lang=sh] [data-testid=copy-code]`;
      const plain = `${reply} pre:not([data-lang]) [data-testid=copy-code]`;
      expect(await copied(shell)).toBe("just check\ngit push");
      expect(await copied(plain)).toBe(`${LONG}\nok`);
      expect(
        await session.execute(
          `
          return arguments[0].map((css) => {
            const button = document.querySelector(css);
            button.scrollIntoView({ block: 'center' });
            // The corners of 44 x 44 px inside the button's border.
            const { right, top } = button.getBoundingClientRect();
            return [[2, 2], [44, 2], [2, 44], [44, 44]].every(([x, y]) =>
              button.contains(document.elementFromPoint(right - x, top + y)));
          });
        `,
          [[shell, plain]],
        ),
      ).toEqual([true, true]);
      // A line wider than the block starts under the button; scrolled to its end, it is out from under it.
      expect(
        await session.execute(
          `
          const button = document.querySelector(arguments[0]);
          const code = button.closest('pre').querySelector('code');
          const line = document.createRange();
          line.setStart(code.firstChild, 0);
          line.setEnd(code.firstChild, arguments[1]);
          const under = () => line.getBoundingClientRect().right > button.getBoundingClientRect().left;
          const before = under();
          code.scrollLeft = code.scrollWidth;
          return [before, under(), document.documentElement.scrollWidth <= innerWidth];
        `,
          [plain, LONG.length],
        ),
      ).toEqual([true, false, true]);
      await j.screenshot("reply");

      await session.navigate("about:blank");
      await session.navigate(`${j.origin}/#thread=${read.id}`);
      await tapOnce("[data-testid=thread] [data-testid=steps] [data-opens][data-call]");
      await tapOnce("[data-testid=tool-more]");
      const card = "[data-testid=tool-card] .omfp-bounded[data-expanded=true]";
      await j.element(card, "note 60");
      expect(
        await session.execute(
          `
          const body = document.querySelector(arguments[0] + ' > .omfp-bounded__body');
          body.scrollTop = body.scrollHeight;
          const button = body.querySelector('[data-testid=copy-code]').getBoundingClientRect();
          const box = body.getBoundingClientRect();
          return [body.scrollTop > 0, button.top >= box.top && button.bottom <= box.bottom];
        `,
          [card],
        ),
      ).toEqual([true, true]);
      await j.screenshot("card");
      expect(await copied(`${card} [data-testid=copy-code]`)).toBe(notes);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
