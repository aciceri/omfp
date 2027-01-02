/**
 * The web app's entry: the access token (UI-002), one client over the page's own origin, the host with per-frame
 * snapshots (UI-012), and the frame; or, at `/kit`, the component gallery (UI-173). A browser's window registers the
 * service worker, which shows its notifications where `new Notification` cannot and the daemon's pushes (UI-1013);
 * the desktop app's window does not. Styles: the kit's tokens, its built-in themes
 * (UI-510) and components, then the app's and the widgets' own (all token-driven, UI-091), each followed by its boring
 * skin (UI-794); the daemon's user theme comes last (`/theme.css`, see `theme/theme.ts`).
 */

import "@omfp/kit/tokens.css";
import "@omfp/kit/themes.css";
import "@omfp/kit/kit.css";
import "@omfp/kit/boring.css";
import "./styles.css";
import "./widgets/chat/chat.css";
import "./boring.css";

import { connect, MOBILE_LIVENESS, webSocketConnector } from "@omfp/client";
import { hasNativeWebViews } from "@omfp/kit";
import { INDEX_TOPIC } from "@omfp/protocol";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { TokenScreen } from "./frame/dialogs.tsx";
import { browserDoor } from "./frame/door.ts";
import { browserDraftStorage, clearReloadDrafts } from "./frame/draft-storage.ts";
import { Frame } from "./frame/frame.tsx";
import { browserNotifications } from "./frame/notifications.ts";
import { browserPush } from "./frame/push.ts";
import { registerServiceWorker } from "./frame/service-worker.ts";
import { browserUpdates, restoreDrafts } from "./frame/updates.ts";
import { onWake } from "./frame/wake.ts";
import { Gallery } from "./gallery/gallery.tsx";
import { isGalleryPath } from "./gallery/params.ts";
import { CodeCopying } from "./sdk/copy-code.tsx";
import { createHost, OmfpProvider } from "./sdk/index.ts";
import { tellConnection, tellPlace } from "./sdk/ios-app.ts";
import { WORKSPACE_APP } from "./sdk/keys.ts";
import { applyLaunch, openApp } from "./sdk/launch.ts";
import { clearLaunchCache } from "./sdk/launch-cache.ts";
import { browserImporter } from "./sdk/modules.ts";
import { openModus } from "./sdk/modus.ts";
import { followPlace, restorePlace } from "./sdk/place.ts";
import { OFFLINE_WIDGET_PREFIX } from "./view/offline-widget.ts";
import { appRoute, takeLaunch } from "./vm/launch.ts";
import { TOKEN_KEY, takeToken } from "./vm/token.ts";

/** The client name recorded as provenance. */
const CLIENT_NAME = "omfp/web";

/** `localStorage`, or none where the page may not use it (private mode). */
function pageStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** The daemon's WebSocket on the origin that served the page. */
function socketUrl(): string {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${window.location.host}/api/ws`;
}

function clearLoginState(storage: Storage | undefined): void {
  clearLaunchCache(storage);
  clearReloadDrafts(storage);
}

function Root(): ReactNode {
  const [token, setToken] = useState(() => {
    const storage = pageStorage();
    const previous = storage?.getItem(TOKEN_KEY);
    const token = takeToken({ location: window.location, history: window.history, storage });
    if (token !== (previous ?? undefined)) clearLoginState(storage);
    return token;
  });
  // Bumped on every submitted token, so the same token can be tried again.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (token === undefined) tellConnection(window, "unauthenticated");
  }, [token]);
  const submit = (value: string) => {
    const storage = pageStorage();
    if (storage?.getItem(TOKEN_KEY) !== value) clearLoginState(storage);
    storage?.setItem(TOKEN_KEY, value);
    setToken(value);
    setAttempt((count) => count + 1);
  };
  if (token === undefined) {
    return <TokenScreen rejected={false} onSubmit={submit} />;
  }
  return <Connection key={attempt} token={token} onToken={submit} />;
}

/** One connection with `token` while mounted; the token screen again when the daemon refuses it. */
function Connection({ token, onToken }: { token: string; onToken: (token: string) => void }): ReactNode {
  const [{ host, client, updates, restored }] = useState(() => openHost(token));
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void restored.then(() => setReady(true));
    host.frames.start();
    const release = host.topics.retain(INDEX_TOPIC);
    const stopWaking = onWake({ window, document }, () => client.wake());
    return () => {
      stopWaking();
      release();
      host.frames.stop();
      client.close();
    };
  }, [host, client, restored]);
  const kind = useSyncExternalStore(host.frames.subscribe, () => host.frames.getSnapshot().connection.kind);
  useEffect(() => tellConnection(window, kind), [kind]);
  const rejected = kind === "unauthenticated";
  useEffect(() => {
    const storage = pageStorage();
    if (rejected && storage?.getItem(TOKEN_KEY) === token) clearLoginState(storage);
  }, [rejected, token]);
  if (rejected) {
    return <TokenScreen rejected onSubmit={onToken} />;
  }
  // Mount the composers and the auto-reload check only after the device has returned this window's drafts.
  if (!ready) return null;
  return (
    <OmfpProvider host={host}>
      <CodeCopying>
        <Frame
          door={door}
          updates={updates}
          {...(notifications === undefined ? {} : { notifications })}
          {...(push === undefined ? {} : { push })}
        />
      </CodeCopying>
    </OmfpProvider>
  );
}

function openHost(token: string) {
  const client = connect({
    connector: webSocketConnector(socketUrl()),
    token,
    client: CLIENT_NAME,
    liveness: MOBILE_LIVENESS,
  });
  const storage = pageStorage();
  // `#thread=`, `#workspace=`, `#view=`, `#prompt=`, `#modus=`: what the window opens on (`omfp desktop`, UI-214, UI-218); a
  // view's app (`/app/<workspace>/<view>`, `?full=1` for a full one) opens on its view at every load (UI-1008, UI-1021).
  const launch = takeLaunch({ location: window.location, history: window.history });
  const app = appRoute(window.location.pathname, window.location.search);
  const cacheStorage =
    storage === undefined
      ? undefined
      : {
          getItem: (key: string) => (storage.getItem(TOKEN_KEY) === token ? storage.getItem(key) : null),
          setItem: (key: string, value: string) => {
            if (storage.getItem(TOKEN_KEY) === token) storage.setItem(key, value);
          },
        };
  const importWidget = worker?.importWidget ?? browserImporter;
  const host = createHost(client, {
    ...(storage === undefined ? {} : { storage }),
    ...(app?.standalone === true ? { standaloneApp: app } : {}),
    importer: async (url) => {
      // A stale tab may still have the previous alias in memory after another tab changes the login, and environments
      // without a service worker (such as WKWebView) cannot serve offline aliases locally (UI-1981).
      if (url.startsWith(OFFLINE_WIDGET_PREFIX) && (worker === undefined || storage?.getItem(TOKEN_KEY) !== token)) {
        throw new Error("Offline widget is not available");
      }
      return importWidget(url);
    },
    ...(hasNativeWebViews()
      ? {}
      : {
          browserStartup: {
            ...(app === undefined ? {} : { app }),
            ...(cacheStorage === undefined ? {} : { storage: cacheStorage }),
          },
        }),
  });
  openModus(host, { launch: launch?.modus, app: app?.view, session: window.sessionStorage });
  if (app !== undefined) {
    openApp(host, app);
  } else if (new URLSearchParams(window.location.search).get("standalone") === "1") {
    // A malformed standalone destination must not restore an unrelated conversation.
    host.window.set(WORKSPACE_APP, { viewId: "" });
  } else {
    // Without a thread or workspace to launch on, the window opens where the last one was (UI-1102); a view's app
    // never moves it.
    if (launch?.thread === undefined && launch?.workspace === undefined) {
      restorePlace(host, window.sessionStorage);
    }
    if (launch !== undefined) {
      applyLaunch(host, launch);
    }
    followPlace(host, window.sessionStorage, (place) => tellPlace(window, place));
  }
  const drafts = browserDraftStorage(storage, token);
  const updates = browserUpdates({
    document,
    location: window.location,
    history: window.history,
    storage: drafts,
    takeOver: () => worker?.takeOver() ?? Promise.resolve(),
  });
  return { host, client, updates, restored: restoreDrafts(host, drafts) };
}

const container = document.getElementById("root");
if (container === null) {
  throw new Error("index.html has no #root");
}
// `/kit`: the component gallery (UI-173), without a connection.
const gallery = isGalleryPath(window.location.pathname);
// One service worker, notification port and push per page, whatever the connections (UI-1013). Insecure origins have
// no `serviceWorker`.
const worker = gallery
  ? undefined
  : registerServiceWorker({
      serviceWorker: "serviceWorker" in navigator ? navigator.serviceWorker : undefined,
      desktop: hasNativeWebViews(),
    });
const notifications = gallery ? undefined : browserNotifications(worker);
const door = browserDoor({ location: window.location, fetch: (url, init) => window.fetch(url, init) });
const push = browserPush(worker, pageStorage());
createRoot(container).render(gallery ? <Gallery search={window.location.search} /> : <Root />);
