/**
 * `https://` and `http://` for agents' `read` (`ctx.agents.uri`): the workspace host fetches the page and answers it as
 * Markdown, the article Mozilla Readability finds in it (else the whole page) converted by Turndown, under its title,
 * address and byline; text, Markdown and JSON come as they are, anything else is refused with its type. The core pages
 * the text by lines (`offset`, `limit`); pages read lately are kept a while, so paging does not fetch again. A page
 * that needs JavaScript or a login reads empty: the browser plugin (`@omfp/browser`) drives a real browser.
 *
 * Every limit is an option: the body's size, the time a fetch may take, the redirects followed, the cache, the user
 * agent, Readability itself, and whether private and loopback addresses may be read (they may by default).
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import type { Context, UriText } from "../../daemon/src/workspace/api.ts";

/** What `web` takes. */
export interface WebOptions {
  /** Whether loopback, private and link-local addresses may be read; `true` by default. */
  private?: boolean;
  /** How long one fetch may take, redirects included, in ms; 30 s by default. */
  timeoutMs?: number;
  /** The most bytes of a body read; the rest is cut with a note. 5 MiB by default. */
  maxBytes?: number;
  /** The most redirects followed; 10 by default. */
  maxRedirects?: number;
  /** How many pages are kept for paging; 16 by default, 0 keeps none. */
  cacheSize?: number;
  /** How long a kept page stays, in ms; 5 minutes by default. */
  cacheTtlMs?: number;
  /** The `User-Agent` sent. */
  userAgent?: string;
  /** Whether HTML goes through Readability (the article alone); `true` by default, `false` converts the whole page. */
  readability?: boolean;
}

/** A read page: its text and type. */
type Page = UriText;

/** Defaults of {@link WebOptions}. */
const DEFAULTS: Required<WebOptions> = {
  private: true,
  timeoutMs: 30_000,
  maxBytes: 5 * 1024 * 1024,
  maxRedirects: 10,
  cacheSize: 16,
  cacheTtlMs: 5 * 60_000,
  userAgent: "Mozilla/5.0 (compatible; omfp; +https://omfp.dev)",
  readability: true,
};

/** What `read` tells the model about these URIs. */
export const WEB_DESCRIPTION =
  "a web page as Markdown: the article Mozilla Readability finds (else the whole page), under its title and address; " +
  "text, Markdown and JSON as they are. Pages needing JavaScript or a login read empty: use the browser tool when the " +
  "workspace has one.";

/** Reads web pages, keeping the latest ones a while. */
export class WebReader {
  private readonly options: Required<WebOptions>;
  private readonly cache = new Map<string, { page: Page; at: number }>();

  constructor(
    options: WebOptions = {},
    private readonly now: () => number = Date.now,
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Reads `uri` (`https://…` or `http://…`). */
  async read(uri: string, signal?: AbortSignal): Promise<Page> {
    const url = new URL(uri);
    const kept = this.cache.get(url.href);
    if (kept !== undefined && this.now() - kept.at < this.options.cacheTtlMs) {
      // Most recently used last.
      this.cache.delete(url.href);
      this.cache.set(url.href, kept);
      return kept.page;
    }
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const page = await this.fetchPage(url, signal === undefined ? timeout : AbortSignal.any([signal, timeout]));
    if (this.options.cacheSize > 0) {
      this.cache.delete(url.href);
      this.cache.set(url.href, { page, at: this.now() });
      while (this.cache.size > this.options.cacheSize) this.cache.delete(this.cache.keys().next().value as string);
    }
    return page;
  }

  private async fetchPage(start: URL, signal: AbortSignal): Promise<Page> {
    let url = start;
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`${url.href}: not an http(s) URL`);
      if (!this.options.private) await refusePrivate(url);
      const response = await fetch(url, {
        redirect: "manual",
        signal,
        headers: {
          "user-agent": this.options.userAgent,
          accept: "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
        },
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel();
        if (hop >= this.options.maxRedirects) throw new Error(`${start.href}: more than ${hop} redirects`);
        url = new URL(location, url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`${url.href} answered ${response.status} ${response.statusText}`.trim());
      }
      const type = response.headers.get("content-type") ?? "";
      const { bytes, cut } = await readCapped(response, this.options.maxBytes);
      const note = cut ? `\n\n[cut at ${this.options.maxBytes} bytes]` : "";
      const mime = type.split(";")[0]?.trim().toLowerCase() ?? "";
      if (mime === "text/html" || mime === "application/xhtml+xml" || (mime === "" && looksLikeHtml(bytes))) {
        return { text: this.markdown(decode(bytes, type), url) + note, contentType: "text/markdown" };
      }
      if (mime === "application/json" || mime.endsWith("+json")) {
        return { text: decode(bytes, type) + note, contentType: "application/json" };
      }
      if (mime === "text/markdown" || mime === "text/x-markdown") {
        return { text: decode(bytes, type) + note, contentType: "text/markdown" };
      }
      if (mime.startsWith("text/") || mime === "" || mime.endsWith("+xml") || mime === "application/xml") {
        return { text: decode(bytes, type) + note, contentType: "text/plain" };
      }
      throw new Error(`${url.href} is ${mime} (${bytes.length}${cut ? "+" : ""} bytes), not text`);
    }
  }

  /** The page as Markdown: its article (or whole body) under its title, address and byline. */
  private markdown(html: string, url: URL): string {
    const { document } = parseHTML(html);
    // Links and images point where they would from the page.
    for (const [selector, attribute] of [
      ["a[href]", "href"],
      ["img[src]", "src"],
    ] as const) {
      for (const element of document.querySelectorAll(selector)) {
        const value = element.getAttribute(attribute);
        if (value === null) continue;
        try {
          element.setAttribute(attribute, new URL(value, url).href);
        } catch {
          // An unparsable address stays as written.
        }
      }
    }
    const fallbackTitle = document.title.trim();
    const article = this.options.readability
      ? new Readability(document as unknown as Document, { charThreshold: 200 }).parse()
      : null;
    const title = article?.title?.trim() || fallbackTitle || url.href;
    const body = article?.content ?? document.body?.innerHTML ?? html;
    const meta = [url.href, article?.byline, article?.siteName, article?.publishedTime]
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .map((part) => part.trim());
    return `# ${title}\n\n${meta.join(" · ")}\n\n${turndown().turndown(body).trim()}\n`;
  }
}

let converter: TurndownService | undefined;

/** One Turndown converter: ATX headings, fenced code, `-` lists, no scripts or styles. */
function turndown(): TurndownService {
  if (converter === undefined) {
    converter = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      bulletListMarker: "-",
      emDelimiter: "*",
    });
    converter.remove(["script", "style", "noscript", "template"]);
  }
  return converter;
}

/** At most `max` bytes of the body, and whether there were more. */
async function readCapped(response: Response, max: number): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { bytes: new Uint8Array(), cut: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      cut = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, cut };
}

/** `bytes` decoded with the charset `type` names, else UTF-8. */
function decode(bytes: Uint8Array, type: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** Whether an untyped body starts like HTML. */
function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

/** Refuses `url` when its host is, or resolves to, a loopback, private or link-local address. */
async function refusePrivate(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) !== 0 ? [host] : (await lookup(host, { all: true })).map(({ address }) => address);
  const near = addresses.find(isPrivateAddress);
  if (near !== undefined) {
    throw new Error(`${url.href} is a private address (${near}); this workspace's web reads refuse those`);
  }
}

/** Whether `address` (IPv4 or IPv6) is loopback, private, link-local, unique-local, CGNAT or unspecified. */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped !== undefined) return isPrivateAddress(mapped);
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168)
    );
  }
  const lower = address.toLowerCase();
  return (
    lower === "::" || lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || /^fe[89ab]/.test(lower)
  );
}

/** Declares `https://` and `http://`. */
export function web(ctx: Context, options: WebOptions = {}): void {
  const reader = new WebReader(options);
  for (const scheme of ["https", "http"]) {
    ctx.agents.uri(scheme, { description: WEB_DESCRIPTION, read: (uri, call) => reader.read(uri, call.signal) });
  }
}
