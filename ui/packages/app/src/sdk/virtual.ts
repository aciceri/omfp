/**
 * The virtualizer of the widgets' long lists (`@tanstack/react-virtual`, UI-042), which measures only rows that are
 * laid out (UI-2174).
 *
 * The library reads a row's size from its element and takes 0 px for one without a layout box (`display: none` on it or
 * above it). A list hidden while mounted, as the chat behind a phone's other area (UI-204), then loses the sizes of its
 * rendered rows, and worse: told of those zeros before it is told its own viewport is gone, it renders again at once,
 * finds room for more rows, mounts them hidden, measures 0 px again, and so walks through the whole list, one nested
 * React update per step. Past React's limit of 50 that is "Maximum update depth exceeded", which takes the widget down.
 * A hidden row has no size to report: it keeps the size already known.
 */

import {
  measureElement,
  type ReactVirtualizer,
  useVirtualizer as useLibraryVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual";

/**
 * A row's size for a virtualizer's `measureElement` option: what the library measures, unless that is 0 px for an
 * element without a layout box, which keeps the size already known for its row (measured earlier, else its estimate).
 * A row laid out 0 px tall is that tall.
 */
export function measureLaidOut<TScroll extends Element | Window, TItem extends Element>(
  element: TItem,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScroll, TItem>,
): number {
  const size = measureElement(element, entry, instance);
  if (size !== 0 || element.getClientRects().length > 0) {
    return size;
  }
  const index = instance.indexFromElement(element);
  return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index);
}

/** The library's `useVirtualizer`, measuring with {@link measureLaidOut} unless `options` bring their own measure. */
export function useVirtualizer<TScroll extends Element, TItem extends Element>(
  options: Parameters<typeof useLibraryVirtualizer<TScroll, TItem>>[0],
): ReactVirtualizer<TScroll, TItem> {
  return useLibraryVirtualizer<TScroll, TItem>({ measureElement: measureLaidOut, ...options });
}
