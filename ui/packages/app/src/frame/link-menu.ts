/** Web addresses under a context click (UI-2162). A link's destination wins over its visible label. */
import { webFrameUrl } from "@omfp/kit";

/** Exclude sentence punctuation and unmatched closing brackets. Keep balanced paths and IPv6 hosts. */
function addressLength(value: string): number {
  let round = 0;
  let square = 0;
  let end = 0;
  for (const char of value) {
    if (char === "(") round++;
    if (char === "[") square++;
    if ((char === ")" && --round < 0) || (char === "]" && --square < 0)) break;
    end += char.length;
  }
  while (end > 0 && /[.,;:!?}]/.test(value.charAt(end - 1))) end--;
  return end;
}

/** Plain prompts and inline code have no anchor. Only consider the text actually under the pointer. */
function plainAddress(element: Element, { clientX: x, clientY: y }: MouseEvent): string | undefined {
  if (!element.closest("[data-omfp-message], .omfp-prose")) return undefined;
  const caret = document.caretPositionFromPoint?.(x, y);
  const legacy = caret ? undefined : document.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? legacy?.startContainer;
  const offset = caret?.offset ?? legacy?.startOffset;
  if (!(node instanceof Text) || !element.contains(node) || offset === undefined) return undefined;
  for (const match of node.data.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const start = match.index;
    if (start > offset) break;
    if (start + match[0].length < offset) continue;
    const end = start + addressLength(match[0]);
    if (end < offset) continue;
    // A caret can land at the nearest word even in the blank part of a line.
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    for (const box of range.getClientRects()) {
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return range.toString();
    }
  }
  return undefined;
}

/** Keep a checked absolute address for the menu's lifetime. Never resolve an internal reference against the daemon. */
export function linkAt(element: Element, event?: MouseEvent): string | undefined {
  const raw = element.closest("a[href]")?.getAttribute("href") ?? (event && plainAddress(element, event));
  const url = webFrameUrl(raw, location.origin);
  return url.ok ? url.href : undefined;
}
