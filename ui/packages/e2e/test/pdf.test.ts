// PDF files in the window's main tabs: tab panels stay mounted while another tab shows (UI-402), so a PDF shown
// again must load its document again rather than use the one destroyed when its tab was hidden, and keep its zoom and
// reading position (UI-1709, UI-400).

import { afterEach, expect, test } from "bun:test";
import type { Journey } from "../src/journey.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

/** A valid PDF of `pages` pages, each with one line of `label` in a standard font. */
function pdf(label: string, pages: number): string {
  const objects: string[] = [];
  const pageIds = Array.from({ length: pages }, (_, index) => 4 + index * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const [index, id] of pageIds.entries()) {
    const stream = `BT /F1 24 Tf 72 720 Td (${label} page ${index + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return body;
}

/** The shown tab panel's PDF of `path`, with a drawn page. */
const shown = (path: string) =>
  `[role=tabpanel]:not([hidden]) [data-testid=pdf-view][aria-label="PDF ${path}"] [data-testid=pdf-page][data-rendered=true]`;

/** Fails when the window shows an error of a widget or of the PDF viewer. */
async function noErrors(journey: Journey): Promise<void> {
  const text = (await journey.session.execute("return document.body.innerText;")) as string;
  const errors = await journey.texts("[data-testid=pdf-error], [data-testid=widget-error]");
  if (errors.length > 0 || text.includes("sendWithPromise")) {
    const shot = await journey.screenshot("pdf-error");
    throw new Error(`the window shows an error (${shot}): ${errors.join(" | ") || text.slice(0, 2000)}`);
  }
}

// spec: UI-1709, UI-400, UI-1713
test(
  "a PDF tab selected again after another PDF tab shows its pages, after rapid switches too",
  async () => {
    const journey = await start("pdf-tabs", {
      home: { "alpha/a.pdf": pdf("Alpha", 3), "alpha/b.pdf": pdf("Bravo", 2) },
    });
    await journey.openThread("alpha", "hi");
    await journey.command("open a.pdf");
    await journey.element(shown("a.pdf"));
    // A zoom and a reading position of its own, which it keeps across the switches.
    const viewer = '[role=tabpanel]:not([hidden]) [data-testid=pdf-view][aria-label="PDF a.pdf"]';
    await journey.click(`${viewer} [data-testid=pdf-zoom-in]`);
    const zoom = (await journey.texts(`${viewer} [data-testid=pdf-zoom]`))[0];
    await journey.session.execute("document.querySelector(arguments[0]).scrollTop = 900;", [
      `${viewer} [data-testid=pdf-pages]`,
    ]);
    await journey.until("a.pdf scrolled to page 2", `document.querySelector(args[0])?.textContent?.startsWith("2 /")`, [
      `${viewer} [data-testid=pdf-page-number]`,
    ]);
    await journey.command("open b.pdf");
    await journey.element(shown("b.pdf"));

    await journey.click("[data-testid=file-tab]", "a.pdf");
    await journey.element(shown("a.pdf"));
    await noErrors(journey);
    const kept = (await journey.session.execute(
      "return [document.querySelector(arguments[0] + ' [data-testid=pdf-zoom]').textContent, document.querySelector(arguments[0] + ' [data-testid=pdf-pages]').scrollTop];",
      [viewer],
    )) as [string, number];
    expect(kept).toEqual([zoom ?? "", 900]);
    await journey.screenshot("selected-again");

    // Zoomed, then hidden in the same task, before the browser's scroll event: the zoomed position is kept. The zoom
    // keeps the same point of the same page at the top, though the gaps between pages do not scale (UI-1713).
    const [zoomed, expected] = (await journey.session.executeAsync(
      `const [viewer, done] = arguments;
       const scroller = document.querySelector(viewer + ' [data-testid=pdf-pages]');
       const pages = [...scroller.querySelectorAll('[data-page]')];
       const index = pages.findLastIndex((page) => page.offsetTop <= scroller.scrollTop);
       const [into, height] = [scroller.scrollTop - pages[index].offsetTop, pages[index].offsetHeight];
       document.querySelector(viewer + ' [data-testid=pdf-zoom-in]').click();
       queueMicrotask(() => queueMicrotask(() => {
         const expected = pages[index].offsetTop + (into * pages[index].offsetHeight) / height;
         const top = scroller.scrollTop;
         [...document.querySelectorAll('[data-testid=file-tab]')].find((tab) => tab.textContent.includes('b.pdf')).click();
         done([top, expected]);
       }));`,
      [viewer],
    )) as [number, number];
    expect(zoomed).toBeGreaterThan(900);
    expect(Math.abs(zoomed - expected)).toBeLessThanOrEqual(1);
    await journey.element(shown("b.pdf"));
    await journey.click("[data-testid=file-tab]", "a.pdf");
    await journey.element(shown("a.pdf"));
    expect(
      await journey.session.execute("return document.querySelector(arguments[0]).scrollTop;", [
        `${viewer} [data-testid=pdf-pages]`,
      ]),
    ).toBe(zoomed);

    // Rapid switches: each click lands before the previous document finished loading.
    const tabs = (await journey.session.execute(
      "return [...document.querySelectorAll('[data-testid=file-tab]')].map((tab) => tab.textContent ?? '');",
    )) as string[];
    const a = tabs.findIndex((tab) => tab.includes("a.pdf"));
    const b = tabs.findIndex((tab) => tab.includes("b.pdf"));
    await journey.session.execute(
      `const tabs = [...document.querySelectorAll('[data-testid=file-tab]')];
       for (const index of arguments[0]) tabs[index].click();`,
      [[b, a, b, a, b, a, b, a, b]],
    );
    // And one per frame: each switch renders, runs its effects and starts a load before the next.
    await journey.session.executeAsync(
      `const [order, done] = arguments;
       const tabs = [...document.querySelectorAll('[data-testid=file-tab]')];
       const next = (index) => {
         if (index === order.length) return done(true);
         tabs[order[index]].click();
         requestAnimationFrame(() => next(index + 1));
       };
       next(0);`,
      [[a, b, a, b, a, b, a, b, a, b]],
    );
    await journey.element(shown("b.pdf"));
    await noErrors(journey);
    await journey.click("[data-testid=file-tab]", "a.pdf");
    await journey.element(shown("a.pdf"));
    await noErrors(journey);
  },
  JOURNEY_MS,
);
