/** Built-in widgets shipped as folders: `<name>` ← `src/widgets/<folder>`, with `part` as the entry's default export
 * when the folder's own entry is another widget. A flavor's widgets ship with it (`@omfp/flavor`'s `src/widgets/`). */
export const BUILTINS: readonly { name: string; folder: string; part?: { file: string; exportName: string } }[] = [
  { name: "header", folder: "header" },
  { name: "file", folder: "file" },
  { name: "chat", folder: "chat" },
  { name: "thinking", folder: "chat", part: { file: "chat.tsx", exportName: "ThinkingWidget" } },
  { name: "transcript", folder: "chat", part: { file: "transcript.tsx", exportName: "TranscriptWidget" } },
  { name: "interactions", folder: "chat", part: { file: "interactions.tsx", exportName: "InteractionsWidget" } },
  { name: "composer", folder: "chat", part: { file: "composer.tsx", exportName: "ComposerWidget" } },
];
