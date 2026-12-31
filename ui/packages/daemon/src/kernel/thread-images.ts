/**
 * The images of one thread's topic, served by reference (DMN-1697): before an event reaches the topic, every image
 * block in it (`{ type: "image", data: <base64>, mimeType }`, at any depth: a message, a tool result, a history) loses
 * its `data` for a `url`, `<imageBase>/<threadId>/<key>`, the key naming its MIME type and data together (`imageKey`)
 * so that one URL always answers the same bytes with the same type, and the thread keeps the data under that key for
 * `GET` (`features/threads.ts`). A snapshot of a thread with tens of megabytes of screenshots thus stays small, and
 * the window loads each image over HTTP when it shows it, from the browser's cache after the first time. A value that
 * is not base64 (a legacy `blob:sha256:` reference, DMN-1479) stays as it is.
 *
 * The pi session and its file keep the images inline: only what the topic carries changes. The thread keeps the images
 * that the topic's state or its replay tail still refer to (`retain`): after a `history` event, which replaces the
 * transcript (the tool runs the reducer keeps with it, such as the nested calls of a kept call whose results the
 * session does not record, keep theirs), and whenever the kept images doubled since the last sweep, so that
 * superseded ones, such as a tool's successive partial results, go once no event a client may replay refers to them.
 */

import type { ThreadEvent, ThreadState } from "@omfp/core";
import type { EventLog } from "./event-log.ts";

/** Kept images below which no sweep runs. */
const MIN_SWEEP = 32;

/** One kept image. */
export interface KeptImage {
  /** The MIME type its block declared, `application/octet-stream` without one. */
  readonly mimeType: string;
  /** The base64 data. */
  readonly data: string;
}

/** The images of one thread. */
export class ThreadImages {
  #images = new Map<string, KeptImage>();
  /** How many images may be kept before the next sweep. */
  #sweepAt = MIN_SWEEP;

  /** `base`: `<imageBase>/<threadId>`, where the thread's images are served. */
  constructor(private readonly base: string) {}

  /** The image of `hash`, while the topic shows it. */
  get(hash: string): KeptImage | undefined {
    return this.#images.get(hash);
  }

  /** How many images are kept. */
  get size(): number {
    return this.#images.size;
  }

  /** JSON replacer for clients that still need inline images. */
  inline(_key: string, value: unknown): unknown {
    if (typeof value !== "object" || value === null) return value;
    const block = value as Record<string, unknown>;
    const prefix = `${this.base}/`;
    if (block.type !== "image" || typeof block.url !== "string" || !block.url.startsWith(prefix)) return value;
    const image = this.get(block.url.slice(prefix.length));
    if (image === undefined) return value;
    const { url: _url, ...rest } = block;
    return { ...rest, data: image.data };
  }

  /** Forgets every image (the topic starts over). */
  clear(): void {
    this.#images.clear();
    this.#sweepAt = MIN_SWEEP;
  }

  /** `event` with its images by reference, the same object when it has none. */
  externalize(event: ThreadEvent): ThreadEvent {
    return this.#walk(event) as ThreadEvent;
  }

  /** After history replacement or a doubling, keep only the images that the state or replay can still show. */
  retain(log: Pick<EventLog<ThreadEvent, ThreadState>, "state" | "visitRetained">, kind: ThreadEvent["kind"]): void {
    if (this.size === 0 || (kind !== "history" && this.size <= this.#sweepAt)) return;
    const referred = new Set<string>();
    const prefix = `${this.base}/`;
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (typeof value === "object" && value !== null) {
        const record = value as Record<string, unknown>;
        if (record.type === "image" && typeof record.url === "string" && record.url.startsWith(prefix)) {
          referred.add(record.url.slice(prefix.length));
        }
        for (const key in record) {
          const item = record[key];
          if (typeof item === "object" && item !== null) visit(item);
        }
      }
    };
    visit(log.state);
    log.visitRetained(visit);
    for (const hash of this.#images.keys()) if (!referred.has(hash)) this.#images.delete(hash);
    this.#sweepAt = Math.max(MIN_SWEEP, 2 * this.#images.size);
  }

  #walk(value: unknown): unknown {
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let index = 0; index < value.length; index++) {
        const item = value[index];
        const walked = this.#walk(item);
        if (walked !== item) {
          copy ??= value.slice();
          copy[index] = walked;
        }
      }
      return copy ?? value;
    }
    if (typeof value !== "object" || value === null) return value;
    const record = value as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    for (const key in record) {
      const item = record[key];
      if (typeof item !== "object" || item === null) continue;
      const walked = this.#walk(item);
      if (walked !== item) {
        copy ??= { ...record };
        copy[key] = walked;
      }
    }
    const block = copy ?? record;
    if (block.type === "image" && typeof block.data === "string" && isBase64(block.data)) {
      return this.#reference(block, block.data);
    }
    return block;
  }

  #reference(block: Record<string, unknown>, data: string): Record<string, unknown> {
    const mimeType = typeof block.mimeType === "string" && block.mimeType !== "" ? block.mimeType : undefined;
    const hash = imageKey(mimeType, data);
    if (!this.#images.has(hash))
      this.#images.set(hash, Object.freeze({ mimeType: mimeType ?? "application/octet-stream", data }));
    const { data: _data, ...rest } = block;
    return { ...rest, url: `${this.base}/${hash}` };
  }
}

/** The key of an image in its URL: the hex SHA-256 of its MIME type (`""` without one), a newline and its data. */
export function imageKey(mimeType: string | undefined, data: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(mimeType ?? "")
    .update("\n")
    .update(data)
    .digest("hex");
}

/** Standard base64, padded or not; whitespace and anything else (a `blob:sha256:` reference) is not. */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}(?![\s\S])/;

/** Whether `data` is base64 bytes. */
function isBase64(data: string): boolean {
  return (data.endsWith("=") ? data.length % 4 === 0 : data.length % 4 !== 1) && BASE64.test(data);
}
