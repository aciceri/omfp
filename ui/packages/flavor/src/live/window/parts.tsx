/**
 * Live voice in the chat (UI-180..UI-186), as a composer part (`omfp.composer`): the composer's mic button and the live
 * panel above the composer — the spectrum, the latest transcript line per role and the status line
 * (`● listening · spc mute · esc end`), whose keys work only while the panel has the focus, and its Mute and End
 * buttons for touch screens without keys, and the Direct toggle of how the voice works (UI-1079). While this window
 * talks on a thread the panel replaces its composer (UI-537); the draft thread's mic makes the thread and starts its
 * call at once (UI-023). This window's call lives in the {@link LiveClient}.
 */

import type { ThreadState } from "@omfp/core";
import { Button, Icon, IconButton } from "omfp/kit";
import {
  type ComposerPart,
  type ComposerPartProps,
  DRAFT_THREAD,
  type DraftPartProps,
  keyLabel,
  type OmfpHost,
  reportError,
  useCommand,
  useSnapshot,
  useThreadActions,
} from "omfp/sdk";
import { type KeyboardEvent, useEffect, useId, useRef, useSyncExternalStore } from "react";
import type { LiveClient, LiveSnapshot } from "./client.ts";
import { type LiveHint, LivePanel, Spectrum } from "./spectrum.tsx";
import { text } from "./strings.ts";
import { draftMicButton, livePanelView, type MicButton as MicButtonView, micButton } from "./vm.ts";

/** This window's connection number (`hello.connection`): who owns a call. */
function useConnectionNumber(): number | undefined {
  return useSnapshot((snapshot) =>
    snapshot.connection.kind === "connected" ? snapshot.connection.hello.connection : undefined,
  );
}

/** The client's snapshot, followed. */
function useLive(live: LiveClient): LiveSnapshot {
  return useSyncExternalStore(live.subscribe, live.getSnapshot);
}

/** Follows the live voice of `threadId` while mounted, asking it again after each reconnection. */
function useFollow(live: LiveClient, threadId: string): void {
  const connection = useConnectionNumber();
  useEffect(() => (connection === undefined ? undefined : live.follow(threadId)), [live, threadId, connection]);
}

/** The live panel of thread `threadId`; nothing while no call runs and no failure shows. */
function LiveVoicePanel({
  live,
  host,
  threadId,
  state,
}: {
  live: LiveClient;
  host: OmfpHost;
  threadId: string;
  state: ThreadState;
}) {
  useFollow(live, threadId);
  const snapshot = useLive(live);
  const view = livePanelView(
    threadId,
    live.thread(threadId),
    state.transcript,
    snapshot.local,
    useConnectionNumber(),
    snapshot.dismissed[threadId],
  );
  const panelRef = useRef<HTMLElement>(null);
  const own = view.kind === "own";
  // The panel takes the focus when this window's call starts, so Space and Esc reach it (UI-182).
  useEffect(() => {
    if (own) {
      panelRef.current?.focus();
    }
  }, [own]);
  if (view.kind === "none") {
    return null;
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    let handled = true;
    if (view.kind === "own" && event.key === " ") {
      live.toggleMute();
    } else if (view.kind === "own" && event.key === "Escape") {
      live.end();
    } else if (view.kind === "error" && event.key === "Escape") {
      live.dismiss(threadId, view.message);
    } else {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const common = {
    ref: panelRef,
    tabIndex: 0,
    "aria-label": text.panel,
    title: text.panel,
    "data-testid": "live-panel",
    "data-view": view.kind,
    onKeyDown,
  };
  if (view.kind === "error") {
    return (
      <LivePanel
        {...common}
        status="error"
        statusLabel={text.status.error}
        message={view.message}
        hints={[{ keys: keyLabel("Escape"), label: text.hint.dismiss }]}
        actions={
          <IconButton
            label={text.dismiss}
            icon={<Icon name="x" />}
            data-testid="live-dismiss"
            onPress={() => live.dismiss(threadId, view.message)}
          />
        }
      />
    );
  }
  if (view.kind === "elsewhere") {
    return (
      <LivePanel
        {...common}
        status={view.status}
        statusLabel={text.status[view.status]}
        lines={view.lines}
        note={view.behind ? `${text.elsewhere(view.client)} · ${text.behind}` : text.elsewhere(view.client)}
        actions={
          <Button
            variant="danger"
            size="sm"
            icon={<Icon name="square" />}
            data-testid="live-end"
            onPress={() => live.endThread(threadId)}
          >
            {text.endButton}
          </Button>
        }
      />
    );
  }
  const hints: LiveHint[] = [
    { keys: keyLabel("Space"), label: view.muted ? text.hint.unmute : text.hint.mute },
    { keys: keyLabel("Escape"), label: text.hint.end },
  ];
  return (
    <>
      {/* `:live` while the panel replaces the composer and its mic (UI-537): it ends this window's call. */}
      <ToggleCommand run={() => live.endThread(threadId)} />
      <LivePanel
        {...common}
        status={view.status}
        statusLabel={text.status[view.status]}
        spectrum={
          <Spectrum source={live.source()} status={view.status} label={text.level} onLevels={live.noteLevels} />
        }
        lines={view.lines}
        note={view.behind ? text.behind : undefined}
        hints={hints}
        data-muted={view.muted}
        actions={
          <>
            <IconButton
              label={text.mute}
              icon={<Icon name={view.muted ? "mic-off" : "mic"} />}
              aria-pressed={view.muted}
              // Until the plugin answered there is nothing to mute (`toggleMute` waits for a running call).
              isDisabled={snapshot.local.kind !== "running"}
              data-testid="live-mute"
              onPress={() => live.toggleMute()}
            />
            {/* How the voice works (UI-1079): pressed while direct; switches the running call at once. */}
            <Button
              size="sm"
              aria-pressed={view.mode === "direct"}
              isDisabled={snapshot.local.kind !== "running" || view.mode === undefined}
              data-testid="live-mode"
              aria-description={text.directTitle}
              onPress={() =>
                void live.setMode(view.mode === "direct" ? "relay" : "direct").catch((error: unknown) => {
                  reportError(host, error);
                })
              }
            >
              {text.direct}
            </Button>
            <Button
              variant="danger"
              size="sm"
              icon={<Icon name="square" />}
              data-testid="live-end"
              onPress={() => live.end()}
            >
              {text.endButton}
            </Button>
          </>
        }
      />
    </>
  );
}

/** `:live` (`live.toggle`, UI-108). */
function ToggleCommand({ run }: { run: () => void }) {
  useCommand({ id: "live.toggle", title: text.toggle, aliases: ["live"], run });
  return null;
}

/**
 * The composer's mic button (UI-180): starts a call, ends the running one, or says why it cannot start. It registers
 * `:live` (`live.toggle`, UI-108), which does the same from the keyboard, the Commands sheet and `/live`.
 */
function MicButton({ live, threadId }: { live: LiveClient; threadId: string }) {
  useFollow(live, threadId);
  const snapshot = useLive(live);
  return (
    <MicIconButton
      button={micButton(threadId, live.thread(threadId), snapshot.local, live.support())}
      onStart={() => void live.start(threadId)}
      onEnd={() => live.endThread(threadId)}
    />
  );
}

/**
 * The draft thread's mic button (UI-023, UI-180): opens the microphone at once, then, once the draft's message is
 * complete, makes the thread (`createDraft`: the draft's message, if any, its first one) and starts its call; pressed
 * while that runs, it gives up. A draft left or replaced by another workspace's meanwhile creates nothing. A failure
 * before the thread exists is reported and keeps the draft; once it exists, the thread's live panel shows it (UI-186).
 */
function DraftMicButton({ live, host, disabled, ready }: { live: LiveClient; host: OmfpHost } & DraftPartProps) {
  const snapshot = useLive(live);
  const actions = useThreadActions();
  const start = () => {
    const workspaceId = host.window.get(DRAFT_THREAD)?.workspaceId;
    const complete = ready();
    void live.start({
      create: async ({ running, created }) => {
        await complete;
        // A start ended meanwhile (the mic pressed again, another thread or draft shown, the page left) creates nothing.
        return running() ? actions.createDraft(created) : undefined;
      },
      fail: (message) => reportError(host, message),
      // The draft the mic was pressed in: not another workspace's opened since, nor dismissed.
      shown: () => workspaceId !== undefined && host.window.get(DRAFT_THREAD)?.workspaceId === workspaceId,
    });
  };
  return (
    <MicIconButton
      button={draftMicButton(snapshot.local, live.support())}
      disabled={disabled}
      onStart={start}
      onEnd={() => live.end()}
    />
  );
}

/**
 * The mic icon button of a {@link MicButtonView}; an unavailable one says why in its accessible description. It
 * registers `:live` (`live.toggle`, UI-108), doing what pressing it does, so on the draft thread `:live` starts the
 * draft's mic (UI-023).
 */
function MicIconButton({
  button,
  disabled = false,
  onStart,
  onEnd,
}: {
  button: MicButtonView;
  disabled?: boolean;
  onStart: () => void;
  onEnd: () => void;
}) {
  const reasonId = useId();
  const toggle = () => {
    if (button.kind === "end") {
      onEnd();
    } else if (!disabled) {
      onStart();
    }
  };
  useCommand({ id: "live.toggle", title: text.toggle, aliases: ["live"], run: toggle });
  if (button.kind === "end") {
    return (
      <IconButton
        label={text.end}
        icon={<Icon name="mic" />}
        aria-pressed
        data-testid="live-mic"
        data-live="end"
        onPress={onEnd}
      />
    );
  }
  const reason = button.kind === "unavailable" ? text[button.reason] : undefined;
  return (
    <>
      <IconButton
        label={text.start}
        icon={<Icon name="mic" />}
        aria-pressed={false}
        {...(reason === undefined ? {} : { "aria-describedby": reasonId, "data-unavailable": true })}
        isDisabled={disabled}
        data-testid="live-mic"
        data-live={button.kind}
        onPress={onStart}
      />
      {reason !== undefined && (
        <span id={reasonId} className="omfp-visually-hidden">
          {reason}
        </span>
      )}
    </>
  );
}

/** The live voice's composer part over `live`: the panel, the mics, and the composer it holds while talking. */
export function livePart(live: LiveClient, host: OmfpHost): ComposerPart {
  return {
    id: "live",
    // Made once per window module load: the components stay the same for the window's life.
    // biome-ignore lint/correctness/noComponentHookFactories: one call per window, over its one client
    Panel: ({ threadId, state }: ComposerPartProps) => (
      <LiveVoicePanel live={live} host={host} threadId={threadId} state={state} />
    ),
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    Button: ({ threadId }: ComposerPartProps) => <MicButton live={live} threadId={threadId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    DraftButton: (props: DraftPartProps) => <DraftMicButton live={live} host={host} {...props} />,
    // While this window talks on the thread the panel replaces the composer (UI-537); while its mic makes the draft's
    // thread, the draft is read-only.
    holds: (threadId) => {
      const local = live.getSnapshot().local;
      return (local.kind === "starting" || local.kind === "running") && local.threadId === threadId;
    },
    subscribe: live.subscribe,
  };
}
