/**
 * The pdf.js chunk of `PdfView` (UI-543..UI-546, UI-1709, UI-1710): loads the document, lays its pages out at the zoom's scale, and
 * renders each page — canvas and text layer — only while it is near the view. pdf.js's legacy build: its modern one
 * calls `Map.prototype.getOrInsertComputed`, which the WebKitGTK of `omfp desktop` and older browsers lack.
 */
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  PixelsPerInch,
  TextLayer,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "../button.tsx";
import { Icon } from "../icons.tsx";
import { outputRatio, type PdfViewLabels, pageAt } from "../pdf.tsx";
import { fitScale, zoomIn, zoomLabel, zoomOut } from "../zoom.ts";

/** Where the bundle serves pdf.js's worker and data files (build.ts). */
const ASSETS = "/pdfjs/";
GlobalWorkerOptions.workerSrc = `${ASSETS}pdf.worker.min.mjs`;

/** CSS pixels per PDF point at 100%. */
const CSS_UNITS = PixelsPerInch.PDF_TO_CSS_UNITS;
/** Pages rendered ahead of the view, as a fraction of its height on each side. */
const AHEAD = "100% 0px";

/** A US Letter page at 100%, in CSS pixels: the size of pages laid out before any could be read. */
const LETTER = { width: 612 * CSS_UNITS, height: 792 * CSS_UNITS };

/** A page's size at 100%, in CSS pixels. */
interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * A loaded document: its pages' count and the size of its first, and the pdf.js document, `undefined` while it loads
 * again after being shown again.
 */
interface Shown {
  readonly url: string;
  readonly document: PDFDocumentProxy | undefined;
  readonly pages: number;
  readonly first: Size;
}

type Loaded = Shown | { readonly url: string; readonly error: string };

/**
 * The document at `url` with the size of its first page, or why it cannot be shown; `undefined` while it loads.
 *
 * Hidden in an `<Activity>` (a kept tab panel, UI-400, UI-402), the viewer keeps its state while its effects are
 * cleaned up, which destroys the document: the state keeps the layout (pages, sizes) without the destroyed document,
 * so the pages keep their zoom and position and wait for the document loaded when it shows again, rather than using
 * the dead one (UI-1709). The update is deferred while hidden and applied before it shows.
 */
function useDocument(url: string): Loaded | undefined {
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
  useEffect(() => {
    const task = getDocument({
      url,
      cMapUrl: `${ASSETS}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${ASSETS}standard_fonts/`,
      wasmUrl: `${ASSETS}wasm/`,
      iccUrl: `${ASSETS}iccs/`,
    });
    let live = true;
    task.promise
      .then(async (document) => {
        if (!live) {
          return;
        }
        // A first page that cannot be read says so in its box (`Page`); the others are laid out at a Letter's size.
        const first = await document.getPage(1).then(
          (page) => page.getViewport({ scale: CSS_UNITS }),
          (error: unknown) => {
            // No page at all: the document cannot be shown.
            if (document.numPages < 1) {
              throw error;
            }
            return LETTER;
          },
        );
        if (live) {
          setLoaded({ url, document, pages: document.numPages, first: { width: first.width, height: first.height } });
        }
      })
      .catch((error: unknown) => {
        if (live) {
          setLoaded({ url, error: error instanceof Error ? error.message : String(error) });
        }
      });
    return () => {
      live = false;
      setLoaded((last) => (last !== undefined && "first" in last ? { ...last, document: undefined } : undefined));
      void task.destroy();
    };
  }, [url]);
  return loaded?.url === url ? loaded : undefined;
}

export function PdfDocumentView({ url, labels }: { url: string; labels: PdfViewLabels }): ReactNode {
  const loaded = useDocument(url);
  if (loaded === undefined) {
    return <p className="omfp-pdf__notice">{labels.loading}</p>;
  }
  if ("error" in loaded) {
    return (
      <p className="omfp-pdf__notice" data-tone="error" data-testid="pdf-error">
        {labels.failed(loaded.error)}
      </p>
    );
  }
  return <Pages document={loaded.document} pages={loaded.pages} first={loaded.first} labels={labels} />;
}

/** The width of the content box of `element` (inside its padding), live. */
function useContentWidth(element: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const target = element.current;
    if (target === null) {
      return;
    }
    const measure = () => {
      const style = getComputedStyle(target);
      const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      setWidth(target.clientWidth - padding);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

function Pages({
  document,
  pages,
  first,
  labels,
}: {
  /** `undefined` while it loads again. */
  document: PDFDocumentProxy | undefined;
  pages: number;
  first: Size;
  labels: PdfViewLabels;
}): ReactNode {
  const scroller = useRef<HTMLElement>(null);
  const width = useContentWidth(scroller);
  const [fit, setFit] = useState(true);
  const [chosen, setChosen] = useState(1);
  const scale = fit ? fitScale(width, first.width) : chosen;
  const [current, setCurrent] = useState(1);

  /**
   * Where the scroller is and at which scale: kept on every scroll, before every zoom and once more as it hides
   * (layout effects clean up before the panel is hidden, UI-1709), since a hidden scroller may lose its position.
   */
  const position = useRef({ top: 0, left: 0, scale });
  /** A zoom asked for and not yet laid out: the scroller's offsets may already be clamped to the new layout. */
  const zooming = useRef(false);
  const keep = () => {
    const element = scroller.current;
    if (element !== null && element.clientHeight > 0 && !zooming.current) {
      position.current = { top: element.scrollTop, left: element.scrollLeft, scale: position.current.scale };
    }
  };
  useLayoutEffect(() => {
    const element = scroller.current;
    return () => {
      if (element !== null && element.clientHeight > 0 && !zooming.current) {
        position.current = { top: element.scrollTop, left: element.scrollLeft, scale: position.current.scale };
      }
    };
  }, []);

  // On a new scale, and when shown again: the kept position, scaled to the scale shown, so the same part of the
  // document stays at the top (computed from the kept offsets, never from ones the new layout clamped).
  useLayoutEffect(() => {
    const element = scroller.current;
    zooming.current = false;
    if (element === null) {
      return;
    }
    const saved = position.current;
    const top = (saved.top * scale) / saved.scale;
    if (element.scrollTop !== top || element.scrollLeft !== saved.left) {
      element.scrollTop = top;
      element.scrollLeft = saved.left;
    }
    // The position asked for, not the one the layout may clamp it to: a scale measured right after (a width that
    // changed while hidden) scales it again. A scroll event then reports where the scroller really is.
    position.current = { top, left: saved.left, scale };
  }, [scale]);

  const onScroll = () => {
    const element = scroller.current;
    if (element === null) {
      return;
    }
    // Not while a zoom is pending (hidden in the same update): the offsets belong to neither scale.
    if (!zooming.current) {
      position.current = { top: element.scrollTop, left: element.scrollLeft, scale: position.current.scale };
    }
    const tops = [...element.querySelectorAll<HTMLElement>("[data-page]")].map((page) => page.offsetTop);
    setCurrent(pageAt(tops, element.scrollTop + element.clientHeight / 3));
  };
  /** Before the scale becomes `next`: keeps the position at the scale it was taken at. */
  const zoomingTo = (next: number) => {
    keep();
    zooming.current = next !== scale;
  };
  const zoomTo = (next: number) => {
    zoomingTo(next);
    setFit(false);
    setChosen(next);
  };

  return (
    <>
      <div className="omfp-pdf__bar" role="toolbar" aria-label={labels.toolbar}>
        <IconButton
          label={labels.zoomOut}
          icon={<Icon name="minus" />}
          onPress={() => zoomTo(zoomOut(scale))}
          data-testid="pdf-zoom-out"
        />
        <span className="omfp-pdf__zoom" data-testid="pdf-zoom">
          {zoomLabel(scale)}
        </span>
        <IconButton
          label={labels.zoomIn}
          icon={<Icon name="plus" />}
          onPress={() => zoomTo(zoomIn(scale))}
          data-testid="pdf-zoom-in"
        />
        <Button
          size="sm"
          variant="quiet"
          aria-pressed={fit}
          onPress={() => {
            zoomingTo(fitScale(width, first.width));
            setFit(true);
          }}
          data-testid="pdf-fit"
        >
          {labels.fitWidth}
        </Button>
        {document === undefined ? (
          <span className="omfp-pdf__notice" role="status" data-testid="pdf-loading">
            {labels.loading}
          </span>
        ) : null}
        <span className="omfp-pdf__page-number" aria-live="polite" data-testid="pdf-page-number">
          {labels.page(current, pages)}
        </span>
      </div>
      <section
        ref={scroller}
        className="omfp-pdf__pages omfp-focus-inset"
        aria-label={labels.pages}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region the keyboard must reach to scroll (UI-092).
        tabIndex={0}
        onScroll={onScroll}
        data-testid="pdf-pages"
      >
        {Array.from({ length: pages }, (_, index) => (
          <Page
            // biome-ignore lint/suspicious/noArrayIndexKey: pages are their numbers, never reordered.
            key={index}
            document={document}
            number={index + 1}
            scale={scale}
            fallback={first}
            root={scroller}
            label={labels.pageLabel(index + 1)}
            failed={labels.failed}
          />
        ))}
      </section>
    </>
  );
}

/** Whether `element` is within the rendering distance of the view `root`, live. */
function useNear(element: RefObject<HTMLElement | null>, root: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const target = element.current;
    if (target === null) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry !== undefined) {
          setNear(entry.isIntersecting);
        }
      },
      { root: root.current, rootMargin: AHEAD },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [element, root]);
  return near;
}

interface PageProps {
  /** `undefined` while it loads again: the page keeps its size and waits. */
  readonly document: PDFDocumentProxy | undefined;
  readonly number: number;
  readonly scale: number;
  /** The size until the page itself loads: the first page's. */
  readonly fallback: Size;
  readonly root: RefObject<HTMLElement | null>;
  readonly label: string;
  /** What a page that cannot be read says. */
  readonly failed: (error: string) => string;
}

/** What `document` gave for a page: the page, or why it cannot be read. */
type PageLoad =
  | { readonly document: PDFDocumentProxy; readonly page: PDFPageProxy }
  | { readonly document: PDFDocumentProxy; readonly error: string };

/** One page: its box at the scale always, its canvas and text only while near the view (released when far). */
function Page({ document, number, scale, fallback, root, label, failed }: PageProps): ReactNode {
  const box = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const near = useNear(box, root);
  // Only what the current document gave counts: a page of a destroyed one cannot be drawn.
  const [load, setLoad] = useState<PageLoad | undefined>(undefined);
  // What a destroyed document gave is let go at once, so it can be collected (its size stays in `known`).
  if (load !== undefined && load.document !== document) {
    setLoad(undefined);
  }
  const current = document !== undefined && load?.document === document ? load : undefined;
  const page = current !== undefined && "page" in current ? current.page : undefined;
  const [drawFailure, setDrawFailure] = useState<string | undefined>(undefined);
  const error = current !== undefined && "error" in current ? current.error : drawFailure;
  // The page's size at 100% once known, kept while its document loads again.
  const [known, setKnown] = useState<Size | undefined>(undefined);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (!near || document === undefined || current !== undefined) {
      return;
    }
    let live = true;
    document.getPage(number).then(
      (loaded) => {
        if (live) {
          const { width, height } = loaded.getViewport({ scale: CSS_UNITS });
          setLoad({ document, page: loaded });
          setKnown({ width, height });
        }
      },
      // Not when the document was destroyed meanwhile (the viewer unmounted or hidden): then nobody looks.
      (reason: unknown) => {
        if (live) {
          setLoad({ document, error: reason instanceof Error ? reason.message : String(reason) });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [document, near, number, current]);

  useEffect(() => {
    const [surface, layer] = [canvas.current, text.current];
    if (!near || page === undefined || surface === null || layer === null) {
      return;
    }
    const viewport = page.getViewport({ scale: scale * CSS_UNITS });
    const ratio = outputRatio(viewport.width, viewport.height, window.devicePixelRatio);
    surface.width = Math.floor(viewport.width * ratio);
    surface.height = Math.floor(viewport.height * ratio);
    const task = page.render({
      canvas: surface,
      viewport,
      ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
    });
    layer.replaceChildren();
    const words = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
    let live = true;
    Promise.all([task.promise, words.render()]).then(
      () => live && setRendered(true),
      // Not when cancelled (a new scale, leaving the view, hiding): the cleanup below has run, nobody looks.
      (reason: unknown) => live && setDrawFailure(reason instanceof Error ? reason.message : String(reason)),
    );
    return () => {
      live = false;
      task.cancel();
      words.cancel();
      setRendered(false);
      setDrawFailure(undefined);
      // Releases the canvas's memory while the page is out of view.
      surface.width = 0;
      surface.height = 0;
      layer.replaceChildren();
    };
  }, [near, page, scale]);

  const size = known ?? fallback;
  const factor = scale * CSS_UNITS;
  const style = {
    inlineSize: `${size.width * scale}px`,
    blockSize: `${size.height * scale}px`,
    // What pdf.js's text layer sizes its words with (pdf_viewer.css's variables).
    "--scale-factor": factor,
    "--total-scale-factor": factor,
    "--scale-round-x": "1px",
    "--scale-round-y": "1px",
  } as CSSProperties;
  return (
    <section
      ref={box}
      className="omfp-pdf__page"
      aria-label={label}
      style={style}
      data-page={number}
      data-rendered={rendered}
      data-testid="pdf-page"
    >
      <canvas ref={canvas} className="omfp-pdf__canvas" />
      <div ref={text} className="textLayer" />
      {error === undefined ? null : (
        <p className="omfp-pdf__notice" data-tone="error" data-testid="pdf-error">
          {failed(error)}
        </p>
      )}
    </section>
  );
}
