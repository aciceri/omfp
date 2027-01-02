/** Copying code and pasting it with a finger in the built app. The clipboard stays in this disposable browser. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const LONG = `error: ${"a line far wider than a phone, ".repeat(4)}and its last word`;
const PROMPT = `this:\n\n\`\`\`sh\njust check\ngit push\n\`\`\`\n\nIt prints:\n\n\`\`\`\n${LONG}\nok\n\`\`\``;

// spec: UI-2198, UI-2199, UI-415
test(
  "320 CSS px: one tap copies a block of a reply, one more makes it the message; a scrolled card copies its whole file",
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
      // What a real tap writes to the clipboard, and reads back, without touching the host's.
      await session.execute(`
        const root = document.documentElement;
        const tapped = (value) => navigator.userActivation.isActive ? value : 'missing user gesture';
        delete root.dataset.clip;
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          async writeText(value) { root.dataset.clip = tapped(value); },
          async readText() { return tapped(root.dataset.clip); },
          async read() {
            const type = 'text/plain';
            return [new ClipboardItem({ [type]: new Blob([await this.readText()], { type }) })];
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
      // A line wider than the block scrolls beside the button, never under it.
      expect(
        await session.execute(
          `
          const button = document.querySelector(arguments[0]);
          const code = button.closest('pre').querySelector('code');
          const beside = code.getBoundingClientRect().right - button.getBoundingClientRect().left < 1;
          return [code.scrollWidth > code.clientWidth, beside, document.documentElement.scrollWidth <= innerWidth];
        `,
          [plain],
        ),
      ).toEqual([true, true, true]);
      await j.screenshot("reply");

      // The on-screen keyboard stays down, or up when the box has the focus.
      const box = "[data-testid=composer-input]";
      const paste = "[data-testid=paste]";
      for (const focused of [false, true]) {
        if (focused) await touch.tap(box);
        await touch.tap(paste);
        await j.gone(paste);
        expect(
          await session.execute(
            "const box = document.querySelector(arguments[0]); return [box.value, box === document.activeElement];",
            [box],
          ),
        ).toEqual([`${LONG}\nok`, focused]);
        await touch.tap("[data-testid=send]");
      }
      // A large text becomes a chip instead, which grows with its text once that is opened.
      await session.execute("document.documentElement.dataset.clip = arguments[0];", [notes]);
      await touch.tap(paste);
      await touch.tap("[data-testid=paste-toggle]");
      await j.element("[data-testid=paste-text]");
      expect(
        await session.execute(
          `
          const [chip, opened, box] = arguments[0].map((css) => document.querySelector(css).getBoundingClientRect());
          return [chip.bottom >= opened.bottom, box.top >= opened.bottom];
        `,
          [["[data-testid=paste-chip]", "[data-testid=paste-text]", box]],
        ),
      ).toEqual([true, true]);
      await j.screenshot("chip");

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
          const code = body.querySelector('code').getBoundingClientRect();
          const box = body.getBoundingClientRect();
          const inView = button.top >= box.top && button.bottom <= box.bottom;
          return [body.scrollTop > 0, inView, code.right - button.left < 1];
        `,
          [card],
        ),
      ).toEqual([true, true, true]);
      await j.screenshot("card");
      expect(await copied(`${card} [data-testid=copy-code]`)).toBe(notes);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
