/** In-memory window storage for persistence tests; no browser storage or preload needed. */

import type { KeyValueStorage } from "../../src/sdk/window-store.ts";

export class MemoryStorage implements KeyValueStorage {
  readonly #items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#items.set(key, value);
  }
}
