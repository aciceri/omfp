import { createContext, type HTMLAttributes, type ReactNode, useContext, useMemo, useRef } from "react";
import { cx } from "./class.ts";

/** Draws what a window offers for a block of code, such as a button that copies it; once per block, whose text at the
 * time `text` reads. */
export type CodeAction = (text: () => string) => ReactNode;

/** What every code block inside offers for its text, in its top-right corner (UI-2198). */
export const CodeActionScope = createContext<CodeAction | undefined>(undefined);

export interface CodeBlockProps extends HTMLAttributes<HTMLPreElement> {
  /** Reads the block's whole text, of which it may show a part. */
  text: () => string;
  /** Named in the block's top-right corner. */
  language?: string | undefined;
}

/** The frame of a block of code (UI-166) around its `<code>`: in the top-right corner stand its language (`data-lang`,
 * drawn by kit.css) and what the window offers for its text. */
export function CodeBlock({ text, language, className, children, ...props }: CodeBlockProps): ReactNode {
  const action = useContext(CodeActionScope);
  const read = useRef(text);
  read.current = text;
  // One element for good: a reply being written renders its blocks again with every chunk.
  const offer = useMemo(
    // The last line break is the block's own: pasted into a terminal, it would run the command at once.
    () => action?.(() => read.current().replace(/\r?\n$/, "")),
    [action],
  );
  return (
    <pre {...props} className={cx("omfp-code omfp-code--block", className)} data-lang={language}>
      {children}
      {offer !== undefined && <span className="omfp-code__action">{offer}</span>}
    </pre>
  );
}
