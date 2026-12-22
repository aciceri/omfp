/**
 * A fake pdf.js for the component tests of `PdfView` (kit) and `omfp:file` (app): importing this module replaces
 * `pdfjs-dist` for the viewer's chunk. happy-dom has no canvas drawing nor worker, so the fake serves documents of
 * blank pages by URL and records what the viewer asks of it. `nearObserver` stands in for happy-dom's
 * `IntersectionObserver`, whose callbacks never run.
 */
import { mock } from "bun:test";

/**
 * A document of `pages` pages, each `width` × `height` points, the pages of `broken` failing to load with their error;
 * a string is the error loading the document fails with.
 */
export type FakeDocument =
  | {
      readonly pages: number;
      readonly width: number;
      readonly height: number;
      readonly broken?: Readonly<Record<number, string>>;
      /** Pages of another size than `width` × `height`, in points. */
      readonly sizes?: Readonly<Record<number, { readonly width: number; readonly height: number }>>;
      /** Pages that load but fail to draw, with their error. */
      readonly undrawable?: Readonly<Record<number, string>>;
    }
  | string;

interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export const fakePdfjs = {
  /** The documents by URL; any other URL fails to load. */
  documents: new Map<string, FakeDocument>(),
  /** The options of every `getDocument`. */
  loads: [] as Record<string, unknown>[],
  /** The page numbers every `getPage` asked for. */
  pageLoads: [] as number[],
  /** The pages whose drawing never ends unless cancelled. */
  drawing: new Set<number>(),
  /** The pages whose `getPage` waits for `release`. */
  holding: new Set<number>(),
  held: [] as (() => void)[],
  /** Settles every held `getPage`. */
  release(): void {
    for (const settle of this.held.splice(0)) {
      settle();
    }
  },
  /** The URLs of the loading tasks destroyed. */
  destroyed: [] as string[],
  /** Every page drawn: its number, the canvas size it was drawn at and the transform. */
  renders: [] as { page: number; canvasWidth: number; viewport: Viewport; transform: unknown }[],
  /** Every text layer: the page and the class of its container. */
  textLayers: [] as { page: number; container: string; viewport: Viewport }[],
  worker: { workerSrc: "" },
  reset(): void {
    this.documents.clear();
    this.loads.length = 0;
    this.destroyed.length = 0;
    this.pageLoads.length = 0;
    this.holding.clear();
    this.drawing.clear();
    this.held.length = 0;
    this.renders.length = 0;
    this.textLayers.length = 0;
  },
};

const CSS_UNITS = 96 / 72;

/** What pdf.js throws when a destroyed document or page is used: its transport's message handler is gone. */
const DESTROYED = "Cannot read properties of null (reading 'sendWithPromise')";

function fakePage(number: number, document: Exclude<FakeDocument, string>, loaded: { destroyed: boolean }) {
  return {
    pageNumber: number,
    getViewport: ({ scale }: { scale: number }): Viewport => ({
      width: (document.sizes?.[number]?.width ?? document.width) * scale,
      height: (document.sizes?.[number]?.height ?? document.height) * scale,
      scale,
    }),
    streamTextContent: () => ({ page: number }),
    render: ({
      canvas,
      viewport,
      transform,
    }: {
      canvas: HTMLCanvasElement;
      viewport: Viewport;
      transform?: unknown;
    }) => {
      if (loaded.destroyed) {
        throw new TypeError(DESTROYED);
      }
      fakePdfjs.renders.push({ page: number, canvasWidth: canvas.width, viewport, transform });
      const failure = document.undrawable?.[number];
      if (failure !== undefined) {
        return { promise: Promise.reject(new Error(failure)), cancel: () => undefined };
      }
      if (!fakePdfjs.drawing.has(number)) {
        return { promise: Promise.resolve(), cancel: () => undefined };
      }
      // Still drawing: cancelling fails it, as pdf.js's `RenderingCancelledException` does.
      const { promise, reject } = Promise.withResolvers<void>();
      return { promise, cancel: () => reject(new Error(`Rendering cancelled, page ${number}`)) };
    },
  };
}

class FakeTextLayer {
  constructor({
    textContentSource,
    container,
    viewport,
  }: {
    textContentSource: { page: number };
    container: HTMLElement;
    viewport: Viewport;
  }) {
    fakePdfjs.textLayers.push({ page: textContentSource.page, container: container.className, viewport });
  }

  render(): Promise<void> {
    return Promise.resolve();
  }

  cancel(): void {}
}

mock.module("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: fakePdfjs.worker,
  PixelsPerInch: { PDF_TO_CSS_UNITS: CSS_UNITS },
  TextLayer: FakeTextLayer,
  getDocument: (options: { url: string }) => {
    fakePdfjs.loads.push(options);
    const found = fakePdfjs.documents.get(options.url);
    // Like pdf.js, a destroyed document (and its pages) throws on use instead of loading.
    const loaded = { destroyed: false };
    const promise =
      found === undefined || typeof found === "string"
        ? Promise.reject(new Error(found ?? `Missing PDF "${options.url}".`))
        : Promise.resolve({
            numPages: found.pages,
            getPage: (number: number) => {
              if (loaded.destroyed) {
                throw new TypeError(DESTROYED);
              }
              fakePdfjs.pageLoads.push(number);
              const settle = () => {
                const broken = loaded.destroyed
                  ? "Transport destroyed"
                  : number < 1 || number > found.pages
                    ? "Invalid page request."
                    : found.broken?.[number];
                return broken === undefined
                  ? Promise.resolve(fakePage(number, found, loaded))
                  : Promise.reject(new Error(broken));
              };
              if (!fakePdfjs.holding.has(number)) {
                return settle();
              }
              // Held: settles on `release`, failing as pdf.js does if the document was destroyed meanwhile.
              const { promise, resolve } = Promise.withResolvers<void>();
              fakePdfjs.held.push(resolve);
              return promise.then(settle);
            },
          });
    // The viewer always handles it; this keeps an unawaited rejection from failing the run.
    promise.catch(() => undefined);
    return {
      promise,
      destroy: () => {
        loaded.destroyed = true;
        fakePdfjs.destroyed.push(options.url);
        return Promise.resolve();
      },
    };
  },
}));

/**
 * An `IntersectionObserver` for which every observed element is near the view until `far` says otherwise. Install it
 * with `globalThis.IntersectionObserver = nearObserver.Observer` and restore happy-dom's after the test.
 */
export const nearObserver = {
  observers: new Set<{ callback: IntersectionObserverCallback; targets: Set<Element> }>(),
  Observer: class {
    readonly #entry: { callback: IntersectionObserverCallback; targets: Set<Element> };

    constructor(callback: IntersectionObserverCallback) {
      this.#entry = { callback, targets: new Set() };
      nearObserver.observers.add(this.#entry);
    }

    observe(target: Element): void {
      this.#entry.targets.add(target);
      this.#report(target, true);
    }

    unobserve(target: Element): void {
      this.#entry.targets.delete(target);
    }

    disconnect(): void {
      nearObserver.observers.delete(this.#entry);
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }

    #report(target: Element, isIntersecting: boolean): void {
      const entry = { target, isIntersecting } as IntersectionObserverEntry;
      this.#entry.callback([entry], this as unknown as IntersectionObserver);
    }
  },
  /** Tells every observer of `target` that it left the rendering distance. */
  far(target: Element): void {
    for (const { callback, targets } of nearObserver.observers) {
      if (targets.has(target)) {
        callback([{ target, isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
      }
    }
  },
};
