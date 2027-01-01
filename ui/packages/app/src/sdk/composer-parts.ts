/**
 * What window modules add to the chat composer (`omfp.composer(part)`): a panel above a thread's composer, a button
 * among its buttons, the same two for the draft thread's composer, and whether the part holds the composer now — a held
 * thread composer gives its place to the part's panel (only `thread.abort` stays registered), a held draft is
 * read-only. With no part the composer is the core's alone. The flavor's live voice is one (its mic and live panel).
 */

import type { ThreadState } from "@omfp/core";
import { type ComponentType, useSyncExternalStore } from "react";

/** What a part's thread components get. */
export interface ComposerPartProps {
  readonly threadId: string;
  readonly state: ThreadState;
}

/** What a part's draft components get. */
export interface DraftPartProps {
  /** The draft's message is being sent: nothing may start. */
  readonly disabled: boolean;
  /** Resolves once the draft's message is complete (the images being read are in). */
  ready(): Promise<unknown>;
}

/** One part of the composer. */
export interface ComposerPart {
  /** Names the part among the composer's (its React key): unique per window. */
  readonly id: string;
  /** Above the thread's composer (its queue chips below), shown whether or not the part holds the composer. */
  readonly Panel?: ComponentType<ComposerPartProps>;
  /** Among the thread composer's buttons. */
  readonly Button?: ComponentType<ComposerPartProps>;
  /** Above the draft thread's composer (UI-2178). */
  readonly DraftPanel?: ComponentType<DraftPartProps>;
  /** Among the draft thread composer's buttons. */
  readonly DraftButton?: ComponentType<DraftPartProps>;
  /** Whether the part holds the composer of `threadId` (`undefined`: the draft thread's) now. */
  holds?(threadId: string | undefined): boolean;
  /** Keep the draft editable but prevent creation while a part is still composing its first message (UI-2196). */
  blocksDraftStart?(): boolean;
  /** Calls `listener` whenever {@link ComposerPart.holds} may answer otherwise; returns its removal. */
  subscribe?(listener: () => void): () => void;
}

/** The composer's parts, in the order they were added. */
export class ComposerParts {
  #parts: readonly ComposerPart[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribe = new Map<ComposerPart, () => void>();

  /** Adds `part`; returns its removal. */
  add(part: ComposerPart): () => void {
    this.#parts = [...this.#parts, part];
    const unsubscribe = part.subscribe?.(() => this.#emit());
    if (unsubscribe !== undefined) {
      this.#unsubscribe.set(part, unsubscribe);
    }
    this.#emit();
    return () => {
      if (!this.#parts.includes(part)) {
        return;
      }
      this.#parts = this.#parts.filter((known) => known !== part);
      this.#unsubscribe.get(part)?.();
      this.#unsubscribe.delete(part);
      this.#emit();
    };
  }

  readonly getSnapshot = (): readonly ComposerPart[] => this.#parts;

  readonly draftStartBlocked = (): boolean => this.#parts.some((part) => part.blocksDraftStart?.() === true);

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Whether a part holds the composer of `threadId` (`undefined`: the draft thread's). */
  holds(threadId: string | undefined): boolean {
    return this.#parts.some((part) => part.holds?.(threadId) === true);
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}

/** The composer's parts now. */
export function useComposerParts(parts: ComposerParts): readonly ComposerPart[] {
  return useSyncExternalStore(parts.subscribe, parts.getSnapshot);
}

/** Whether a part holds the composer of `threadId` (`undefined`: the draft thread's), followed. */
export function useComposerHeld(parts: ComposerParts, threadId: string | undefined): boolean {
  return useSyncExternalStore(parts.subscribe, () => parts.holds(threadId));
}
