/**
 * What a window says about updates (UI-1870, UI-1871, UI-1873, UI-1874, UI-2122). Outdated, it reloads by itself while nobody
 * looks at it or when it only just opened, and otherwise offers to. It says when an update waits for a restart, and
 * after its own reload offers the way back.
 */

import { Button } from "@omfp/kit";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { reportError, reportSuccess, useCommand, useHost, useIndex, useSupports } from "../sdk/index.ts";
import { isPageOutdated } from "../sdk/release.tsx";
import { strings } from "../strings/index.ts";
import { hasDrafts, ReloadFailure, type Updates } from "./updates.ts";

/** A page this young shows nothing its user could lose. */
const JUST_OPENED_MS = 10_000;

export function UpdateNotice({ updates }: { readonly updates: Updates }): ReactNode {
  const host = useHost();
  const { release } = useIndex();
  const canUndo = useSupports("releases.undo");
  const text = strings.shell.updates;
  const opened = useRef(performance.now());
  /** The user asked for the change that comes: its page needs no second question. */
  const asked = useRef(false);
  const leaving = useRef(false);
  const [status, setStatus] = useState<"ready" | "leaving" | "reloadFailed" | ReloadFailure["reason"]>("ready");

  const served = release?.web ?? null;
  const outdated = isPageOutdated(updates.mark, release);

  const reload = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    setStatus("leaving");
    updates.reload(host).catch((error: unknown) => {
      leaving.current = false;
      setStatus(error instanceof ReloadFailure ? error.reason : "reloadFailed");
    });
  }, [updates, host]);

  const undo = useCallback(() => {
    asked.current = true;
    host.client.call("releases.undo", {}).catch((error: unknown) => {
      asked.current = false;
      reportError(host, error);
    });
  }, [host]);

  /** The page the daemon served when this one arrived from a reload; `undefined` before it is known. */
  const cameFor = useRef<string>(undefined);
  useEffect(() => {
    if (updates.arrived && served !== null) cameFor.current ??= served;
    if (!outdated || updates.previous) return;
    // A page that reloaded for this version and still got an old copy: asking beats reloading forever.
    const missed = cameFor.current === served;
    const consider = () => {
      const young = !updates.arrived && performance.now() - opened.current < JUST_OPENED_MS;
      if (asked.current || (!missed && (young || updates.hidden()) && !hasDrafts(host))) reload();
    };
    consider();
    return updates.onVisibility(consider);
  }, [outdated, served, updates, host, reload]);

  const thanked = useRef(false);
  useEffect(() => {
    if (!updates.arrived || served === null || outdated || thanked.current) return;
    thanked.current = true;
    reportSuccess(host, text.done, canUndo ? undo : undefined);
  }, [updates, served, outdated, host, text, canUndo, undo]);

  useCommand({
    id: "omfp.undoUpdate",
    title: text.undoCommand,
    aliases: ["undo-update"],
    enabled: () => canUndo,
    run: undo,
  });

  if (outdated) {
    const failed = status !== "ready" && status !== "leaving";
    return (
      <div
        className="omfp-banner"
        role={failed ? "alert" : "status"}
        data-tone={failed ? "error" : undefined}
        data-testid="update-notice"
      >
        {failed ? text[status] : updates.previous ? text.previous : text.ready}{" "}
        {updates.previous && canUndo && (
          <Button size="sm" variant="primary" onPress={undo} data-testid="update-undo">
            {text.undo}
          </Button>
        )}{" "}
        <Button
          size="sm"
          variant={updates.previous ? "secondary" : "primary"}
          isPending={status === "leaving"}
          onPress={reload}
          data-testid="update-reload"
        >
          {updates.previous ? text.tryAgain : text.reload}
        </Button>
      </div>
    );
  }
  const pending = release?.pending ?? null;
  if (pending === null) return null;
  return (
    <div className="omfp-banner" role="status" data-testid="update-waiting">
      {text.waiting(pending.title)}{" "}
      <Button
        size="sm"
        variant="secondary"
        onPress={() => {
          asked.current = true;
          host.client.call("releases.restart", {}).catch((error: unknown) => {
            asked.current = false;
            reportError(host, error);
          });
        }}
        data-testid="update-restart"
      >
        {text.restart}
      </Button>
    </div>
  );
}
