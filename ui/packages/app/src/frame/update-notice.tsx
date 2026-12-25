/**
 * What a window says about updates (UI-1870, UI-1871, UI-1873, UI-1874). Outdated, it reloads by itself while nobody
 * looks at it or when it only just opened, and otherwise offers to. It says when an update waits for a restart, and
 * after its own reload offers the way back.
 */

import { Button } from "@omfp/kit";
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import { reportError, reportSuccess, useCommand, useHost, useIndex, useSupports } from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { hasDrafts, type Updates } from "./updates.ts";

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

  const served = release?.web ?? null;
  const outdated = updates.mark !== null && served !== null && served !== updates.mark;

  const reload = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    updates.reload(host).catch(() => {
      leaving.current = false;
      reportError(host, text.tooMuchDraft);
    });
  }, [updates, host, text]);

  const undo = useCallback(() => {
    asked.current = true;
    host.client.call("releases.undo", {}).catch((error: unknown) => {
      asked.current = false;
      reportError(host, error);
    });
  }, [host]);

  useEffect(() => {
    if (!outdated || updates.previous) return;
    const consider = () => {
      // A page that just reloaded and is still outdated got an old copy: asking beats reloading forever.
      const young = !updates.arrived && performance.now() - opened.current < JUST_OPENED_MS;
      if (asked.current || ((young || updates.hidden()) && !hasDrafts(host))) reload();
    };
    consider();
    return updates.onVisibility(consider);
  }, [outdated, updates, host, reload]);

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
    return (
      <div className="omfp-banner" role="status" data-testid="update-notice">
        {updates.previous ? text.previous : text.ready}{" "}
        {updates.previous && canUndo && (
          <Button size="sm" variant="primary" onPress={undo} data-testid="update-undo">
            {text.undo}
          </Button>
        )}{" "}
        <Button
          size="sm"
          variant={updates.previous ? "secondary" : "primary"}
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
