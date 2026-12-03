/**
 * Keeps this browser subscribed to the daemon's pushes on each connection and when notifications get allowed
 * (UI-1015), and `:push [on|off]` (`notifications.push`, UI-1016): turns push on or off for this browser, or without
 * an argument subscribes again, and reports how push stands here. A failed automatic subscription is kept in the
 * window's messages (UI-521), not shown as a toast. Nothing of it while the daemon has no push (`push.subscribe`).
 */

import { type ReactNode, useEffect } from "react";
import {
  errorMessage,
  reportError,
  reportSuccess,
  useCommand,
  useHost,
  useSnapshot,
  useSupports,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";
import { type PushBrowser, type PushState, syncPush, turnPushOff, turnPushOn } from "./push.ts";

const CHOICES = ["on", "off"];

export function PushCommand({ push }: { readonly push: PushBrowser | undefined }): ReactNode {
  const host = useHost();
  const connection = useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello.connection : undefined,
  );
  const supported = useSupports("push.subscribe");
  const text = strings.shell.push;
  useEffect(() => {
    if (push === undefined || connection === undefined || !supported) {
      return;
    }
    const sync = () => {
      syncPush(push, host.client).catch((error: unknown) =>
        host.notices.remember("error", text.failed(errorMessage(error))),
      );
    };
    sync();
    return push.onPermissionChange(sync);
  }, [push, connection, supported, host, text]);
  useCommand({
    id: "notifications.push",
    title: strings.shell.commands.push,
    aliases: ["push"],
    enabled: () => supported,
    args: (before) => (before.length === 0 ? CHOICES : []),
    run: async ([choice, ...rest]) => {
      if ((choice !== undefined && !CHOICES.includes(choice)) || rest.length > 0) {
        reportError(host, text.usage);
        return;
      }
      if (push === undefined) {
        reportError(host, text.unsupported);
        return;
      }
      let state: PushState;
      try {
        state =
          choice === "on"
            ? await turnPushOn(push, host.client)
            : choice === "off"
              ? await turnPushOff(push, host.client)
              : await syncPush(push, host.client);
      } catch (error) {
        reportError(host, text.failed(errorMessage(error)));
        return;
      }
      if (state === "on" || state === "off") {
        reportSuccess(host, text[state]);
      } else {
        reportError(host, text[state]);
      }
    },
  });
  return null;
}
