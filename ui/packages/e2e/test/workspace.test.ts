// What a workspace's `.omfp/init.ts` declares, used from the window: a key binding running a window command, a
// command job run from its row with its output, a file edited and saved (and a stale save shown as a conflict),
// the canvas during an init reload (DMN-1918), and a thread renamed and archived from its header.

import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Journey } from "../src/journey.ts";
import { Keys } from "../src/webdriver.ts";
import { initFile, JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

test(
  "a key bound in init.ts runs its command",
  async () => {
    const journey = await start("keys", {
      home: {
        "alpha/.omfp/init.ts":
          initFile(`  ctx.views.define("garden", { title: "Garden", layout: ["row", {}, "omfp:chat"] });
  ctx.keys.bind("g h", "view.switch", "garden");`),
      },
    });
    await journey.openThread("alpha", "hi");
    await journey.element("[data-testid=view]");
    // The init file's view tab says it loaded, its key with it.
    await journey.element("[data-testid=mode-view]", "Garden");
    await journey.session.execute("document.activeElement?.blur();");
    await journey.keys("gh");
    await journey.element("[data-testid=view][data-view=garden]");
    await journey.screenshot("switched");
  },
  JOURNEY_MS,
);

test(
  "a job declared in init.ts runs from its row and shows its output",
  async () => {
    const journey = await start("jobs", {
      home: { "alpha/.omfp/init.ts": initFile(`  ctx.jobs.define("greet", { command: "echo hello-from-job" });`) },
    });
    const id = await journey.workspaceId("alpha");
    const section = `[data-testid=workspace-section][data-workspace-id="${id}"]`;
    await journey.click(`${section} [data-testid=jobs-toggle]`);
    await journey.click(`${section} [data-testid=job-side-row][data-job=greet] [data-testid=job-side-open]`);
    const row = "[data-testid=jobs] [data-testid=job-row][data-job=greet]";
    await journey.click(`${row} [data-testid=job-run]`);
    await journey.element(`${row} [data-testid=job-last-run][data-status=succeeded]`);
    const run = `${row} [data-testid=job-run-row][data-status=succeeded]`;
    await journey.click(`${run} [data-testid=job-run-output-toggle]`);
    await journey.element(`${run} [data-testid=job-run-output]`, "hello-from-job");
    await journey.screenshot("ran");
  },
  JOURNEY_MS,
);

// spec: DMN-974, DMN-1290, DMN-1918, UI-1000, UI-1120
test(
  "a window opened during a flavor reload can still load its canvas",
  async () => {
    const journey = await start("canvas-reload", { folders: ["alpha"] });
    const canvas = "[data-testid=canvas]";
    await journey.element(canvas);
    const ready = join(journey.dir, "loading");
    const resume = join(journey.dir, "resume");
    // Pause both hosts between disposing the old flavor and registering its replacement.
    writeFileSync(
      join(journey.dir, "config", "init.ts"),
      `import flavor from "@omfp/flavor";
import { appendFileSync, existsSync, watch } from "node:fs";
export default async (ctx) => {
  await new Promise(resolve => {
    const resume = ${JSON.stringify(resume)};
    const check = () => {
      if (existsSync(resume)) {
        watcher.close();
        resolve();
      }
    };
    const watcher = watch(${JSON.stringify(journey.dir)}, check);
    appendFileSync(${JSON.stringify(ready)}, ".");
    check();
  });
  ctx.plugin(flavor);
};\n`,
    );
    const openDuringReload = async () => {
      await journey.untilFile(ready, "..");
      await journey.session.navigate("about:blank");
      await journey.session.navigate(`${journey.origin}/#workspace=alpha`);
      await journey.element("[data-views=daemon] [data-testid=view]");
      await journey.gone("[data-testid=connection-banner]");
      const panel = '[data-views=daemon] [data-testid=view] [data-widget="omfp:canvas"]';
      expect(await journey.texts(panel)).toHaveLength(1);
      await journey.element(`${panel} :is(${canvas}, [data-testid=widget-error])`);
      await journey.screenshot("during");
      expect(await journey.texts(`${panel} ${canvas}`)).toHaveLength(1);
    };
    const results = await Promise.allSettled([
      journey.call("workspaces.reload_init", {}),
      openDuringReload().finally(() => writeFileSync(resume, "")),
    ]);
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (errors.length > 0) throw new AggregateError(errors, "The canvas must load while both hosts reload");
    await journey.element(canvas);
    await journey.screenshot("after");
  },
  JOURNEY_MS,
);

/** The editor of the file the window shows. */
const EDITOR = "[role=tabpanel] [data-testid=file] [data-testid=file-editor]";

// spec: UI-560, UI-1266, UI-1268
test(
  "the default flavor previews Markdown, and reloading can remove and restore the preview in the already open file",
  async () => {
    const journey = await start("file-viewers", { home: { "alpha/guide.md": "# Field notes\n" } });
    await journey.openThread("alpha", "read guide.md");
    await journey.openCall();
    await journey.click("[data-testid=tool-path-open]");
    await journey.click("[data-testid=file-tab]", "guide.md");
    const heading = "[role=tabpanel] [data-testid=file-viewer][data-viewer=markdown] h1";
    const style = 'style[data-omfp="file-viewers"]';
    await journey.element(heading, "Field notes");

    const config = join(journey.dir, "config");
    async function reload(fileViewers: boolean, custom = false): Promise<void> {
      writeFileSync(
        join(config, "init.ts"),
        `import flavor from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(flavor, { fileViewers: ${fileViewers} });
  ${custom ? 'ctx.window.load("./preview.tsx");' : ""}
};
`,
      );
      await journey.call("workspaces.reload_init", {});
    }
    await reload(false);
    await journey.element(`${EDITOR} .cm-content`, "# Field notes");
    await journey.gone("[role=tabpanel] [data-testid=file-view-toggle]");
    await journey.gone(style);
    const preview = join(config, "preview.tsx");
    writeFileSync(preview, "export default = ;\n");
    await reload(true, true);
    await journey.element("[data-testid=init-error][data-file=user]", "preview.tsx");
    // Check the preview and exactly one stylesheet in the same DOM observation: a module remount can remove the
    // style between WebDriver calls, even if the viewer and stylesheet were both present in the first call.
    await journey.element(`html:has(head > ${style}):not(:has(head > ${style} ~ ${style})) ${heading}`, "Field notes");

    // Repairing the same-scope module reruns it after the flavor, so the custom contribution wins.
    writeFileSync(
      preview,
      `export default (omfp) => {
  omfp.fileViewer({ extensions: ["md"], name: "custom", label: "Custom", View: () => <p>Custom preview</p> });
};
`,
    );
    await journey.element("[role=tabpanel] [data-testid=file-viewer][data-viewer=custom]", "Custom preview");
    await journey.gone("[data-testid=init-error]");
  },
  JOURNEY_MS,
);

/** The text the shown file's editor holds. */
async function editorText(journey: Journey): Promise<string> {
  return (await journey.session.execute(
    "return [...document.querySelectorAll(arguments[0])].map((line) => line.textContent).join('\\n');",
    [`${EDITOR} .cm-content .cm-line`],
  )) as string;
}

/** Leaves vim's insert mode and runs its ex command `command`. */
async function ex(journey: Journey, command: string): Promise<void> {
  await journey.keys(Keys.escape);
  await journey.element("[data-testid=mode-line][data-vim=normal]");
  await journey.keys(`:${command}`);
  await journey.keys(Keys.enter);
}

test(
  "a file is edited with vim keys and saved; a save over a change on disk shows the conflict and writes nothing",
  async () => {
    const journey = await start("edit", { home: { "alpha/notes.txt": "alpha\nbeta\n" } });
    const disk = join(journey.home, "alpha", "notes.txt");
    await journey.openThread("alpha", "read notes.txt");
    await journey.openCall();
    await journey.click("[data-testid=tool-path-open]");
    await journey.click("[data-testid=file-tab]", "notes.txt");
    await journey.click(`${EDITOR}[data-mode=view] .cm-content`);
    await journey.keys("i");
    await journey.element(`${EDITOR}[data-mode=edit]`);
    await journey.keys("mine");
    await journey.element(`${EDITOR} .cm-content`, "mine");
    const edited = await editorText(journey);
    await ex(journey, "w");
    await journey.untilFile(disk, edited);
    await journey.screenshot("saved");

    // Changed on disk while edited: the save is refused, the conflict shows, nothing is written.
    await journey.keys("i");
    await journey.element(`${EDITOR}[data-mode=edit]`);
    await journey.keys("more");
    writeFileSync(disk, "theirs\n");
    await journey.element("[data-testid=file] [data-testid=file-changed]");
    await ex(journey, "w");
    await journey.element("[data-testid=file] [data-testid=file-conflict]");
    expect(readFileSync(disk, "utf8")).toBe("theirs\n");
    await journey.screenshot("conflict");
    await journey.click("[data-testid=file-discard]");
    await journey.element(`${EDITOR}[data-mode=view]`);
    await journey.element(`${EDITOR} .cm-content`, "theirs");
  },
  JOURNEY_MS,
);

test(
  "a thread is renamed and archived from its header",
  async () => {
    const journey = await start("rename", { folders: ["alpha"] });
    const id = await journey.openThread("alpha", "hello");
    const row = `[data-testid=thread-row][data-thread-id="${id}"]`;
    await journey.element("[data-testid=message]", "you said hello");
    await journey.click("[data-testid=thread-header] [data-testid=header-more]");
    await journey.click("[data-testid=rename-thread]");
    await journey.element("[data-testid=title-input]");
    await journey.session.execute("document.querySelector('[data-testid=title-input]').select();");
    await journey.keys(`Garden plans${Keys.enter}`);
    await journey.element(row, "Garden plans");
    await journey.element("[data-testid=thread-title]", "Garden plans");
    await journey.click("[data-testid=thread-header] [data-testid=header-more]");
    await journey.click("[data-testid=archive-thread]");
    await journey.gone(row);
    await journey.element("[data-testid=archived-toggle]");
    await journey.screenshot("archived");
  },
  JOURNEY_MS,
);
