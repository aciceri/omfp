/**
 * Builds the documentation site into `<website>/docs` (the website's output: `OMFP_SITE_OUT`, else
 * `../site/dist`), after the website's own build. The "For agents" pages are generated first, into
 * `src/content/docs/agents/` (not versioned), from what the daemon serves at `omfp://` (`readUri`): the docs index and
 * every resource it lists (the docs of `ui/packages/daemon/docs`, the keymap, the views schema, the method catalogue
 * with one page per method an agent may call). Which methods the daemon defines is read from a kernel with every
 * feature installed and never started, in a throwaway data directory.
 */

import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "astro";
import { METHODS_URL, notForAgents } from "../daemon/src/features/agents/catalog.ts";
import { BUILTIN_URL, DOCS_URL, KEYMAP_URL, readUri, VIEWS_SCHEMA_URL } from "../daemon/src/features/agents/uris.ts";
import { FEATURES } from "../daemon/src/features/index.ts";
import { daemonVersions } from "../daemon/src/kernel/daemon.ts";
import { Kernel } from "../daemon/src/kernel/kernel.ts";
import { METHODS } from "../protocol/src/index.ts";

const root = import.meta.dir;
const repository = join(root, "../../..");
const outDir = join(process.env.OMFP_SITE_OUT || join(root, "../site/dist"), "docs");
const agents = join(root, "src/content/docs/agents");
const SOURCE = "https://github.com/aciceri/omfp/blob/master/ui/packages";

/** The protocol methods this daemon defines. */
async function definedMethods(): Promise<Set<string>> {
  const versions = await daemonVersions();
  const dataDir = await mkdtemp(join(tmpdir(), "omfp-docs-"));
  const kernel = new Kernel({
    daemon: { dataDir },
    versions,
    paths: { dataDir, home: undefined, userInit: undefined, configDir: undefined },
    workspaces: [],
    model: undefined,
    threadHost: new URL("../daemon/src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../daemon/src/hosts/workspace.ts", import.meta.url),
    userHost: new URL("../daemon/src/hosts/user.ts", import.meta.url),
    timing: { deadlineMs: 10_000, heartbeatMs: 2_000, maxRestarts: 0, restartWindowMs: 60_000 },
    log: () => {},
  });
  try {
    kernel.install(FEATURES);
    return new Set(METHODS.filter((method) => kernel.methods.has(method)));
  } finally {
    await kernel.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
}

interface Page {
  title: string;
  description: string;
  /** Where the content comes from, for the page's edit link. */
  source: string;
  body: string;
  slug?: string;
  order?: number;
}

/**
 * A Markdown page with Starlight frontmatter; the served text's own `# title` (the first heading of the body, after
 * the note) gives way to the page title.
 */
async function writePage(file: string, page: Page): Promise<void> {
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(page.title)}`,
    `description: ${JSON.stringify(page.description)}`,
    `editUrl: ${JSON.stringify(page.source)}`,
    ...(page.slug === undefined ? [] : [`slug: ${JSON.stringify(page.slug)}`]),
    ...(page.order === undefined ? [] : ["sidebar:", `  order: ${page.order}`]),
    "---",
    "",
  ];
  const path = join(agents, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${frontmatter.join("\n")}${page.body.replace(/^# .*\n+/m, "").trimEnd()}\n`);
}

/** What the daemon serves at `uri`, as Markdown (a JSON resource as a code block). */
function served(uri: string, defined: Set<string>): string {
  const { text, contentType } = readUri(uri, { defined: (method) => defined.has(method), webDir: undefined });
  return contentType === "application/json" ? `\`\`\`json\n${text.trimEnd()}\n\`\`\`\n` : text;
}

/** A note saying where agents read the page. */
function servedAt(uri: string): string {
  return `:::note[Served to agents]\nThe daemon serves this page to every agent as \`${uri}\` (they read it with \`read\`).\n:::\n\n`;
}

/** The source file of an `omfp://` resource, for its edit link. */
function sourceOf(uri: string): string {
  const doc = uri.startsWith(`${DOCS_URL}/`) ? uri.slice(DOCS_URL.length + 1) : undefined;
  if (doc !== undefined) return `${SOURCE}/daemon/docs/${doc}.md`;
  if (uri === KEYMAP_URL) return `${SOURCE}/daemon/docs/keymap-defaults.json`;
  if (uri === VIEWS_SCHEMA_URL) return `${SOURCE}/daemon/docs/views.schema.json`;
  return `${SOURCE}/daemon/src/features/agents/uris.ts`;
}

/**
 * One page per resource the `omfp://docs` index lists, in its order: the docs under `agents/<name>`, the others
 * under their path (`omfp://keymap` at `agents/keymap`), the method catalogue at `agents/protocol` with one page per
 * method under `agents/methods/`. The built-in widgets' sources need the web bundle and are left out.
 */
async function generateAgentPages(): Promise<void> {
  const defined = await definedMethods();
  await rm(agents, { recursive: true, force: true });
  const index = served(DOCS_URL, defined);
  await writePage("index.md", {
    title: "Docs for agents",
    description: "The index of the omfp:// resources the daemon serves agents.",
    source: sourceOf(DOCS_URL),
    body: `${servedAt(DOCS_URL)}${index}`,
    order: 0,
  });
  const listed = [...index.matchAll(/^- (omfp:\/\/[\w./-]+) — ([^;\n]*)/gm)];
  for (const [position, [, uri = "", what = ""]] of listed.entries()) {
    if (uri.startsWith(BUILTIN_URL)) continue;
    const description = what.replace(/\.$/, "").replaceAll("`", "");
    if (uri === METHODS_URL) {
      await writeMethods(defined, description, position);
      continue;
    }
    const body = served(uri, defined);
    const path = uri.startsWith(`${DOCS_URL}/`) ? uri.slice(DOCS_URL.length + 1) : uri.slice("omfp://".length);
    await writePage(`${path.replace(/\.json$/, "")}.md`, {
      title: (/^# (.*)/m.exec(body)?.[1] ?? uri).replaceAll("`", ""),
      description,
      source: sourceOf(uri),
      body: `${servedAt(uri)}${body}`,
      order: position + 1,
    });
  }
}

/** The method catalogue, each method linked to its own page. */
async function writeMethods(defined: Set<string>, description: string, position: number): Promise<void> {
  const source = `${SOURCE}/protocol/src/generated.ts`;
  const list = served(METHODS_URL, defined).replace(
    /^- `([\w.]+)`/gm,
    (_line, method: string) => `- [\`${method}\`](/docs/agents/methods/${method}/)`,
  );
  await writePage("protocol.md", {
    title: "Protocol methods",
    description,
    source,
    body: `${servedAt(METHODS_URL)}${list}`,
    order: position + 1,
  });
  for (const method of METHODS) {
    if (!defined.has(method) || notForAgents(method) !== undefined) continue;
    const uri = `${METHODS_URL}/${method}`;
    await writePage(`methods/${method.replaceAll(".", "-")}.md`, {
      title: method,
      description: `The omfp protocol method ${method}: its params and result types.`,
      source,
      slug: `agents/methods/${method}`,
      body: `${servedAt(uri)}${served(uri, defined)}`,
    });
  }
}

await generateAgentPages();

process.env.ASTRO_TELEMETRY_DISABLED = "1";
// Astro moves files out of its cache into its output, so it builds next to the cache and the result is copied: the
// website's output may be on another file system.
const built = join(root, "dist");
await rm(built, { recursive: true, force: true });
await build({ root, outDir: built, logLevel: "warn" });
await copyFile(join(repository, "docs/brand/icon.svg"), join(built, "icon.svg"));
await rm(outDir, { recursive: true, force: true });
await cp(built, outDir, { recursive: true });
