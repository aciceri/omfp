/** A stand-in for the daemon's upload route (DMN-2093): records what the window sends and answers when told to. */

const original = globalThis.fetch;

export class Uploads {
  /** `<method> <url>` of every request, in order. */
  readonly urls: string[] = [];
  readonly #waiting: ((response: Response) => void)[] = [];

  /** Takes the place of `fetch` until {@link Uploads.restore}. */
  constructor() {
    const fake = (url: string, init?: RequestInit) => {
      this.urls.push(`${init?.method} ${url}`);
      return new Promise<Response>((resolve) => this.#waiting.push(resolve));
    };
    globalThis.fetch = fake as unknown as typeof fetch;
  }

  static restore(): void {
    globalThis.fetch = original;
  }

  /** Answers the oldest open upload. */
  answer(response: Response): void {
    const resolve = this.#waiting.shift();
    if (resolve === undefined) throw new Error("no upload is waiting");
    resolve(response);
  }

  /** Answers the oldest open upload: the file is kept at `path`. */
  keep(path: string): void {
    this.answer(Response.json({ path, size: 4 }, { status: 201 }));
  }
}

/** The start of a zip archive, named `name`. */
export function zipFile(name: string): File {
  return new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], name, { type: "application/zip" });
}
