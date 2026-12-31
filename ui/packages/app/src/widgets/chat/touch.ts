/**
 * Whether the window's primary pointer is a finger, and whether it also types without keys (UI-421, UI-1273, UI-2110):
 * followed live, as a tablet docks a keyboard.
 */

import { IOS_CHANGED, iosApp } from "omfp/sdk";
import { useSyncExternalStore } from "react";

const COARSE_POINTER = "(pointer: coarse)";

function coarse(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(COARSE_POINTER).matches;
}

function subscribe(changed: () => void): () => void {
  if (typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(COARSE_POINTER);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
}

/** `(pointer: coarse)`: a touch screen, for the size of its controls and its gestures. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribe, coarse, () => false);
}

function keyboard(): boolean {
  return iosApp(window)?.keyboard === true;
}

function subscribeKeyboard(changed: () => void): () => void {
  window.addEventListener(IOS_CHANGED, changed);
  return () => window.removeEventListener(IOS_CHANGED, changed);
}

/**
 * A touch screen that types on its on-screen keyboard, which has no modifiers and no hardware Enter. An iPad's pointer
 * stays coarse with a keyboard attached and no page can see that keyboard, so the iOS app says it (UI-2110).
 */
export function useTouchTyping(): boolean {
  const attached = useSyncExternalStore(subscribeKeyboard, keyboard, () => false);
  return useCoarsePointer() && !attached;
}
