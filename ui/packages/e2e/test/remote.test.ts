/** A native remote conversation in the same window, with two daemons and one sidebar (UI-1727). */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../daemon/src/index.ts";
import { client } from "../../daemon/test/kernel/support.ts";
import { webBundle } from "../src/journey.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1727, UI-1728, UI-1729, PRT-634
test(
  "chat across daemons without a second login and keep drafts across workspace changes",
  async () => {
    const j = await start("import", { folders: ["local"] });
    const workspace = join(j.dir, "docs");
    mkdirSync(join(workspace, ".omfp"), { recursive: true });
    writeFileSync(
      join(workspace, ".omfp", "init.ts"),
      `export default ctx=>{
      ctx.widgets.define("peer-info","./info.tsx");
      ctx.views.define("peer-view",{title:"Peer view",layout:["row",{},"omfp:chat","peer-info"]});
    }`,
    );
    writeFileSync(
      join(workspace, ".omfp", "info.tsx"),
      `import {useCurrentWorkspaceId} from "omfp/sdk";
      export default function Info(){return <p data-testid="peer-info">{useCurrentWorkspaceId()}</p>}`,
    );
    const init = join(j.dir, "config", "init.ts");
    const peerInit = join(j.dir, "peer-init.ts");
    const flavor = 'import flavor from "@omfp/flavor"; export default ctx=>{ctx.plugin(flavor);';
    writeFileSync(peerInit, `${flavor}ctx.keys.bind("g h","view.switch","default");}`);
    const peer = await startDaemon({
      dataDir: join(j.dir, "peer"),
      workspaces: [workspace],
      userInit: peerInit,
      webDir: await webBundle(),
      model: { faux: new URL("../src/faux.ts", import.meta.url).pathname },
    });
    const c = client(peer);
    let stopped = false;
    try {
      const { workspaces } = await c.call("workspaces.list", {});
      const docs = workspaces[0];
      if (!docs) throw new Error("Missing peer workspace");
      await c.call("threads.create", { workspace: { id: docs.id }, title: "Publish", prompt: "hello peer" });
      const origin = `http://127.0.0.1:${peer.port}`;
      const tokenFile = join(j.dir, "peer-token");
      writeFileSync(tokenFile, peer.token);
      writeFileSync(
        init,
        `${flavor}ctx.keys.bind("g h","view.switch","peer-view");ctx.workspaces.remote("docs",${JSON.stringify({ origin, machine: "build", tokenFile })});}`,
      );
      await j.call("workspaces.reload_init", {});
      // Exercise the real on-demand session before opening an imported conversation (UI-1729).
      await j.element(".omfp-thread-row", "Publish");
      await j.session.execute("document.querySelector('[data-testid=remote-archive]').click()");
      await j.click("[data-testid=remote-archived-toggle]");
      await j.click("[data-testid=remote-restore]");
      await j.gone("[data-testid=remote-archived-toggle]");
      await j.click(".omfp-thread-row", "Publish");
      const panel = "[data-testid=remote-workspace]";
      const input = `${panel} [data-testid=composer-input]`;
      await j.element(`${panel} [data-testid=message]`, "you said hello peer");
      expect(await j.session.execute("return document.querySelectorAll('[data-testid=left-column]').length")).toBe(1);
      expect(await j.session.execute("return !!document.querySelector('iframe,[data-testid=token-input]')")).toBe(
        false,
      );
      expect(await j.session.execute("return JSON.stringify(localStorage)")).not.toContain(peer.token);
      await j.type(input, "from the panel", { enter: true });
      await j.element(`${panel} [data-testid=message]`, "you said from the panel");
      await j.type(input, "keep me");
      await j.click("[data-testid=add-thread]");
      await j.gone(panel);
      await j.type("[data-testid=composer-input]", "local draft");
      await j.click(".omfp-thread-row", "Publish");
      await j.element(`${panel} [data-testid=message]`, "you said from the panel");
      const draft = async (selector: string) =>
        j.session.execute("const el=document.querySelector(arguments[0]); return el.value ?? el.innerText", [selector]);
      expect(await draft(input)).toBe("keep me");
      // A local shortcut conflicting with the peer user keymap opens a view and widget defined only on the peer.
      await j.element(`${panel} [data-testid=mode-view]`, "Peer view");
      await j.session.execute("document.activeElement?.blur();");
      await j.keys("gh");
      await j.element(`${panel} [data-testid=peer-info]`, docs.id);
      await j.screenshot("remote");
      await j.call("workspaces.reload_init", {});
      await j.element(`${panel}:not([inert]) [data-testid=message]`, "you said from the panel");
      expect(await draft(input)).toBe("keep me");
      c.close();
      await peer.stop();
      stopped = true;
      await j.element(`${panel} [data-testid=connection-banner]`);
      await j.element("[data-testid=remote-workspace][inert]");
      await j.element(".omfp-thread-row:disabled", "Publish");
      await j.click("[data-testid=add-thread]");
      await j.gone("[data-testid=remote-workspace]");
      expect(await draft("[data-testid=composer-input]")).toBe("local draft");
      expect(await j.session.execute("return location.origin")).toBe(j.origin);
    } finally {
      c.close();
      if (!stopped) await peer.stop();
    }
  },
  JOURNEY_MS,
);
