/** A phone moves between two releases with a draft larger than session storage (UI-1871, UI-1872, UI-2122, UI-2123). */
import { afterEach, expect, test } from "bun:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../daemon/src/index.ts";
import { webBundle } from "../src/journey.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

for (const restart of ["tab", "app"] as const) {
  // spec: UI-1871, UI-1872, UI-2122, UI-2123
  test(
    `phone: update the ${restart} with two large images, get the same unsent draft back once`,
    async () => {
      const journey = await start(`update-drafts-${restart}`, { folders: ["alpha"] });
      const { session, origin } = journey;
      const screen = await phone(journey, 390, { mobile: true, height: 844 });
      try {
        await session.navigate(`${origin}/?open#workspace=alpha`);
        const field = "[data-testid=draft-thread-view] [data-testid=composer-input]";
        await journey.type(field, "Still writing");
        // Each PNG fits the composer without resizing. Together they exceed the tab's quota.
        await session.execute(`
        const input = document.querySelector('[data-testid=draft-thread-view] input[type=file]');
        const files = new DataTransfer();
        const canvas = document.createElement('canvas');
        canvas.width = 960;
        canvas.height = 900;
        const context = canvas.getContext('2d');
        const pixels = context.createImageData(canvas.width, canvas.height);
        let seed = 42;
        for (const name of ['one.png', 'two.png']) {
          for (let i = 0; i < pixels.data.length; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
          }
          context.putImageData(pixels, 0, 0);
          const bytes = Uint8Array.fromBase64(canvas.toDataURL().split(',')[1]);
          files.items.add(new File([bytes], name, {type: 'image/png'}));
        }
        input.files = files.files;
        input.dispatchEvent(new Event('change', {bubbles: true}));
      `);
        const images = async () => {
          await journey.until(
            "both draft images",
            "document.querySelectorAll('[data-testid=attachment] img').length === 2",
          );
          return session.execute(`
          return Promise.all([...document.querySelectorAll('[data-testid=attachment] img')].map(async img => {
            await img.decode();
            const bytes = new TextEncoder().encode(img.src);
            return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
          }));
        `);
        };
        const before = await images();
        expect(
          await session.execute(`
        const data = [...document.querySelectorAll('[data-testid=attachment] img')].map(img => img.src).join('');
        try { sessionStorage.setItem('test-size', data); } catch (e) { return e.name; }
        sessionStorage.removeItem('test-size');
        return 'fits';
      `),
        ).toBe("QuotaExceededError");

        const webDir = join(journey.dir, "updated");
        cpSync(await webBundle(), webDir, { recursive: true });
        const index = join(webDir, "index.html");
        // The native bridge can arrive after the initial render. A relaunched app gets a fresh tab.
        const bridge = "window.omfpIos = {windows: false}; window.dispatchEvent(new Event('omfp-ios-changed'));";
        if (restart === "app") await session.execute(bridge);
        writeFileSync(
          index,
          readFileSync(index, "utf8")
            .replace(
              "<head>",
              restart === "app" ? `<head><script>sessionStorage.clear(); ${bridge}</script>` : "<head>",
            )
            .replace(/name="omfp-release" content="[a-f0-9]+"/, 'name="omfp-release" content="ab12"'),
        );
        await journey.daemon.stop();
        const next = await startDaemon({
          dataDir: join(journey.dir, "data"),
          home: journey.home,
          port: journey.daemon.port,
          token: journey.daemon.token,
          webDir,
          userInit: join(journey.dir, "config", "init.ts"),
          model: { faux: new URL("../src/faux.ts", import.meta.url).pathname },
        });
        try {
          // Even a successful add can be rolled back. Stay in the editor until the transaction commits.
          await session.execute(`
          const add = IDBObjectStore.prototype.add;
          window.rolledBack = 0;
          window.allowCommit = () => { IDBObjectStore.prototype.add = add; };
          IDBObjectStore.prototype.add = function (...args) {
            const request = add.apply(this, args);
            request.onsuccess = () => { ++window.rolledBack; this.transaction.abort(); };
            return request;
          };
        `);
          for (let attempt = 1; attempt <= 3; attempt++) {
            await screen.tap("[data-testid=update-reload]");
            await journey.until(
              "one failed reload",
              "window.rolledBack === args[0] && document.querySelector('[data-testid=update-notice][role=alert]')",
              [attempt],
            );
          }
          expect(await journey.texts("[data-testid=update-notice][role=alert]")).toHaveLength(1);
          expect(await journey.texts("[data-testid=error]")).toHaveLength(0);
          expect(await images()).toEqual(before);
          expect(await session.execute("return document.querySelector(arguments[0]).value;", [field])).toBe(
            "Still writing",
          );
          await journey.screenshot("retry");
          await session.execute("window.allowCommit();");
          await screen.tap("[data-testid=update-reload]");
          await journey.gone("[data-testid=update-notice]");
          await journey.connected();
          expect(await session.execute("return document.querySelector('meta[name=omfp-release]').content;")).toBe(
            "ab12",
          );
          expect(await images()).toEqual(before);
          expect(
            await session.execute(`
          return new Promise((resolve, reject) => {
            const request = indexedDB.open('omfp.reloadDrafts');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const db = request.result;
              const count = db.transaction('windows').objectStore('windows').count();
              count.onsuccess = () => resolve(count.result);
              count.onerror = () => reject(count.error);
              db.close();
            };
          });
        `),
          ).toBe(0);
          expect(await session.execute("return document.querySelector(arguments[0]).value;", [field])).toBe(
            "Still writing",
          );
          await journey.screenshot("restored");
          await session.navigate(`${origin}/?another`);
          await journey.element(field);
          expect(await journey.texts("[data-testid=attachment]")).toHaveLength(0);
        } finally {
          await next.stop();
        }
      } finally {
        screen.close();
      }
    },
    JOURNEY_MS,
  );
}
