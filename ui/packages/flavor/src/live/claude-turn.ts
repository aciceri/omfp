// One Claude Dictate turn: wait out endpoint hints, then drain the final transcript (DMN-1603).

export type ClaudeFinishReason = "endpoint" | "manual" | "silence";
export type ClaudeTurnOutcome = { kind: "transcript"; text: string } | { kind: "empty" } | { kind: "cancelled" };

interface ClaudeTurnOptions {
  closeStream: (reason: ClaudeFinishReason) => void;
  onOutcome: (outcome: ClaudeTurnOutcome) => void;
  /** Schedule a deferred callback and return its cancellation function. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

type GraceDeadline = { cancel?: () => void };
const ENDPOINT_GRACE_MS = 900;

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

/** The transport feeds this coordinator one stream's events and owns teardown on cancellation or failure. */
export function createClaudeTurn({ closeStream, onOutcome, schedule = scheduleTimeout }: ClaudeTurnOptions) {
  let phase: "listening" | "draining" | "done" = "listening";
  let latest = "";
  let deadline: GraceDeadline | undefined;

  function clearGrace() {
    const pending = deadline;
    deadline = undefined;
    pending?.cancel?.();
  }

  function finish(reason: ClaudeFinishReason = "manual") {
    if (phase !== "listening") return;
    phase = "draining";
    clearGrace();
    closeStream(reason);
  }

  function settle(outcome: ClaudeTurnOutcome) {
    if (phase === "done") return;
    phase = "done";
    clearGrace();
    latest = "";
    onOutcome(outcome);
  }

  return {
    /** Each text event is a cumulative snapshot, including corrections that can shorten it. */
    transcriptText(text: string) {
      if (phase === "done") return;
      clearGrace();
      if (text.trim()) latest = text;
    },
    transcriptEndpoint() {
      if (phase !== "listening" || deadline) return;
      const pending: GraceDeadline = {};
      deadline = pending;
      pending.cancel = schedule(() => {
        if (deadline !== pending) return;
        deadline = undefined;
        finish("endpoint");
      }, ENDPOINT_GRACE_MS);
    },
    finish,
    /** A clean transcript end; an explicit empty outcome overrides any provisional text. */
    end(outcome?: "ok" | "empty") {
      settle(outcome !== "empty" && latest ? { kind: "transcript", text: latest } : { kind: "empty" });
    },
    cancel() {
      settle({ kind: "cancelled" });
    },
  };
}
