/**
 * The kind of scrollbars the engine draws (UI-1102), on `<html data-scrollbars="classic|overlay">`. Classic scrollbars
 * take room beside the content; overlay ones (macOS with auto-hiding scrollbars, phones) take none. The kit styles
 * scrollbars thin only under `data-scrollbars="classic"`: giving `::-webkit-scrollbar` a size turns an overlay scrollbar
 * into an always visible classic one, so overlay scrollbars must be left alone.
 *
 * The kind is measured, not guessed from the platform: a probe that scrolls, out of sight, with the native scrollbars
 * (the attribute is removed while it is measured, so the kit's styling does not apply to it).
 */

export const SCROLLBARS_ATTRIBUTE = "data-scrollbars";

export type ScrollbarKind = "classic" | "overlay";

/** The kind of scrollbars whose gutter, the room a scrollbar takes beside the content, is `gutter` pixels. */
export function scrollbarKind(gutter: number): ScrollbarKind {
  return gutter > 0 ? "classic" : "overlay";
}

/** Measures the engine's native scrollbars and marks `root` with their kind. */
export function markScrollbars(root: HTMLElement): ScrollbarKind {
  const document = root.ownerDocument;
  root.removeAttribute(SCROLLBARS_ATTRIBUTE);
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:absolute;top:-10000px;left:-10000px;width:100px;height:100px;overflow:scroll;visibility:hidden";
  document.body.append(probe);
  const kind = scrollbarKind(probe.offsetWidth - probe.clientWidth);
  probe.remove();
  root.setAttribute(SCROLLBARS_ATTRIBUTE, kind);
  return kind;
}
