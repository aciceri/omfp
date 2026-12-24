/**
 * The first run (UI-500..UI-504, UI-1737, UI-1765): on a fresh install Pi may have no model it can use until
 * the user logs in. The window asks the daemon how many models omp can use (`auth.status`, PRT-140) and follows the
 * count on the `index` topic (PRT-141); with none and no thread selected, the main area welcomes the user and offers
 * the login instead of a view of empty panels. With usable models, or while the count is unknown, nothing changes.
 */

import { Button, Wordmark } from "@omfp/kit";
import { type ReactNode, useEffect, useState } from "react";
import {
  DRAFT_THREAD,
  reportError,
  requestLogin,
  useConnection,
  useHost,
  useSnapshot,
  useSupports,
  useWindowState,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { LOGIN_RUN } from "./login.tsx";

const text = strings.shell.welcome;

/**
 * Whether the main area shows the welcome (UI-500): omp has no usable model and no thread is selected. While the
 * index does not know the count, asks `auth.status` once per connection (UI-502); the daemon publishes its answer on
 * the index, and a failed check changes nothing.
 */
export function useWelcome(selectedThread: string | undefined, enabled = true): boolean {
  const host = useHost();
  const connection = useConnection();
  const models = useSnapshot((snapshot) => snapshot.index.models);
  const connected = connection.kind === "connected" ? connection.hello.connection : undefined;
  const [draft] = useWindowState(DRAFT_THREAD);
  const native = useSupports("harnesses.create");
  const status = useSupports("auth.status");
  const check = enabled && status;
  const unknown = models === null;
  useEffect(() => {
    if (!check || connected === undefined || !unknown) {
      return;
    }
    host.client.call("auth.status", {}).catch(() => {
      // omp could not start (e.g. it is missing): the frame stays as it is, and a thread's start says why.
    });
  }, [host, connected, check, unknown]);
  return check && models === 0 && selectedThread === undefined && !(draft && native);
}

/** Where omp reads API keys (`auth.status`'s `keysFile`, PRT-140), asked once when the welcome shows, and the check
 * that looks for usable models again once the user added one: `undefined` until the daemon answers. */
function useKeys(): { file: string | undefined; checking: boolean; none: boolean; check: () => void } {
  const host = useHost();
  const [file, setFile] = useState<string | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [none, setNone] = useState(false);
  useEffect(() => {
    let live = true;
    host.client.call("auth.status", {}).then(
      (status) => live && setFile(status.keysFile),
      () => {
        // The welcome still offers the login.
      },
    );
    return () => {
      live = false;
    };
  }, [host]);
  const check = () => {
    setChecking(true);
    host.client.call("auth.status", { recheck: true }).then(
      (status) => {
        setChecking(false);
        setNone(status.models === 0);
      },
      (error: unknown) => {
        setChecking(false);
        reportError(host, error);
      },
    );
  };
  return { file, checking, none, check };
}

/** The welcome (UI-500, UI-501, UI-1765): Pi provider setup and the route to a separate CLI profile where offered. */
export function Welcome(): ReactNode {
  const host = useHost();
  const [run] = useWindowState(LOGIN_RUN);
  const canLogIn = useSupports("auth.login");
  const native = useSupports("harnesses.create");
  const keys = useKeys();
  return (
    <section className="omfp-welcome" data-testid="welcome" aria-labelledby="omfp-welcome-title">
      <Wordmark className="omfp-welcome__mark" aria-hidden="true" />
      <h1 id="omfp-welcome-title" className="omfp-welcome__title">
        {text.title}
      </h1>
      <p className="omfp-welcome__why" data-testid="welcome-why">
        {native ? text.withProfiles : text.why}
      </p>
      {canLogIn && (
        <Button
          variant="primary"
          isPending={run !== undefined}
          onPress={() => requestLogin(host)}
          data-testid="welcome-login"
        >
          {text.logIn}
        </Button>
      )}
      {keys.file !== undefined && (
        <div className="omfp-welcome__keys" data-testid="welcome-keys">
          <p>
            {text.keysBefore}
            <code data-testid="welcome-keys-example">{text.keysExample}</code>
            {text.keysIn}
            <code data-testid="welcome-keys-file">{keys.file}</code>
            {text.keysAfter}
          </p>
          <Button variant="quiet" isPending={keys.checking} onPress={keys.check} data-testid="welcome-keys-check">
            {text.checkAgain}
          </Button>
          {keys.none && !keys.checking && <p data-testid="welcome-keys-none">{text.stillNone}</p>}
        </div>
      )}
    </section>
  );
}
