/** Peer thread images (UI-1609). Unlike widgets and raw files, their URLs come in the blocks themselves, not hello. */

import type { Connector } from "@omfp/client";

/** Route image references at the connection boundary so SDK consumers, tool results and messages get the same URL.
 * The daemon can put image blocks at any depth (DMN-1697). Leave ordinary streaming frames untouched. */
export function peerConnector(connector: Connector, method: string): Connector {
  const prefix = `/api/peers/${encodeURIComponent(method)}`;
  function routeImages(text: string): string {
    if (!text.includes("/images/")) return text;
    try {
      return JSON.stringify(JSON.parse(text), (_, value: unknown) => {
        if (
          typeof value === "object" &&
          value !== null &&
          "type" in value &&
          value.type === "image" &&
          "url" in value &&
          typeof value.url === "string" &&
          /^\/images\/[\w-]+\/[^/]+\/[a-f0-9]{64}$/.test(value.url)
        ) {
          return { ...value, url: prefix + value.url };
        }
        return value;
      });
    } catch {
      // Let the client handle malformed frames as usual.
      return text;
    }
  }
  return (listener) => connector({ ...listener, received: (text) => listener.received(routeImages(text)) });
}
