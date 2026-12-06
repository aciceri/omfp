/** Shared by the core file widget: a path's extension, a versioned raw URL and the file bar. */

import type { FileContent } from "@omfp/protocol";
import { Chip, Icon } from "omfp/kit";
import type { ReactNode } from "react";

/** The extension of the file `path` names, in lower case; `undefined` without one (`notes/.wav`, `a.b/clip`). */
export function extension(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
}

/** The file's raw URL `base` with its hash, so a changed file loads again. */
export function versionedUrl(base: string, hash: string): string {
  return `${base}?v=${encodeURIComponent(hash)}`;
}

/** The bar over a file: its path and repository, then `children` (its actions). */
export function FileBar({ file, children }: { file: FileContent; children?: ReactNode }): ReactNode {
  return (
    <div className="omfp-file__bar" data-testid="file-bar">
      <span className="omfp-file__path">
        <Icon name="file" className="omfp-file__icon" />
        {typeof file.root === "string" && <Chip>{file.root}</Chip>}
        <span data-testid="file-path">{file.path}</span>
      </span>
      {children}
    </div>
  );
}
