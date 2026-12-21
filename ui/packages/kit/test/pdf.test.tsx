/** L4: the kit's PDF viewer over a fake pdf.js (UI-543..UI-546, UI-1709, UI-1710), its zoom steps and its page indicator. */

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

/** How many pages of the viewer `id` are drawn. */
function drawn(id: string): number {
  return within(screen.getByTestId(id))
    .queryAllByTestId("pdf-page")
    .filter((page) => page.dataset.rendered === "true").length;
}

const happyDomObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  fakePdfjs.reset();
  globalThis.IntersectionObserver = nearObserver.Observer as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  cleanup();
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
    const viewport = 600;
    let offset = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => offset,
      set: (next: number) => {
        const height = a
          .getAllByTestId("pdf-page")
          .reduce((sum, page) => sum + Number.parseFloat(page.style.blockSize), 0);
        offset = Math.max(0, Math.min(next, height - viewport));
      },
    });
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
    // A laid-out scroller of `width` × `height` whose offset a browser clamps to its pages.
    let [width, height, offset] = [816, 600, 0];
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => width },
      clientHeight: { configurable: true, get: () => height },
      scrollTop: {
        configurable: true,
        get: () => offset,
        set: (next: number) => {
          const pages = a
            .getAllByTestId("pdf-page")
            .reduce((sum, page) => sum + Number.parseFloat(page.style.blockSize), 0);
          offset = Math.max(0, Math.min(next, pages - height));
        },
      },
    });
    // Shown again, it measures the 816 px: Letter pages fit at 100%.
    rerender(keptTabs("b"));
    rerender(keptTabs("a"));
    expect(a.getByTestId("pdf-zoom").textContent).toBe("100%");
    scroller.scrollTop = 2400;
    fireEvent.scroll(scroller);

    rerender(keptTabs("b"));
    // Wider while hidden, and the browser forgot where the hidden scroller was.
    [width, height, offset] = [1224, 900, 0];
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
