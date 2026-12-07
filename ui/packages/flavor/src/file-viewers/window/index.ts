/** The flavor's file previews for Markdown, delimited tables and structured data (UI-560..UI-570, UI-1266). */

import { type FileViewer, type InitApi, strings } from "omfp/sdk";
import { MarkdownViewer } from "./markdown.tsx";
import { FILE_VIEWERS_CSS } from "./styles.ts";
import { CsvViewer, TsvViewer } from "./table.tsx";
import { JsonViewer, YamlViewer } from "./tree.tsx";

const { markdown, table, tree } = strings.shell.file.viewers;

const VIEWERS: readonly FileViewer[] = [
  { extensions: ["md", "markdown", "mdx"], name: "markdown", label: markdown, View: MarkdownViewer },
  { extensions: ["csv"], name: "table", label: table, View: CsvViewer },
  { extensions: ["tsv"], name: "table", label: table, View: TsvViewer },
  { extensions: ["json", "jsonc"], name: "tree", label: tree, View: JsonViewer },
  { extensions: ["yaml", "yml"], name: "tree", label: tree, View: YamlViewer },
];

export default function fileViewers(omfp: InitApi): void {
  const style = document.createElement("style");
  style.dataset.omfp = "file-viewers";
  style.textContent = FILE_VIEWERS_CSS;
  document.head.append(style);
  omfp.onCleanup(() => style.remove());
  for (const viewer of VIEWERS) omfp.fileViewer(viewer);
}
