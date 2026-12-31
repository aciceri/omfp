/** What can cross a reload (UI-1872, UI-2123). Read the original tab format and the device copy through the same
 * decoders. Only composer keys can be installed. An invalid destination must never fall back to another account. */

import { decode, isObject } from "@omfp/core";
import { DefaultSelection, HarnessOption, NativeModelId } from "@omfp/protocol";
import {
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  type Draft,
  type DraftThread,
  draftKey,
  NO_DEFAULT_ACCOUNT,
} from "../sdk/keys.ts";
import type { WindowKey, WindowStore } from "../sdk/window-store.ts";
import { isEmpty } from "../vm/composer.ts";
import { splitModel } from "../vm/header.ts";
import type { DraftSnapshot } from "./draft-storage.ts";

const PREFIX = "draft/";

/** Earlier releases also stashed the draft's account and pending image reads under this prefix. */
function messageField(name: string): WindowKey<Draft> | undefined {
  if (name === DRAFT_MESSAGE.name) return DRAFT_MESSAGE;
  if (name === DRAFT_READS.name || name === NO_DEFAULT_ACCOUNT.name || !name.startsWith(PREFIX)) return;
  const id = name.slice(PREFIX.length);
  return id === "" ? undefined : draftKey(id);
}

export function snapshot(window: WindowStore): DraftSnapshot {
  const thread = window.get(DRAFT_THREAD);
  const drafts = window.entries(PREFIX).flatMap(([name]) => {
    const key = messageField(name);
    if (!key) return [];
    const draft = window.get(key);
    return isEmpty(draft) && draft.pastes.length === 0 ? [] : [Object.freeze([name, draft] as const)];
  });
  return Object.freeze({ drafts: Object.freeze(drafts), ...(thread && { thread }) });
}

/** Composers replace their values on every edit. Recheck after asynchronous work, including added or removed drafts. */
export function unchanged(before: DraftSnapshot, window: WindowStore): boolean {
  const after = snapshot(window);
  return (
    before.thread === after.thread &&
    before.drafts.length === after.drafts.length &&
    before.drafts.every(([key, draft], i) => key === after.drafts[i]?.[0] && draft === after.drafts[i]?.[1])
  );
}

const { str, int, optional, bounded, struct, where } = decode;
const nonempty = where(str, (text) => text.length > 0);
const readImage = struct({
  type: decode.oneOf(["image"]),
  data: str,
  mimeType: where(str, (type) => type.startsWith("image/")),
});
const readPaste = struct({ id: where(int, (n) => n > 0), text: str });
const readFile = struct({ name: str, path: nonempty, size: where(int, (n) => n >= 0) });
const readMessage = struct({
  text: str,
  images: bounded((value) => Object.freeze(readImage(value)), 4096),
  pastes: bounded((value) => Object.freeze(readPaste(value)), 4096),
  files: optional(bounded((value) => Object.freeze(readFile(value)), 4096)),
});
const destination = struct({
  workspaceId: nonempty,
  model: optional(str),
  thinkingLevel: optional(str),
  pi: optional(where(decode.bool, (pi) => pi)),
  harness: optional(HarnessOption),
  selection: optional(DefaultSelection),
});

function readThread(value: unknown): DraftThread {
  const { pi, harness, selection, ...choice } = destination(value);
  if (selection !== undefined) {
    const model = choice.model === undefined ? undefined : splitModel(choice.model);
    if (!model || !harness || model.provider !== harness.identity.kind) decode.fail();
    NativeModelId(model.modelId);
  }
  if (harness) {
    if (pi) decode.fail();
    Object.freeze(harness.identity);
    return Object.freeze({ ...choice, harness: Object.freeze(harness), ...(selection && { selection }) });
  }
  return Object.freeze(pi ? { ...choice, pi: true as const } : choice);
}

function readEntry(value: unknown): readonly [string, Draft] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return decode.fail();
  const name = str(value[0]);
  if (!messageField(name)) return;
  return Object.freeze([name, Object.freeze(readMessage(value[1]))] as const);
}

/** Validate before committing as well as after decoding so we never leave with an unreadable snapshot. */
export function readSnapshot(value: unknown): DraftSnapshot {
  if (!isObject(value)) return decode.fail();
  const entries = bounded(readEntry, 4096)(value.drafts);
  const drafts = Object.freeze(entries.filter((entry) => entry !== undefined));
  const thread = value.thread === undefined ? undefined : readThread(value.thread);
  if (!thread && drafts.some(([name]) => name === DRAFT_MESSAGE.name)) return decode.fail();
  return Object.freeze({ drafts, ...(thread && { thread }) });
}

export function installSnapshot(window: WindowStore, kept: DraftSnapshot): void {
  if (kept.thread) window.set(DRAFT_THREAD, kept.thread);
  for (const [name, draft] of kept.drafts) {
    const field = messageField(name);
    if (field) window.set(field, draft);
  }
}
