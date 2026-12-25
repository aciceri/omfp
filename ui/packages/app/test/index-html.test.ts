/**
 * L1: the bundle's `index.html` (build.ts): import map, styles, the user theme last, the favicon (UI-222) and the web
 * app manifest (UI-425).
 */

import { describe, expect, test } from "bun:test";
import { indexHtml, webManifest } from "../index-html.ts";

const html = indexHtml({
  importMap: { imports: { react: "/react-1.js" } },
  styles: ["/main-1.css"],
  main: "/main-1.js",
});
// A template's content is inert: happy-dom does not try to load the stylesheets.
const template = document.createElement("template");
template.innerHTML = html;
const head = template.content;

describe("index.html", () => {
  // spec: UI-222
  test("links the logo's π as the SVG favicon with a 32 px PNG fallback", () => {
    expect(
      [...head.querySelectorAll("link[rel=icon]")].map((link) => [
        link.getAttribute("href"),
        link.getAttribute("type"),
        link.getAttribute("sizes"),
      ]),
    ).toEqual([
      ["/icon-32.png", "image/png", "32x32"],
      ["/icon.svg", "image/svg+xml", "any"],
    ]);
  });

  // spec: UI-425
  test("links a web app manifest that installs the app standalone, with its 192 and 512 px icons", () => {
    expect(head.querySelector("link[rel=manifest]")?.getAttribute("href")).toBe("/manifest.webmanifest");
    const manifest = webManifest();
    expect([manifest.id, manifest.start_url, manifest.scope, manifest.display]).toEqual(["/", "/", "/", "standalone"]);
    expect(manifest.icons.map((icon) => [icon.src, icon.type, icon.sizes])).toEqual([
      ["/app-icon-192.png", "image/png", "192x192"],
      ["/app-icon-512.png", "image/png", "512x512"],
    ]);
  });

  // spec: UI-1008
  test("links the manifest with the very tag the daemon points at a view's app's own", () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">');
  });

  // spec: UI-091
  test("the import map and the bundle's CSS come before the user theme, which wins", () => {
    expect([
      head.querySelector("script[type=importmap]")?.textContent,
      [...head.querySelectorAll("link[rel=stylesheet]")].map((link) => link.getAttribute("href")),
      head.querySelector("link[data-omfp-theme]")?.getAttribute("href"),
      html.includes('<script type="module" src="/main-1.js"></script>'),
    ]).toEqual(['{"imports":{"react":"/react-1.js"}}', ["/main-1.css", "/theme.css"], "/theme.css", true]);
  });

  // spec: UI-424, UI-1885
  test("the viewport follows the on-screen keyboard: it resizes the layout, not only the visual viewport", () => {
    expect(head.querySelector("meta[name=viewport]")?.getAttribute("content")).toBe(
      "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, interactive-widget=resizes-content",
    );
  });

  // spec: UI-676
  test("sets no Content-Security-Policy, so web frames (omfp:web) of any http(s) site load", () => {
    expect(head.querySelectorAll("meta[http-equiv]").length).toBe(0);
    expect(html.toLowerCase()).not.toContain("content-security-policy");
  });
});
