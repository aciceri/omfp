/**
 * Live voice in the chat (UI-180..UI-186), as a composer part (`omfp.composer`): the composer's mic button and the live
 * panel above the composer — the spectrum, the voice transcript and the status line
 * (`● listening · spc mute · esc end`), whose keys work only while the panel has the focus, and its Mute and End
 * buttons for touch screens without keys. The owner window's panel replaces its composer (UI-1078, UI-1309).
 * Claude's panel can fill the chat or share it with the thread, shows its full retained transcript (UI-1311),
 * shades its local playback estimate (UI-1312), and marks its active lookup or delegation (UI-1308).
 * During a running call, the :live command toggles the microphone just like the panel's mic (UI-1315).
 * The draft thread's mic makes the thread and starts its call
 * at once (UI-023). This window's call lives in
 * the {@link LiveClient}.
 */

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
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { LiveClient, LiveSnapshot } from "./client.ts";
import { type LiveHint, LivePanel, type LivePanelProps, Spectrum } from "./spectrum.tsx";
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
  threadId,
  state,
  backend,
  host,
}: ComposerPartProps & {
  live: LiveClient;
  backend: "claude" | "codex";
  host: OmfpHost;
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
        activity={backend === "claude" && <VoiceActivity kind={view.activity} />}
        lines={view.lines}
        scrollTranscript={backend === "claude"}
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
  const Panel = backend === "claude" ? ClaudeCallPanel : LivePanel;
  return (
    <>
      <ToggleCommand
        starting={snapshot.local.kind === "starting"}
        run={() => {
          // Read the current state: the command may run again before the panel re-renders.
          const local = live.getSnapshot().local;
          if (local.kind === "running" && local.threadId === threadId) live.toggleMute();
          else if (local.kind === "starting" && local.threadId === threadId) live.end();
        }}
      />
      <Panel
        key={threadId}
        {...common}
        status={view.status}
        statusLabel={text.status[view.status]}
        activity={backend === "claude" && <VoiceActivity kind={view.activity} />}
        spectrum={
          <Spectrum source={live.source()} status={view.status} label={text.level} onLevels={live.noteLevels} />
        }
        lines={view.lines}
        playback={backend === "claude" ? snapshot.playback : undefined}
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
            {backend === "claude" && (
              <IconButton
                label={text.finish}
                icon={<Icon name="arrow-up" />}
                isDisabled={!live.canFinish}
                data-testid="live-finish"
                onPress={() => void live.finish()?.catch((error: unknown) => reportError(host, error))}
              />
            )}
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

/** This state belongs to the mounted own-call panel, not the session or the media adapter. */
function ClaudeCallPanel({ actions, ...props }: LivePanelProps) {
  const [split, setSplit] = useState(false);
  return (
    <LivePanel
      {...props}
      data-size={split ? "split" : "maximized"}
      scrollTranscript
      actions={
        <>
          <IconButton
            label={split ? text.maximizePanel : text.splitPanel}
            icon={<Icon name={split ? "arrow-up" : "fold-vertical"} />}
            onPress={() => setSplit((previous) => !previous)}
          />
          {actions}
        </>
      }
    />
  );
}

/** Claude's activity is independent of audio phase: do not replace the status that drives the spectrum. */
function VoiceActivity({ kind }: { kind: "search" | "delegation" | undefined }) {
  return (
    <span className="omfp-live__activity" data-activity={kind} role="status" aria-label={text.activityLabel}>
      {kind !== undefined && (
        <>
          <Icon name={kind === "search" ? "search" : "git-fork"} />
          {text.activity[kind]}
        </>
      )}
    </span>
  );
}

/** `:live` (`live.toggle`). */
function ToggleCommand({ run, starting }: { run: () => void; starting: boolean }) {
  useCommand({ id: "live.toggle", title: starting ? text.cancelStart : text.muteCommand, aliases: ["live"], run });
  return null;
}

/**
 * The composer's mic button (UI-180): starts a call, ends a call in another window, or says why it cannot start.
 * While the owner panel replaces this composer, the panel provides `:live` itself.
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
 * registers `:live` (`live.toggle`), doing what pressing it does, so on the draft thread `:live` starts the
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
  useCommand({
    id: "live.toggle",
    title: button.kind === "end" ? text.end : text.start,
    aliases: ["live"],
    run: toggle,
  });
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
export function livePart(live: LiveClient, host: OmfpHost, backend: "claude" | "codex"): ComposerPart {
  return {
    id: "live",
    // Made once per window module load: the components stay the same for the window's life.
    // biome-ignore lint/correctness/noComponentHookFactories: one call per window, over its one client
    Panel: (props: ComposerPartProps) => <LiveVoicePanel {...props} live={live} backend={backend} host={host} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    Button: ({ threadId }: ComposerPartProps) => <MicButton live={live} threadId={threadId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    DraftButton: (props: DraftPartProps) => <DraftMicButton live={live} host={host} {...props} />,
    // The host keeps the draft while the local panel replaces its composer (UI-1078, UI-1309).
    holds: (threadId) => {
      const local = live.getSnapshot().local;
      return (local.kind === "starting" || local.kind === "running") && local.threadId === threadId;
    },
    subscribe: live.subscribe,
  };
}
