/**
 * The first run (UI-500..UI-505): on a fresh install omp has no model it can use, so every thread start fails until
 * the user logs in. The window asks the daemon how many models omp can use (`auth.status`, PRT-140) and follows the
 * count on the `index` topic (PRT-141); with none and no thread selected, the main area welcomes the user and offers
 * the login instead of a view of empty panels, and the copy of standalone omp's logins when it holds some. With usable
 * models, or while the count is unknown, nothing changes.
 */

import { Button, Wordmark } from "@omfp/kit";
import type { OmpLogin } from "@omfp/protocol";
import { type ReactNode, useEffect, useId, useState } from "react";
import {
  reportError,
  requestLogin,
  useConnection,
  useHost,
  useSnapshot,
  useSupports,
  useWindowState,
  windowKey,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { importOffer } from "../vm/login.ts";
import { IMPORT_RUN, importLogins, LOGIN_RUN } from "./login.tsx";

const text = strings.shell.welcome;

/**
 * Whether the main area shows the welcome (UI-500): omp has no usable model and no thread is selected. While the
 * index does not know the count, asks `auth.status` once per connection (UI-502); the daemon publishes its answer on
 * the index, and a failed check changes nothing.
 */
export function useWelcome(selectedThread: string | undefined): boolean {
  const host = useHost();
  const connection = useConnection();
  const models = useSnapshot((snapshot) => snapshot.index.models);
  const connected = connection.kind === "connected" ? connection.hello.connection : undefined;
  const unknown = models === null;
  useEffect(() => {
    if (connected === undefined || !unknown) {
      return;
    }
    host.client.call("auth.status", {}).catch(() => {
      // omp could not start (e.g. it is missing): the frame stays as it is, and a thread's start says why.
    });
  }, [host, connected, unknown]);
  return models === 0 && selectedThread === undefined;
}

/**
 * Standalone omp's logins the window could copy (`auth.importable`), asked on the connection whose `system.hello`
 * answer is `hello`: a new connection is a new answer even when the daemon reuses its connection number.
 */
interface Importable {
  readonly hello: object;
  readonly providers: readonly OmpLogin[];
}

const IMPORTABLE = windowKey<Importable | undefined>("importable", undefined);

/**
 * Standalone omp's logins (UI-505): asked with `auth.importable` once per connection while the welcome shows; none
 * until the daemon answers, none when it fails, and an answer from an earlier connection is dropped.
 */
function useImportable(): readonly OmpLogin[] {
  const host = useHost();
  const connection = useConnection();
  const supported = useSupports("auth.importable");
  const hello = connection.kind === "connected" ? connection.hello : undefined;
  const [importable] = useWindowState(IMPORTABLE);
  useEffect(() => {
    if (hello === undefined || !supported || host.window.get(IMPORTABLE)?.hello === hello) {
      return;
    }
    host.window.set(IMPORTABLE, { hello, providers: [] });
    host.client.call("auth.importable", {}).then(
      ({ providers }) =>
        host.window.set(IMPORTABLE, (asked) => (asked?.hello === hello ? { ...asked, providers } : asked)),
      () => {
        // Standalone omp could not tell (e.g. its export failed): the welcome offers the login only.
      },
    );
  }, [host, hello, supported]);
  return importable !== undefined && importable.hello === hello ? importable.providers : [];
}

/** The welcome's offer to copy standalone omp's `logins` (UI-505), busy while a copy runs; the note describes it. */
function ImportOffer({ logins }: { readonly logins: readonly OmpLogin[] }): ReactNode {
  const host = useHost();
  const [running] = useWindowState(IMPORT_RUN);
  const offer = importOffer(logins);
  const note = useId();
  return (
    <>
      <Button
        isPending={running}
        onPress={() => void importLogins(host)}
        aria-describedby={note}
        data-testid="welcome-import"
      >
        {offer.button}
      </Button>
      <p id={note} className="omfp-welcome__note" data-testid="welcome-import-note">
        {offer.note}
      </p>
    </>
  );
}

/** Where omp reads API keys (`auth.status`'s `keysFile`, DMN-914), asked once when the welcome shows, and the check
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

/** The welcome (UI-500, UI-501, UI-505): why nothing can start yet, the login that fixes it, the copy of standalone
 * omp's logins when it holds some, and the file an API key goes in with the check that finds it (DMN-914). */
export function Welcome(): ReactNode {
  const host = useHost();
  const [run] = useWindowState(LOGIN_RUN);
  const canLogIn = useSupports("auth.login");
  const importable = useImportable();
  const keys = useKeys();
  return (
    <section className="omfp-welcome" data-testid="welcome" aria-labelledby="omfp-welcome-title">
      <Wordmark className="omfp-welcome__mark" aria-hidden="true" />
      <h1 id="omfp-welcome-title" className="omfp-welcome__title">
        {text.title}
      </h1>
      <p className="omfp-welcome__why" data-testid="welcome-why">
        {text.why}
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
      {importable.length > 0 && <ImportOffer logins={importable} />}
      {keys.file !== undefined && (
        <div className="omfp-welcome__keys" data-testid="welcome-keys">
          <p>
            {text.keysBefore}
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
