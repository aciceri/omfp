/** L4: the kit's PDF viewer over a fake pdf.js (UI-543..UI-546, UI-1709, UI-1710, UI-1713), its zoom steps and its page indicator. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, Component, type ReactNode } from "react";
import { PdfView, type PdfViewLabels } from "../src/index.ts";
import { outputRatio, pageAt } from "../src/pdf.tsx";
import { fitScale, zoomIn, zoomLabel, zoomOut } from "../src/zoom.ts";
import { findRule, KIT_SRC, parseCss } from "./support/css.ts";
import { fakePdfjs, nearObserver } from "./support/pdfjs.ts";

const LABELS: PdfViewLabels = {
  loading: "Loading the PDF…",
  failed: (error) => `Cannot show this PDF: ${error}`,
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fitWidth: "Fit width",
  page: (page, pages) => `${page} / ${pages}`,
  pageLabel: (page) => `Page ${page}`,
  toolbar: "Zoom and pages",
  pages: "Pages",
};

/** A US Letter page, 612 × 792 points: 816 × 1056 CSS pixels at 100%. */
const LETTER = { pages: 3, width: 612, height: 792 };

/** Shows what its children threw (`caught`) instead of unmounting the whole tree. */
class Caught extends Component<{ children: ReactNode }, { error: string | undefined }> {
  override state = { error: undefined as string | undefined };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    return this.state.error === undefined ? this.props.children : <p data-testid="caught">{this.state.error}</p>;
  }
}

/** Two `PdfView`s as kept tab panels (UI-402 keeps them in `<Activity>`), `shown` the visible one. */
function keptTabs(shown: "a" | "b"): ReactNode {
  return (
    <Caught>
      <Activity mode={shown === "a" ? "visible" : "hidden"}>
        <PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />
      </Activity>
      <Activity mode={shown === "b" ? "visible" : "hidden"}>
        <PdfView url="/b.pdf" labels={LABELS} data-testid="pdf-b" />
      </Activity>
    </Caught>
  );
}

/**
 * Lays the scroller out as a browser would, which happy-dom does not: `width` × `height`, its pages one under the
 * other with `gap` between them and `padding` around them (neither scales), its offset clamped to them.
 */
function layOut(
  scroller: HTMLElement,
  box: {
    width: number;
    height: number;
    gap?: number;
    padding?: number;
    dpr?: number;
    border?: number;
    drift?: number;
  },
) {
  const [gap, padding] = [box.gap ?? 0, box.padding ?? 0];
  // `dpr`: as Chromium on a screen of that device pixel ratio: heights laid out in 1/64 px, boxes measured by
  // `getBoundingClientRect`, offsets in device pixels, `offsetTop` and `scrollHeight` in whole CSS pixels; else all
  // exact, and nothing measured (as happy-dom).
  const dpr = box.dpr;
  // Offsets go through single precision before they snap to device pixels, as in Chromium.
  const device =
    dpr === undefined ? (value: number) => value : (value: number) => Math.round(Math.fround(value) * dpr) / dpr;
  // `border`: the scroller's top border as drawn (fractional on fractional ratios); `clientTop` rounds it.
  const border = box.border ?? 0;
  if (border > 0) {
    scroller.style.borderTopWidth = `${border}px`;
    Object.defineProperty(scroller, "clientTop", { configurable: true, value: Math.round(border) });
  }
  const whole = dpr === undefined ? (value: number) => value : Math.round;
  const unit = dpr === undefined ? (value: number) => value : (value: number) => Math.floor(value * 64) / 64;
  scroller.style.rowGap = `${gap}px`;
  scroller.style.paddingTop = `${padding}px`;
  let [width, height, offset] = [box.width, box.height, 0];
  const pages = [...scroller.querySelectorAll<HTMLElement>("[data-page]")];
  const heights = () => pages.map((page) => unit(Number.parseFloat(page.style.blockSize)));
  const topOf = (index: number) =>
    padding +
    heights()
      .slice(0, index)
      .reduce((sum, pageHeight) => sum + pageHeight + gap, 0);
  const rect = (top: number, height: number) => ({ top, height }) as DOMRect;
  for (const [index, page] of pages.entries()) {
    Object.defineProperty(page, "offsetTop", { configurable: true, get: () => whole(topOf(index)) });
    if (dpr !== undefined) {
      Object.defineProperty(page, "getBoundingClientRect", {
        configurable: true,
        value: () => rect(border + topOf(index) - offset, heights()[index] ?? 0),
      });
    }
  }
  if (dpr !== undefined) {
    Object.defineProperty(scroller, "getBoundingClientRect", { configurable: true, value: () => rect(0, height) });
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: dpr });
  }
  Object.defineProperties(scroller, {
    clientWidth: { configurable: true, get: () => width },
    clientHeight: { configurable: true, get: () => height },
    scrollHeight: { configurable: true, get: () => whole(topOf(pages.length) - gap + padding) },
    scrollTop: {
      configurable: true,
      get: () => offset,
      set: (next: number) => {
        // `drift`: lands that far below where it is asked to, short of the ends (rounding far down a document).
        const end = topOf(pages.length) - gap + padding - height;
        const drifted = next > 0 && next < end - 1 ? next + (box.drift ?? 0) : next;
        offset = device(Math.max(0, Math.min(drifted, end)));
      },
    },
  });
  return {
    topOf,
    /** A new size, which clamps the offset to the new reach, as a browser does at once. */
    resize(nextWidth: number, nextHeight: number) {
      [width, height] = [nextWidth, nextHeight];
      offset = device(Math.max(0, Math.min(offset, topOf(pages.length) - gap + padding - height)));
    },
    /** What a browser does to a scroller it stops showing. */
    forget() {
      offset = 0;
    },
  };
}

/** How many pages of the viewer `id` are drawn. */
function drawn(id: string): number {
  return within(screen.getByTestId(id))
    .queryAllByTestId("pdf-page")
    .filter((page) => page.dataset.rendered === "true").length;
}

/** A `ResizeObserver` whose callbacks run when `resized` says so (happy-dom's never run). */
const resizes = {
  callbacks: new Set<() => void>(),
  Observer: class {
    readonly #callback: () => void;

    constructor(callback: () => void) {
      this.#callback = callback;
    }

    observe(): void {
      resizes.callbacks.add(this.#callback);
    }

    unobserve(): void {}

    disconnect(): void {
      resizes.callbacks.delete(this.#callback);
    }
  },
  /** Every observer sees a new size. */
  resized(): void {
    act(() => {
      for (const callback of resizes.callbacks) {
        callback();
      }
    });
  },
};

const happyDomResizeObserver = globalThis.ResizeObserver;
const happyDomPixelRatio = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");

const happyDomObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  fakePdfjs.reset();
  globalThis.IntersectionObserver = nearObserver.Observer as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = happyDomResizeObserver;
  resizes.callbacks.clear();
  // What `layOut` set for a screen's device pixel ratio: happy-dom's own again, for the test files that follow.
  if (happyDomPixelRatio === undefined) {
    delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  } else {
    Object.defineProperty(window, "devicePixelRatio", happyDomPixelRatio);
  }
  globalThis.IntersectionObserver = happyDomObserver;
});

function pageSizes(): string[] {
  return screen.getAllByTestId("pdf-page").map((page) => `${page.style.inlineSize} × ${page.style.blockSize}`);
}

describe("PdfView", () => {
  // spec: UI-543
  test("loads the document by URL with pdf.js's files from /pdfjs/, then lays out every page and draws those near the view", async () => {
    fakePdfjs.documents.set("/files/k/w1/doc.pdf?v=1", LETTER);
    render(<PdfView url="/files/k/w1/doc.pdf?v=1" labels={LABELS} aria-label="PDF doc.pdf" />);
    expect(screen.getByTestId("pdf-view").textContent).toBe("Loading the PDF…");
    await waitFor(() => expect(screen.getAllByTestId("pdf-page").length).toBe(3));

    expect(fakePdfjs.worker.workerSrc).toBe("/pdfjs/pdf.worker.min.mjs");
    expect(fakePdfjs.loads).toEqual([
      {
        url: "/files/k/w1/doc.pdf?v=1",
        cMapUrl: "/pdfjs/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/pdfjs/standard_fonts/",
        wasmUrl: "/pdfjs/wasm/",
        iccUrl: "/pdfjs/iccs/",
      },
    ]);
    // happy-dom lays nothing out: the viewer is 0 px wide, so fitting the width gives 100%.
    expect(pageSizes()).toEqual(["816px × 1056px", "816px × 1056px", "816px × 1056px"]);
    expect(screen.getAllByTestId("pdf-page").map((page) => page.getAttribute("aria-label"))).toEqual([
      "Page 1",
      "Page 2",
      "Page 3",
    ]);
    await waitFor(() =>
      expect(screen.getAllByTestId("pdf-page").map((page) => page.dataset.rendered)).toEqual(["true", "true", "true"]),
    );
    expect(fakePdfjs.renders.map(({ page, canvasWidth }) => [page, canvasWidth])).toEqual([
      [1, 816],
      [2, 816],
      [3, 816],
    ]);

    // A page leaving the rendering distance gives its canvas's memory back.
    const second = screen.getAllByTestId("pdf-page")[1];
    if (second === undefined) throw new Error("no second page");
    act(() => nearObserver.far(second));
    expect(second.dataset.rendered).toBe("false");
    expect(second.querySelector("canvas")?.width).toBe(0);

    cleanup();
    expect(fakePdfjs.destroyed).toEqual(["/files/k/w1/doc.pdf?v=1"]);
  });

  // spec: UI-543
  test("a document pdf.js cannot read says why; a new URL loads again", async () => {
    fakePdfjs.documents.set("/bad.pdf", "Invalid PDF structure.");
    const { rerender } = render(<PdfView url="/bad.pdf" labels={LABELS} />);
    expect((await screen.findByTestId("pdf-error")).textContent).toBe("Cannot show this PDF: Invalid PDF structure.");
    fakePdfjs.documents.set("/good.pdf", { ...LETTER, pages: 1 });
    rerender(<PdfView url="/good.pdf" labels={LABELS} />);
    await waitFor(() => expect(screen.getAllByTestId("pdf-page").length).toBe(1));
    expect(screen.queryAllByTestId("pdf-error").length).toBe(0);
  });

  // spec: UI-1709, UI-400
  test("hidden and shown again (a kept tab panel), it loads its document again, keeping its zoom and position", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 2 });
    const user = userEvent.setup();
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    scroller.scrollTop = 400;
    scroller.scrollLeft = 40;
    fireEvent.scroll(scroller);
    // Zooming moves the position, and the tab hides before any scroll event says so.
    await user.click(a.getByTestId("pdf-zoom-in"));
    const zoom = a.getByTestId("pdf-zoom").textContent;
    expect(zoom).not.toBe("100%");
    const top = scroller.scrollTop;
    expect(top).toBeGreaterThan(400);

    rerender(keptTabs("b"));
    await waitFor(() => expect(drawn("pdf-b")).toBe(2));
    // Hiding destroyed A's document; a browser may also forget the position of a scroller it does not show.
    expect(fakePdfjs.destroyed).toContain("/a.pdf");
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    fakePdfjs.holding.add(1);
    rerender(keptTabs("a"));
    // Shown again, the pages keep their layout, zoom and position while a new document loads and draws them.
    expect(a.queryAllByTestId("pdf-page").length).toBe(3);
    expect(a.getByTestId("pdf-zoom").textContent).toBe(zoom);
    expect([scroller.scrollTop, scroller.scrollLeft]).toEqual([top, 40]);
    await waitFor(() => expect(fakePdfjs.held.length).toBe(1));
    expect(a.getByTestId("pdf-loading").textContent).toBe("Loading the PDF…");
    expect(drawn("pdf-a")).toBe(0);
    fakePdfjs.holding.clear();
    await act(async () => fakePdfjs.release());
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    expect(a.queryAllByTestId("pdf-loading").length).toBe(0);
    expect(screen.queryAllByTestId("caught").map((error) => error.textContent)).toEqual([]);
    expect(fakePdfjs.loads.filter((load) => load.url === "/a.pdf").length).toBe(2);

    // Rapid switches, each before the previous load finished, end on the last tab's pages.
    for (const shown of ["b", "a", "b", "a", "b"] as const) {
      rerender(keptTabs(shown));
    }
    await waitFor(() => expect(drawn("pdf-b")).toBe(2));
    for (const shown of ["a", "b", "a"] as const) {
      await act(async () => rerender(keptTabs(shown)));
    }
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    expect(screen.queryAllByTestId("caught").map((error) => error.textContent)).toEqual([]);
    expect(screen.queryAllByTestId("pdf-error").length).toBe(0);
  });

  // spec: UI-543, UI-1710
  test("a page that cannot be read says why; one whose document was destroyed meanwhile does not", async () => {
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, broken: { 2: "Bad XRef entry." } });
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    fakePdfjs.holding.add(3);
    const { rerender } = render(keptTabs("a"));
    const a = within(screen.getByTestId("pdf-a"));
    await waitFor(() =>
      expect(a.queryAllByTestId("pdf-error").map((error) => error.textContent)).toEqual([
        "Cannot show this PDF: Bad XRef entry.",
      ]),
    );
    const pages = a.getAllByTestId("pdf-page");
    expect(within(pages[1] as HTMLElement).queryAllByTestId("pdf-error").length).toBe(1);
    expect(pages.map((page) => page.dataset.rendered)).toEqual(["true", "false", "false"]);

    // Page 3 still loading when its tab hides: its document is destroyed and the load fails, which nobody sees.
    await waitFor(() => expect(fakePdfjs.held.length).toBe(1));
    rerender(keptTabs("b"));
    fakePdfjs.holding.clear();
    await act(async () => fakePdfjs.release());
    rerender(keptTabs("a"));
    await waitFor(() =>
      expect(a.getAllByTestId("pdf-page").map((page) => page.dataset.rendered)).toEqual(["true", "false", "true"]),
    );
    expect(a.queryAllByTestId("pdf-error").map((error) => error.textContent)).toEqual([
      "Cannot show this PDF: Bad XRef entry.",
    ]);
  });

  // spec: UI-543, UI-1710
  test("a first page that cannot be read leaves the others readable", async () => {
    fakePdfjs.documents.set("/doc.pdf", { ...LETTER, pages: 2, broken: { 1: "Bad XRef entry." } });
    render(<PdfView url="/doc.pdf" labels={LABELS} />);
    await waitFor(() =>
      expect(screen.getAllByTestId("pdf-page").map((page) => page.dataset.rendered)).toEqual(["false", "true"]),
    );
    const [first] = screen.getAllByTestId("pdf-page");
    expect(within(first as HTMLElement).getByTestId("pdf-error").textContent).toBe(
      "Cannot show this PDF: Bad XRef entry.",
    );
    expect(screen.getAllByTestId("pdf-error").length).toBe(1);
    cleanup();

    // Without any page, the document itself cannot be shown.
    fakePdfjs.documents.set("/empty.pdf", { ...LETTER, pages: 0 });
    render(<PdfView url="/empty.pdf" labels={LABELS} />);
    expect((await screen.findByTestId("pdf-error")).textContent).toBe("Cannot show this PDF: Invalid page request.");
    expect(screen.queryAllByTestId("pdf-page").length).toBe(0);
  });

  // spec: UI-1709, UI-400
  test("a zoom in the same update as the hiding keeps the zoomed position", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    scroller.scrollTop = 400;
    scroller.scrollLeft = 40;
    fireEvent.scroll(scroller);
    act(() => {
      fireEvent.click(a.getByTestId("pdf-zoom-in"));
      rerender(keptTabs("b"));
    });
    // The browser forgets the hidden scroller's position.
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("125%");
    expect([scroller.scrollTop, scroller.scrollLeft]).toEqual([500, 40]);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));

    // Zooming out shrinks the pages, and a browser clamps the offset to the smaller layout: the kept one is scaled.
    layOut(scroller, { width: 816, height: 600 });
    act(() => fireEvent.click(a.getByTestId("pdf-fit")));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    scroller.scrollTop = 2300;
    fireEvent.scroll(scroller);
    act(() => {
      fireEvent.click(a.getByTestId("pdf-zoom-out"));
      rerender(keptTabs("b"));
    });
    scroller.scrollTop = 0;
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("75%");
    expect(scroller.scrollTop).toBe(1725);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    expect(scroller.scrollTop).toBe(1725);
  });

  // spec: UI-1709, UI-400
  test("a fitted PDF whose viewer was resized while hidden keeps its position at the new width's scale", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600 });
    // Shown again, it measures the 816 px: Letter pages fit at 100%.
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    scroller.scrollTop = 2400;
    fireEvent.scroll(scroller);

    rerender(keptTabs("b"));
    // Wider while hidden, and the browser forgot where the hidden scroller was.
    layout.resize(1224, 900);
    layout.forget();
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("150%");
    expect(scroller.scrollTop).toBe(3600);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    expect(scroller.scrollTop).toBe(3600);
  });

  // spec: UI-543, UI-1710
  test("a page that cannot be drawn says why; a drawing cancelled by hiding does not", async () => {
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, undrawable: { 2: "Inconsistent generation in XRef." } });
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    fakePdfjs.drawing.add(3);
    const { rerender } = render(keptTabs("a"));
    const a = within(screen.getByTestId("pdf-a"));
    await waitFor(() =>
      expect(a.queryAllByTestId("pdf-error").map((error) => error.textContent)).toEqual([
        "Cannot show this PDF: Inconsistent generation in XRef.",
      ]),
    );
    const pages = a.getAllByTestId("pdf-page");
    expect(within(pages[1] as HTMLElement).queryAllByTestId("pdf-error").length).toBe(1);
    expect(pages.map((page) => page.dataset.rendered)).toEqual(["true", "false", "false"]);
    // Page 3 still drawing when its tab hides: the drawing is cancelled, which nobody sees.
    rerender(keptTabs("b"));
    fakePdfjs.drawing.clear();
    await waitFor(() => expect(drawn("pdf-b")).toBe(1));
    rerender(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(2));
    expect(a.getAllByTestId("pdf-page").map((page) => page.dataset.rendered)).toEqual(["true", "false", "true"]);
    expect(a.queryAllByTestId("pdf-error").length).toBe(1);
  });

  // spec: UI-1713, UI-544, UI-1709
  test("zooming and resizing, shown or hidden, keep the same point of the same page at the top, gaps aside", async () => {
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, pages: 40 });
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const user = userEvent.setup();
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(within(screen.getByTestId("pdf-a")).getAllByTestId("pdf-page").length).toBe(40));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 408, height: 600, gap: 12, padding: 12 });
    // Shown again, it measures the 408 px: Letter pages fit at 50%.
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("50%");
    /** The page at the top (1-based) and how far into it, as the scroller is now. */
    const where = () => {
      const index = Array.from({ length: 40 }, (_, page) => layout.topOf(page)).findLastIndex(
        (top) => top <= scroller.scrollTop,
      );
      return [index + 1, scroller.scrollTop - layout.topOf(index)];
    };

    // 200 px into page 31 at 50%: 400 px into it at 100% after a resize while hidden, though 30 gaps lie above.
    scroller.scrollTop = layout.topOf(30) + 200;
    fireEvent.scroll(scroller);
    rerender(keptTabs("b"));
    layout.resize(816, 600);
    layout.forget();
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    expect(where()).toEqual([31, 400]);

    // Zoomed in while shown, then back to fit at a narrower width while hidden: the same point again.
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("125%");
    expect(where()).toEqual([31, 500]);
    await user.click(a.getByTestId("pdf-fit"));
    expect(where()).toEqual([31, 400]);
    rerender(keptTabs("b"));
    layout.resize(408, 600);
    layout.forget();
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("50%");
    expect(where()).toEqual([31, 200]);

    // In the gap below a page, the depth into the gap does not scale.
    scroller.scrollTop = layout.topOf(11) - 6;
    fireEvent.scroll(scroller);
    expect(where()).toEqual([11, 528 + 6]);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("75%");
    expect(where()).toEqual([11, 792 + 6]);
  });

  // spec: UI-1713
  test("a fitted PDF resized pixel by pixel keeps its point, though the browser rounds each offset", async () => {
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, pages: 40 });
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(within(screen.getByTestId("pdf-a")).getAllByTestId("pdf-page").length).toBe(40));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12, dpr: 1 });
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    scroller.scrollTop = layout.topOf(23) + 200;
    fireEvent.scroll(scroller);
    // Each step measured as the panel shows again, then the scroll event of the viewer's own scrolling.
    for (let width = 817; width <= 916; width += 1) {
      rerender(keptTabs("b"));
      layout.resize(width, 600);
      rerender(keptTabs("a"));
      fireEvent.scroll(scroller);
    }
    const into = scroller.scrollTop - layout.topOf(23);
    expect(Math.abs(into - (200 * 916) / 816)).toBeLessThanOrEqual(1);
  });

  // spec: UI-1713
  test("far down a long document, an offset rounded more than half a pixel off is not taken for clamping", async () => {
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, pages: 40 });
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(within(screen.getByTestId("pdf-a")).getAllByTestId("pdf-page").length).toBe(40));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    // A browser rounding offsets through single precision far down: up to a pixel off, here 0.75 px.
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12, drift: 0.75 });
    scroller.scrollTop = layout.topOf(29) + 200;
    fireEvent.scroll(scroller);
    const into = scroller.scrollTop - layout.topOf(29);
    // Zoomed: rounded, not clamped, so the scroll event that follows keeps the exact point...
    await user.click(a.getByTestId("pdf-zoom-in"));
    fireEvent.scroll(scroller);
    // ...and zooming on starts from it, not from where the browser rounded it.
    await user.click(a.getByTestId("pdf-zoom-in"));
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("200%");
    expect(scroller.scrollTop - layout.topOf(29)).toBe(into * 2 + 0.75);
  });

  // spec: UI-1713
  test("on a screen of 1.5 device pixels per pixel, the border drawn 2/3 px wide does not shift the point", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 204, height: 300, gap: 12, padding: 12, dpr: 1.5, border: 2 / 3 });
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("25%");
    scroller.scrollTop = layout.topOf(1) + 50;
    fireEvent.scroll(scroller);
    const into = scroller.scrollTop - layout.topOf(1);
    rerender(keptTabs("b"));
    layout.resize(1224, 300);
    layout.forget();
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("150%");
    expect(Math.abs(scroller.scrollTop - layout.topOf(1) - into * 6)).toBeLessThanOrEqual(0.5 / 1.5 + 1e-6);
  });

  // spec: UI-1713
  test("pages above that load at another size move the point, and the next zoom starts from where it shows", async () => {
    // Pages 2 and 3 are half as high, which the viewer learns only once they load: until then they are as page 1.
    const half = { width: 612, height: 396 };
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, pages: 10, sizes: { 2: half, 3: half } });
    fakePdfjs.holding.add(2);
    fakePdfjs.holding.add(3);
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(fakePdfjs.held.length).toBe(2));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12 });
    const where = () => {
      const index = Array.from({ length: 10 }, (_, page) => layout.topOf(page)).findLastIndex(
        (top) => top <= scroller.scrollTop,
      );
      return [index + 1, scroller.scrollTop - layout.topOf(index)];
    };
    scroller.scrollTop = layout.topOf(4) + 200;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(where()).toEqual([5, 150]);
    // Pages 2 and 3 load: what is shown moves down the document, without a scroll event.
    fakePdfjs.holding.clear();
    await act(async () => fakePdfjs.release());
    const [page = 0, into = 0] = where();
    expect(page).toBe(6);
    // Zoomed in: from what is shown, not from page 5 where the viewer last put it.
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(where()).toEqual([page, (into * 100) / 75]);
  });

  // spec: UI-1713
  test("a point in the gap below a page keeps its depth through many fits to another width", async () => {
    fakePdfjs.documents.set("/a.pdf", { pages: 10, width: 595, height: 842 });
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(10));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    // An A4 page is 793.33 px wide at 100%: these widths fit it at 25% and at 400%.
    const [narrow, wide] = [(595 * 96) / 72 / 4, ((595 * 96) / 72) * 4];
    const layout = layOut(scroller, { width: narrow, height: 300, gap: 12, padding: 12, dpr: 2 });
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("25%");
    // 6.5 px above page 6, in the gap below page 5 (A4 pages are laid out a fraction of a pixel off at most scales).
    scroller.scrollTop = layout.topOf(5) - 6.5;
    fireEvent.scroll(scroller);
    for (let trip = 0; trip < 20; trip += 1) {
      for (const width of [wide, narrow]) {
        rerender(keptTabs("b"));
        layout.resize(width, 300);
        rerender(keptTabs("a"));
        fireEvent.scroll(scroller);
      }
    }
    expect(a.getByTestId("pdf-zoom").textContent).toBe("25%");
    // Off by the last device pixel's rounding only.
    expect(Math.abs(layout.topOf(5) - scroller.scrollTop - 6.5)).toBeLessThanOrEqual(0.25);
  });

  // spec: UI-1713
  test("a visible resize that clamps the offset at the end first keeps the point the new fit scales", async () => {
    globalThis.ResizeObserver = resizes.Observer as unknown as typeof ResizeObserver;
    fakePdfjs.documents.set("/a.pdf", LETTER);
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12 });
    resizes.resized();
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    scroller.scrollTop = 2400;
    fireEvent.scroll(scroller);
    // Wider and taller: the browser clamps the offset to the old scale's shorter reach before the viewer hears of it.
    layout.resize(1224, 900);
    expect(scroller.scrollTop).toBe(2316);
    resizes.resized();
    expect(a.getByTestId("pdf-zoom").textContent).toBe("150%");
    expect(scroller.scrollTop - layout.topOf(2)).toBe((2400 - 2148) * 1.5);
  });

  // spec: UI-1713
  test("the page at the top loading shorter moves the point to the next page, and zooms follow it there", async () => {
    // Page 2 is half as high, which the viewer learns only once it loads.
    fakePdfjs.documents.set("/a.pdf", { ...LETTER, pages: 5, sizes: { 2: { width: 612, height: 396 } } });
    fakePdfjs.holding.add(2);
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(fakePdfjs.held.length).toBe(1));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12 });
    const where = () => {
      const index = Array.from({ length: 5 }, (_, page) => layout.topOf(page)).findLastIndex(
        (top) => top <= scroller.scrollTop,
      );
      return [index + 1, scroller.scrollTop - layout.topOf(index)];
    };
    scroller.scrollTop = layout.topOf(1) + 700;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(where()).toEqual([2, 875]);
    // Page 2 loads at 660 px: its top stays, the offset too, which is now 203 px into page 3.
    fakePdfjs.holding.clear();
    await act(async () => fakePdfjs.release());
    expect(where()).toEqual([3, 203]);
    await user.click(a.getByTestId("pdf-zoom-in"));
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("200%");
    const [page = 0, into = 0] = where();
    expect(page).toBe(3);
    expect(into).toBeCloseTo((203 * 200) / 125, 6);
  });

  // spec: UI-1713
  test("a position in the padding above the first page stays where it is on any scale", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const user = userEvent.setup();
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12 });
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    // Laid out at the top, it stays at the top: zoomed out, and resized while hidden.
    expect(scroller.scrollTop).toBe(0);
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(scroller.scrollTop).toBe(0);
    // Inside the padding, the offset itself does not scale.
    scroller.scrollTop = 5;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(scroller.scrollTop).toBe(5);
    await user.click(a.getByTestId("pdf-fit"));
    rerender(keptTabs("b"));
    layout.resize(1224, 900);
    layout.forget();
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("150%");
    expect(scroller.scrollTop).toBe(5);
  });

  // spec: UI-1713
  test("a zoom clamped at the end of the pages starts the next zoom from where the scroller really is", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 900, gap: 12, padding: 12 });
    const where = () => {
      const index = [0, 1, 2].findLastIndex((page) => layout.topOf(page) <= scroller.scrollTop);
      return [index + 1, scroller.scrollTop - layout.topOf(index)];
    };
    // At the end at 100%; zoomed out, the pages are too short for the same point: the scroller stops at their end.
    scroller.scrollTop = 1_000_000;
    fireEvent.scroll(scroller);
    expect(where()).toEqual([3, 168]);
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(where()).toEqual([2, 708]);
    // Zoomed back in, before any scroll event: from page 2, as shown, not from the point it could not reach.
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(where()).toEqual([2, 944]);

    // Clamped by less than a pixel is clamped too, not rounded: 470 px down at 50%, 241 at 25% is past the end (240).
    layout.resize(816, 600);
    await user.click(a.getByTestId("pdf-zoom-out"));
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("50%");
    scroller.scrollTop = 470;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(scroller.scrollTop).toBe(240);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(scroller.scrollTop).toBe(468);
  });

  // spec: UI-1713
  test("on a screen of half pixels, fractional page tops keep the exact point across a big zoom", async () => {
    fakePdfjs.documents.set("/a.pdf", { pages: 3, width: 612, height: 793.5 });
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 300, gap: 12, padding: 12, dpr: 2 });
    for (let click = 0; click < 3; click += 1) {
      await user.click(a.getByTestId("pdf-zoom-out"));
    }
    expect(a.getByTestId("pdf-zoom").textContent).toBe("25%");
    // Page 2 starts at a half pixel, which `offsetTop` rounds.
    expect(layout.topOf(1) % 1).toBe(0.5);
    scroller.scrollTop = layout.topOf(1) + 50;
    fireEvent.scroll(scroller);
    for (let click = 0; click < 8; click += 1) {
      await user.click(a.getByTestId("pdf-zoom-in"));
    }
    expect(a.getByTestId("pdf-zoom").textContent).toBe("400%");
    expect(scroller.scrollTop - layout.topOf(1)).toBe(800);

    // Clamped by half a CSS pixel, one device pixel: clamped, not rounded. 472 px down at 50%, 242 at 25% is past
    // the end (241.5); back at 50%, from there.
    layout.resize(816, 600);
    await user.click(a.getByTestId("pdf-fit"));
    await user.click(a.getByTestId("pdf-zoom-out"));
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("50%");
    scroller.scrollTop = 472;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-out"));
    expect(scroller.scrollTop).toBe(241.5);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(scroller.scrollTop).toBe(471);
  });

  // spec: UI-1713
  test("in a long document, pages laid out a fraction of a pixel off their size keep the exact point", async () => {
    fakePdfjs.documents.set("/a.pdf", { pages: 200, width: 595, height: 842 });
    const user = userEvent.setup();
    render(<PdfView url="/a.pdf" labels={LABELS} data-testid="pdf-a" />);
    await waitFor(() => expect(within(screen.getByTestId("pdf-a")).getAllByTestId("pdf-page").length).toBe(200));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12, dpr: 2 });
    for (let click = 0; click < 3; click += 1) {
      await user.click(a.getByTestId("pdf-zoom-out"));
    }
    expect(a.getByTestId("pdf-zoom").textContent).toBe("25%");
    // An A4 page at 25% is asked 280.67 px high, laid out 280.66: 1.5 px less over the 149 pages above page 150.
    scroller.scrollTop = layout.topOf(149) + 50;
    fireEvent.scroll(scroller);
    // About 50 px into page 150, as the device pixels round it.
    const into = scroller.scrollTop - layout.topOf(149);
    for (let click = 0; click < 8; click += 1) {
      await user.click(a.getByTestId("pdf-zoom-in"));
    }
    expect(Math.abs(scroller.scrollTop - layout.topOf(149) - into * 16)).toBeLessThanOrEqual(0.5);
  });

  // spec: UI-1713
  test("scrolling only sideways after a zoom is kept by the next zoom and when shown again", async () => {
    fakePdfjs.documents.set("/a.pdf", LETTER);
    fakePdfjs.documents.set("/b.pdf", { ...LETTER, pages: 1 });
    const user = userEvent.setup();
    const { rerender } = render(keptTabs("a"));
    await waitFor(() => expect(drawn("pdf-a")).toBe(3));
    const a = within(screen.getByTestId("pdf-a"));
    const scroller = a.getByTestId("pdf-pages");
    const layout = layOut(scroller, { width: 816, height: 600, gap: 12, padding: 12 });
    scroller.scrollTop = layout.topOf(1) + 100;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-in"));
    const top = scroller.scrollTop;
    // Sideways only: the offset down is still the one the zoom put it at.
    scroller.scrollLeft = 120;
    fireEvent.scroll(scroller);
    expect(scroller.scrollTop).toBe(top);
    rerender(keptTabs("b"));
    layout.forget();
    scroller.scrollLeft = 0;
    rerender(keptTabs("a"));
    expect([scroller.scrollTop, scroller.scrollLeft]).toEqual([top, 120]);
    scroller.scrollLeft = 160;
    fireEvent.scroll(scroller);
    await user.click(a.getByTestId("pdf-zoom-in"));
    expect(scroller.scrollLeft).toBe(160);
  });

  // spec: UI-544
  test("zoom out and in by steps, fit width again; pages and their drawing follow the scale", async () => {
    fakePdfjs.documents.set("/doc.pdf", { ...LETTER, pages: 1 });
    const user = userEvent.setup();
    render(<PdfView url="/doc.pdf" labels={LABELS} />);
    const zoom = await screen.findByTestId("pdf-zoom");
    const fit = screen.getByTestId("pdf-fit");
    expect([zoom.textContent, fit.getAttribute("aria-pressed")]).toEqual(["100%", "true"]);

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect([zoom.textContent, fit.getAttribute("aria-pressed")]).toEqual(["125%", "false"]);
    expect(pageSizes()).toEqual(["1020px × 1320px"]);
    await waitFor(() => expect(fakePdfjs.renders.at(-1)?.viewport.width).toBeCloseTo(1020));

    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(zoom.textContent).toBe("75%");
    expect(pageSizes()).toEqual(["612px × 792px"]);

    await user.click(fit);
    expect([zoom.textContent, fit.getAttribute("aria-pressed")]).toEqual(["100%", "true"]);
  });

  // spec: UI-544
  test("zoom steps from 25% to 400%, from any scale; fitting a width stays within them", () => {
    expect([zoomIn(1), zoomIn(1.37), zoomIn(4), zoomIn(0.999)]).toEqual([1.25, 1.5, 4, 1.25]);
    expect([zoomOut(1), zoomOut(1.37), zoomOut(0.25), zoomOut(1.001)]).toEqual([0.75, 1.25, 0.25, 0.75]);
    expect([fitScale(408, 816), fitScale(10_000, 816), fitScale(50, 816), fitScale(0, 816)]).toEqual([0.5, 4, 0.25, 1]);
    expect([zoomLabel(1), zoomLabel(1.337), zoomLabel(0.25)]).toEqual(["100%", "134%", "25%"]);
  });

  // spec: UI-543
  test("a page's canvas has the screen's pixels, fewer when that would make it bigger than 4096²", () => {
    expect(outputRatio(816, 1056, 2)).toBe(2);
    expect(outputRatio(816, 1056, 0)).toBe(1);
    const coarse = outputRatio(3264, 4224, 2);
    expect(coarse).toBeLessThan(2);
    expect(Math.round(3264 * coarse * 4224 * coarse)).toBe(4096 * 4096);
  });

  // spec: UI-545
  test("the page indicator names the page at the top of the view, of how many", async () => {
    fakePdfjs.documents.set("/doc.pdf", LETTER);
    render(<PdfView url="/doc.pdf" labels={LABELS} />);
    const indicator = await screen.findByTestId("pdf-page-number");
    expect([indicator.textContent, indicator.getAttribute("aria-live")]).toEqual(["1 / 3", "polite"]);
    // Pages starting at 0, 1068 and 2136 px: the page that holds the line a third down the view.
    expect([pageAt([0, 1068, 2136], 0), pageAt([0, 1068, 2136], 1068), pageAt([0, 1068, 2136], 5000)]).toEqual([
      1, 2, 3,
    ]);
    expect([pageAt([12, 1080], 0), pageAt([], 100)]).toEqual([1, 1]);
  });

  // spec: UI-546
  test("each drawn page gets pdf.js's text layer at its scale, its words transparent and selectable", async () => {
    fakePdfjs.documents.set("/doc.pdf", { ...LETTER, pages: 2 });
    render(<PdfView url="/doc.pdf" labels={LABELS} />);
    await waitFor(() => expect(fakePdfjs.textLayers.length).toBe(2));
    expect(fakePdfjs.textLayers.map(({ page, container, viewport }) => [page, container, viewport.width])).toEqual([
      [1, "textLayer", 816],
      [2, "textLayer", 816],
    ]);
    const page = screen.getAllByTestId("pdf-page")[0];
    expect(page?.style.getPropertyValue("--total-scale-factor")).toBe(String(96 / 72));

    const rules = parseCss(readFileSync(join(KIT_SRC, "kit.css"), "utf8"));
    const words = findRule(rules, ["@layer omfp-kit"], ".omfp-pdf .textLayer :is(span, br)");
    expect([words.declarations.get("color"), words.declarations.get("user-select")]).toEqual(["transparent", "text"]);
    const layer = findRule(rules, ["@layer omfp-kit"], ".omfp-pdf .textLayer");
    expect([layer.declarations.get("position"), layer.declarations.get("inset")]).toEqual(["absolute", "0"]);
  });
});
