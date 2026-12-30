/** Electron's import permissions (UI-1728). Serve an isolated panel that exports a Markdown blob and asks for audio. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../../daemon/src/kernel/daemon.ts";
import { remoteIndexMethod } from "../../../protocol/src/remote-index.ts";
import { type Cdp, cdp, isolated, onVirtualDisplay, shellCommand, temporary, until, WEB } from "./harness.ts";

onVirtualDisplay();

// spec: UI-1728
test("the shown import exports Markdown and can ask for microphone permission", async () => {
  const home = temporary();
  const panel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<script>
   addEventListener("message",async event=>{
     if(event.source!==parent)return;
     const link=document.createElement("a");
     link.download="export.md";
     link.href=URL.createObjectURL(new Blob(["# Notes"],{type:"text/markdown;charset=utf-8"}));
     document.body.append(link);
     link.click();
     await navigator.mediaDevices.getUserMedia({audio:true});
   });
   onload=()=>parent.postMessage("ready","*");
 </script>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
  const origin = `http://127.0.0.1:${panel.port}`;
  const method = remoteIndexMethod(origin, "docs");
  const userInit = join(home.path, "init.ts");
  const row = {
    name: "docs",
    machine: "build",
    origin,
    workspaceId: "ws",
    online: true,
    threads: [{ id: "peer", title: "Publish", needsAttention: false, settled: true, updatedAt: 1 }],
  };
  writeFileSync(
    userInit,
    `import flavor from "@omfp/flavor";
 export default ctx=>{ctx.plugin(flavor);ctx.methods.define("${method}",()=> (${JSON.stringify(row)}));}`,
  );
  const daemon = await startDaemon({ dataDir: join(home.path, "daemon"), webDir: WEB, userInit });
  const base = `http://127.0.0.1:${daemon.port}`;
  const data = join(home.path, "desktop");
  const shell = Bun.spawn(
    shellCommand(
      ["desktop", "--connect", base, "--token", daemon.token, "--data-dir", data],
      ["--remote-debugging-port=0", "--use-fake-device-for-media-stream"],
    ),
    { env: isolated(home.path), stdout: "ignore", stderr: "inherit" },
  );
  let page: Cdp | undefined;
  try {
    const path = join(data, "electron", "DevToolsActivePort");
    const port = await until(
      "DevTools",
      () => existsSync(path) && Number(readFileSync(path, "utf8").split("\n")[0]),
      60000,
    );
    const target = await until("app", async () => {
      const pages = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())) as {
        url: string;
        webSocketDebuggerUrl: string;
      }[];
      return pages.find((p) => p.url.startsWith(base));
    });
    const app = await cdp(target.webSocketDebuggerUrl);
    page = app;
    await until("import", () =>
      app.evaluate("document.querySelector('.omfp-thread-row')?.innerText.includes('Publish')"),
    );
    await app.evaluate(`new Promise(resolve=>{
    addEventListener("message",e=>{if(e.data==="ready"&&e.origin==="${origin}")resolve(true)});
    document.querySelector(".omfp-thread-row").click();
  })`);
    await app.evaluate(
      `document.querySelector("iframe[data-omfp-remote]").contentWindow.postMessage("export","${origin}")`,
      true,
    );
    const exportPath = join(home.path, "Downloads", "export.md");
    await until("remote export", () => existsSync(exportPath));
    expect(readFileSync(exportPath, "utf8")).toBe("# Notes");
    await until("microphone prompt", () =>
      app.evaluate(`document.querySelector('[data-testid="guest-media-dialog"]')?.textContent.includes("${origin}")`),
    );
  } finally {
    page?.close();
    shell.kill("SIGTERM");
    await shell.exited;
    await daemon.stop();
    panel.stop(true);
    home.dispose();
  }
}, 120000);
