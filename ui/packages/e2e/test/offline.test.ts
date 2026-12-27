/** Reopens cached browser destinations as new documents while their daemon is stopped. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { startDaemon } from "../../daemon/src/index.ts";
import { webBundle } from "../src/journey.ts";
import { initFile, JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1600, UI-1601, UI-1602, UI-1603
test(
  "the home screen and separate installed app destinations reopen before the daemon, then a draft goes live",
  async () => {
    const journey = await start("offline", {
      size: { width: 390, height: 780 },
      home: {
        "alpha/.omfp/init.ts": initFile(`
  ctx.widgets.define("reader", "../reader.tsx");
  ctx.views.define("reader", { title: "Reader", layout: "./widgets/reader" });
  ctx.views.define("board", { title: "Board", layout: "omfp:chat" });
  ctx.views.define("writing", { title: "Writing", layout: "omfp:chat" });`),
        "alpha/reader.tsx": `import { label } from "./label";
export default function Reader() { return <p>{label}: {window.localStorage.getItem("reader-copy") ?? "empty"}</p>; }`,
        "alpha/label.ts": `export const label = "Reader copy";`,
      },
    });
    const { session, origin } = journey;
    await session.executeAsync(`
const done = arguments[arguments.length - 1];
const worker = navigator.serviceWorker;
if (worker.controller) done(true);
else worker.addEventListener('controllerchange', () => done(!!worker.controller), { once: true });`);
    // A fragment-only navigation would not rerun startup on the already open home page.
    await session.navigate("about:blank");
    await session.navigate(`${origin}/#workspace=alpha&view=writing`);
    // The stand-in composer is laid out at opacity zero (UI-223). Only this workspace declares Writing,
    // so the test cannot navigate away on a placeholder or send through it when the daemon returns.
    const composer = '[data-testid=view][data-view="writing"] [data-testid=composer-input]';
    const connectedComposer = `[data-views=daemon] ${composer}`;
    await journey.element(connectedComposer);
    const reader = `${origin}/app/alpha/reader?name=Reading`;
    const board = `${origin}/app/alpha/board?full=1`;
    await session.execute(`localStorage.setItem('reader-copy', 'last saved item');`);
    await session.navigate(reader);
    await journey.element('[data-testid=view][data-view="reader"] p', "Reader copy: last saved item");
    await session.navigate(board);
    await journey.element('[data-testid=view][data-view="board"]');
    await session.navigate("about:blank");
    await journey.daemon.stop();

    await session.navigate(reader);
    await journey.element('[data-testid=view][data-view="reader"] p', "Reader copy: last saved item");
    expect(await session.execute(`return document.querySelector('link[rel=manifest]')?.getAttribute('href');`)).toBe(
      "/app/alpha/reader/manifest.webmanifest?name=Reading",
    );
    await journey.element("[data-testid=connection-banner]");
    await session.navigate("about:blank");
    await session.navigate(board);
    await journey.element('[data-testid=view][data-view="board"]');
    await session.navigate("about:blank");
    await session.navigate(`${origin}/`);
    await journey.type(`[data-views=cache] ${composer}`, "written offline", { enter: true });
    await journey.element("[data-testid=send][disabled], [data-testid=send][aria-disabled=true]");

    const daemon = await startDaemon({
      dataDir: join(journey.dir, "data"),
      home: journey.home,
      port: journey.daemon.port,
      token: journey.daemon.token,
      webDir: await webBundle(),
      userInit: join(journey.dir, "config", "init.ts"),
      model: { faux: new URL("../src/faux.ts", import.meta.url).pathname },
    });
    try {
      await journey.connected();
      // The restored layout can be replaced when the live workspace arrives. Read and send from that form.
      await journey.element(connectedComposer);
      expect(await session.execute("return document.querySelector(arguments[0]).value;", [connectedComposer])).toBe(
        "written offline",
      );
      await journey.click("[data-views=daemon] [data-testid=send]:not([disabled]):not([aria-disabled=true])");
      await journey.element("[data-testid=message]", "written offline");
    } finally {
      await daemon.stop();
    }
  },
  JOURNEY_MS,
);
