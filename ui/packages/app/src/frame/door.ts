/**
 * What may stand before the daemon (UI-1851): a server that lets only signed-in browsers through. A WebSocket it
 * refuses looks to the page like a daemon that is away, so the page asks over HTTP. Nothing here knows who runs that
 * server or how one signs in: opening the page is what leads there.
 */

import { MANIFEST_NAME } from "../../index-html.ts";

/** The way from the page to the daemon. */
export interface Door {
  /** Whether a server before the daemon wants a sign-in; `false` also when nothing answers. */
  readonly signInNeeded: () => Promise<boolean>;
  /** Leaves the page for the sign-in, which is expected to lead back. */
  readonly signIn: () => void;
}

/** A query parameter the service worker does not know, so it leaves the request to the network (UI-1600). */
const PAST_THE_CACHE = "sign-in";

/** The door of the page's own origin. */
export function browserDoor(page: {
  readonly location: Pick<Location, "href" | "assign">;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
}): Door {
  return {
    signInNeeded: async () => {
      const url = new URL(`/${MANIFEST_NAME}?${PAST_THE_CACHE}`, page.location.href);
      try {
        const response = await page.fetch(url.href, {
          cache: "no-store",
          credentials: "same-origin",
          redirect: "manual",
        });
        // The daemon gives this file to anyone and never redirects it: either answer is somebody else's.
        return response.status === 401 || response.type === "opaqueredirect";
      } catch {
        return false;
      }
    },
    signIn: () => {
      const url = new URL(page.location.href);
      url.searchParams.set(PAST_THE_CACHE, "1");
      page.location.assign(url.href);
    },
  };
}
