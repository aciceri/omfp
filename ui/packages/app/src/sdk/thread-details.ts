/**
 * What a thread runs on, for the header and the model switcher (UI-030, UI-2052): its session (model, effort, context
 * usage) and the models and efforts it can change to. Both show the same thread, so what they ask at once is asked once.
 */

import type { ThreadSummary } from "@omfp/protocol";
import { useCallback, useEffect, useState } from "react";
import {
  compactionsEnded,
  decodeModels,
  decodeSession,
  decodeThinkingLevels,
  type HeaderView,
  headerView,
  NO_DETAILS,
  savedModel,
  type ThreadDetails,
} from "../vm/header.ts";
import { useReportError } from "./actions.ts";
import { useSnapshot, useSupports, useWindowState } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { AUTH_REVISION, MODEL_REVISION } from "./keys.ts";

/** The thread's header view, following its session. */
export function useHeaderView(summary: ThreadSummary): HeaderView {
  return headerView(summary, useThreadDetails(summary));
}

/** Whether a Pi login helps here: `threadId` (or, without one, the draft) runs on Pi and the daemon takes logins. */
export function usePiLogin(threadId?: string): boolean {
  const offered = useSupports("auth.login");
  const pi = useSnapshot(({ index }) => {
    if (threadId === undefined) return true;
    const thread = index.threads.get(threadId);
    return thread !== undefined && !thread.harness;
  });
  return offered && pi;
}

/**
 * Reads what `summary`'s thread runs on; without one, the models a new Pi chat can use. A native thread answers in any
 * process state. A stopped Pi thread shows the usable models without starting ({@link usableModels}) and, after a
 * failed start, the model it resumes with (`thread.session`, UI-751). Logins and logouts read the lists again; the
 * session is read again whenever the thread settles or starts working, whenever a compaction ends (UI-030), and with
 * the lists whenever this window changed a model or an effort or opened the switcher. Not `wanted`: nothing is read.
 */
export function useThreadDetails(summary: ThreadSummary | undefined, wanted = true): ThreadDetails {
  const host = useHost();
  const threadId = summary?.id;
  const [details, setDetails] = useState<ThreadDetails>(NO_DETAILS);
  const [saved, setSaved] = useState<string | undefined>(undefined);
  const [authRevision] = useWindowState(AUTH_REVISION);
  const [changes] = useWindowState(MODEL_REVISION);
  // The daemon's count of usable models (PRT-141) follows the logins of every window.
  const usableCount = useSnapshot((snapshot) => snapshot.index.models);
  const modelsOffered = useSupports("thread.models", threadId);
  const levelsOffered = useSupports("thread.thinking_levels", threadId);
  const report = useReportError();
  const process = summary?.process.state;
  const answers = process === "running" || summary?.harness !== undefined;
  const failed = process === "failed" && summary?.harness === undefined;
  const settled = useSnapshot((snapshot) =>
    threadId === undefined ? undefined : snapshot.index.threads.get(threadId)?.settled,
  );
  const compactions = useSnapshot((snapshot) => {
    const notices = threadId === undefined ? undefined : snapshot.threads.get(threadId)?.state.notices;
    return notices === undefined ? 0 : compactionsEnded(notices);
  });
  const update = useCallback(
    (part: Partial<ThreadDetails>) => setDetails((previous) => ({ ...previous, ...part })),
    [],
  );
  const auth = `${authRevision}:${usableCount}`;
  useEffect(() => {
    if (!wanted || !modelsOffered) {
      update({ models: [], modelsLoaded: false });
      return undefined;
    }
    return whileShown(
      threadId !== undefined && answers
        ? asked(host, `models/${threadId}/${auth}/${process}/${changes}`, () =>
            host.client.call("thread.models", { threadId }).then(decodeModels),
          )
        : usableModels(host, auth),
      (models) => update({ models, modelsLoaded: true }),
      // A running thread keeps what it showed; without the usable models there is nothing to choose from.
      (error) => {
        if (!answers) report(error);
      },
    );
  }, [host, threadId, answers, process, auth, changes, wanted, modelsOffered, update, report]);
  useEffect(() => {
    if (threadId === undefined || !answers || !levelsOffered) {
      update({ thinkingLevels: [] });
      return undefined;
    }
    return whileShown(
      asked(host, `levels/${threadId}/${auth}/${process}/${changes}`, () =>
        host.client.call("thread.thinking_levels", { threadId }).then(decodeThinkingLevels),
      ),
      (thinkingLevels) => update({ thinkingLevels }),
    );
  }, [host, threadId, answers, process, auth, changes, levelsOffered, update]);
  useEffect(() => {
    if (threadId === undefined || !answers) return undefined;
    // omp sends no event with the context usage.
    const moment = `${auth}/${process}/${changes}/${settled}/${compactions}`;
    return whileShown(
      asked(host, `state/${threadId}/${moment}`, () =>
        host.client.call("thread.state", { threadId }).then(decodeSession),
      ),
      (session) => update({ session }),
    );
  }, [host, threadId, answers, process, auth, changes, settled, compactions, update]);
  useEffect(() => {
    setSaved(undefined);
    if (!failed || threadId === undefined) return undefined;
    return whileShown(
      asked(host, `session/${threadId}`, () => host.client.call("thread.session", { threadId }).then(savedModel)),
      setSaved,
    );
  }, [host, threadId, failed]);
  return { ...details, saved };
}

/** Hands `answer` on until the returned cleanup runs. A failure not handled leaves what was shown. */
function whileShown<T>(answer: Promise<T>, use: (value: T) => void, fail?: (error: unknown) => void): () => void {
  let live = true;
  answer.then(
    (value) => {
      if (live) use(value);
    },
    (error: unknown) => {
      if (live) fail?.(error);
    },
  );
  return () => {
    live = false;
  };
}

/** Each window's questions still waiting for an answer. */
const ASKED = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Asks `question` once however many places ask it before the answer; `key` names the question and its moment. */
function asked<T>(host: OmfpHost, key: string, question: () => Promise<T>): Promise<T> {
  let waiting = ASKED.get(host);
  if (waiting === undefined) {
    waiting = new Map();
    ASKED.set(host, waiting);
  }
  const pending = waiting.get(key);
  // The key names the question, so its answer has the question's type.
  if (pending !== undefined) return pending as Promise<T>;
  const answer = question();
  waiting.set(key, answer);
  const done = () => waiting.delete(key);
  answer.then(done, done);
  return answer;
}

/** Each window's last `auth.models` answer and the login state it is for. */
const USABLE_MODELS = new WeakMap<
  object,
  { readonly state: string; readonly models: Promise<ThreadDetails["models"]> }
>();

/**
 * The usable models a thread without a running omp offers (`auth.models`, UI-030), asked once per window and login
 * `state` rather than for every thread shown: each answer comes from a short-lived omp (UI-998). A failed ask is
 * asked again next time.
 */
function usableModels(host: OmfpHost, state: string): Promise<ThreadDetails["models"]> {
  const kept = USABLE_MODELS.get(host);
  if (kept?.state === state) {
    return kept.models;
  }
  const models = host.client.call("auth.models", {}).then(decodeModels);
  USABLE_MODELS.set(host, { state, models });
  void models.catch(() => {
    if (USABLE_MODELS.get(host)?.models === models) {
      USABLE_MODELS.delete(host);
    }
  });
  return models;
}
