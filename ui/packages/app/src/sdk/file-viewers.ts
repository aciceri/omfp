/**
 * Read-only text previews contributed by window modules (UI-1264). Every window owns its registrations; a workspace's
 * last matching contribution wins over the user's, and removing it restores the preceding contribution.
 */

import type { FileContent } from "@omfp/protocol";
import type { ComponentType } from "react";

/** Why a viewer cannot show a file (UI-569): a message and the one-based line to show in the source. */
export interface FileViewerFailure {
  readonly message: string;
  readonly line: number;
}

export interface FileViewerProps {
  readonly file: FileContent;
  readonly content: string;
  readonly onError: (failure: FileViewerFailure) => void;
}

export interface FileViewer {
  /** The extensions this viewer handles, without the dot, case-insensitive. */
  readonly extensions: readonly string[];
  /** Identifies the kind of preview on its `data-viewer` attribute. */
  readonly name: string;
  /** The toggle's label. */
  readonly label: string;
  readonly View: ComponentType<FileViewerProps>;
}

interface Entry {
  readonly viewer: FileViewer;
  readonly extensions: ReadonlySet<string>;
  readonly workspaceId: string | undefined;
}

export class FileViewers {
  readonly #entries = new Set<Entry>();
  readonly #listeners = new Set<() => void>();

  add(viewer: FileViewer, workspaceId: string | undefined): () => void {
    // Each run owns a distinct registration, even when it reloads the same module and viewer object.
    const entry: Entry = {
      viewer: { ...viewer },
      extensions: new Set(viewer.extensions.map((extension) => extension.toLowerCase())),
      workspaceId,
    };
    this.#entries.add(entry);
    this.#emit();
    return () => {
      if (this.#entries.delete(entry)) this.#emit();
    };
  }

  get(extension: string | undefined, workspaceId: string | undefined): FileViewer | undefined {
    if (extension === undefined) return undefined;
    let user: FileViewer | undefined;
    let workspace: FileViewer | undefined;
    for (const entry of this.#entries) {
      if (!entry.extensions.has(extension)) continue;
      if (entry.workspaceId === undefined) user = entry.viewer;
      else if (entry.workspaceId === workspaceId) workspace = entry.viewer;
    }
    return workspace ?? user;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #emit(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
