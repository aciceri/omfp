/**
 * The thread header (UI-030): title (placeholder until named, DMN-1070), model and thinking options, context usage, the
 * cost with its subagents' (UI-690), and process state with its action; archive
 * state (UI-026); the saved model a failed start could not use (UI-751); an approval mode other than `yolo` (UI-1052).
 */

import { decode, type ThreadState } from "@omfp/core";
import { compactNumber } from "@omfp/kit";
import {
  type AvailableModel,
  CreatedBy,
  type Handoff,
  HarnessCatalog,
  HarnessIdentity,
  NativeModelId,
  ProfileName,
  type ThreadSession,
  type ThreadSummary,
} from "@omfp/protocol";
import { isObject } from "../sdk/json.ts";
import { strings } from "../strings/index.ts";
import { needsLogin } from "./login.ts";
import { displayTitle, isArchived, type ThreadStatus, threadStatus } from "./threads.ts";

/** UI-1754, UI-1761. Copy only finished chat text, never the serialized transcript used for replay.
 * Capture the chosen suffix on the click. A later model reply cannot change the approved text. */
export function handoffExcerpt(entries: ThreadState["transcript"], range: "last" | "recent" | "reply") {
  let left = 60_000,
    shortened = false;
  const messages: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i]?.message;
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    if (
      message.role === "assistant" &&
      (message.stopReason === "error" ||
        message.stopReason === "pending" ||
        message.stopReason === "aborted" ||
        message.stopReason === "deferred")
    )
      continue;
    const user = message.role === "user";
    if (user && range === "reply") break;
    const content: unknown = message.content;
    const body =
      typeof content === "string" && user
        ? content
        : Array.isArray(content)
          ? content
              .flatMap((part: unknown) =>
                isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
              )
              .join("\n")
          : "";
    if (body.trim()) {
      const label = user ? strings.chat.roleUser : strings.chat.roleAssistant;
      const room = left - label.length - 1 - (messages.length ? 2 : 0);
      if (messages.length >= 20 || room < 2) {
        shortened = true;
        break;
      }
      const start = Math.max(0, body.length - room);
      const next = start && body.charCodeAt(start) >= 0xdc00 && body.charCodeAt(start) <= 0xdfff ? start + 1 : start;
      messages.push(`${label}\n${body.slice(next)}`);
      if (start) {
        shortened = true;
        break;
      }
      if (range === "reply") break;
      left = room - body.length;
    }
    if (user && range === "last") break;
  }
  return Object.freeze({ text: messages.reverse().join("\n\n"), shortened });
}

/** Reject an incomplete profile rather than displaying it as an account choice (PRT-639). */
export function decodeHarnesses(value: unknown) {
  const catalog = decode.decodeOrUndefined(HarnessCatalog, value);
  if (!catalog) return;
  const offers = new Set(catalog.profiles.map((p) => p.offer));
  if (offers.size !== catalog.profiles.length) return;
  if (catalog.defaultOffer !== undefined && !offers.has(catalog.defaultOffer)) return;
  if (catalog.frontier?.kind === "auto" && catalog.defaultOffer === undefined) return;
  for (const profile of catalog.profiles) {
    Object.freeze(profile.identity);
    Object.freeze(profile);
  }
  Object.freeze(catalog.profiles);
  return Object.freeze(catalog);
}

/** The account the owner's configuration starts a new chat on (UI-2050). */
export function defaultHarness(catalog: HarnessCatalog | undefined) {
  if (catalog?.frontier?.kind === "choose") return undefined;
  return catalog?.profiles.find((p) => p.offer === catalog.defaultOffer);
}

/** UI-2141. A browser preference never stores an offer. Compare every public part of the fresh grant. */
const Pin = decode.exact(decode.struct({ identity: decode.exact(HarnessIdentity), model: NativeModelId }));
export type DraftPin = decode.Of<typeof Pin>;
export function decodeDraftPin(raw: unknown) {
  return raw === null ? null : decode.decodeOrUndefined(Pin, raw);
}
export function pinnedProfile(catalog: HarnessCatalog, pin: DraftPin) {
  const identity = JSON.stringify(HarnessIdentity(pin.identity));
  return catalog.profiles.find((profile) => JSON.stringify(profile.identity) === identity);
}

/** A new writable thread on the selected account. A source exists only for a handoff (UI-1739, UI-1749). */
export function createdThreadId(
  value: unknown,
  workspaceId: string,
  expected: HarnessIdentity | undefined,
  source?: string,
) {
  if (
    !isObject(value) ||
    value.workspaceId !== workspaceId ||
    !isObject(value.provenance) ||
    value.id === source ||
    value.parentThreadId != null ||
    value.forkedFrom != null ||
    value.swarmId !== undefined ||
    value.archivedAt != null ||
    (value.readOnly !== undefined && value.readOnly !== false) ||
    (value.ephemeral !== undefined && value.ephemeral !== false)
  )
    return;
  const by = decode.decodeOrUndefined(CreatedBy, value.provenance.createdBy);
  if (by?.kind !== "user" || by.handoffFrom !== source) return;
  if (expected) {
    const received = decode.decodeOrUndefined(HarnessIdentity, value.harness);
    if (!received || JSON.stringify(received) !== JSON.stringify(HarnessIdentity(expected))) return;
  } else if (value.harness !== undefined) return;
  return decode.decodeOrUndefined(ProfileName, value.id);
}

export function handoffThreadId(
  value: unknown,
  request: Handoff | Omit<Handoff, "sourceThreadId">,
  expected: HarnessIdentity | undefined,
) {
  if (request.offer === "pi") {
    if (
      expected ||
      !isObject(value) ||
      (value.approvalMode ?? "yolo") !== (request.access === "full" ? "yolo" : "always-ask")
    )
      return;
  } else if (expected?.access !== request.access) return;
  return createdThreadId(
    value,
    request.workspaceId,
    expected,
    "sourceThreadId" in request ? request.sourceThreadId : undefined,
  );
}

/** A model as `thread.models` and `thread.state` describe it (the fields the header uses). */
export type ModelInfo = Readonly<AvailableModel>;

/** `thread.state`'s fields the header uses. */
export interface SessionDetails {
  readonly model: ModelInfo | undefined;
  readonly thinkingLevel: string | undefined;
  readonly contextUsage:
    | { readonly percent: number; readonly contextWindow: number; readonly compactionThresholdTokens?: number }
    | undefined;
}

/** Thread data fetched by calls rather than kept by the reducer. */
export interface ThreadDetails {
  /** `thread.state`. */
  readonly session: SessionDetails | undefined;
  /** `thread.models`. */
  readonly models: readonly ModelInfo[];
  /** `thread.models` answered: an empty {@link ThreadDetails.models} is then omp's (UI-388). */
  readonly modelsLoaded: boolean;
  /** `thread.thinking_levels`. */
  readonly thinkingLevels: readonly string[];
  /** `provider/id` the thread resumes with while its start failed: `thread.session`'s `model` (UI-751). */
  readonly saved: string | undefined;
}

export const NO_DETAILS: ThreadDetails = {
  session: undefined,
  models: [],
  modelsLoaded: false,
  thinkingLevels: [],
  saved: undefined,
};

/** One model choice: `value` is `provider/id`; `unavailable` marks the saved model omp cannot use (UI-751). */
export interface ModelOption {
  readonly value: string;
  readonly label: string;
  readonly name?: string;
  readonly note?: string;
  readonly rank?: number;
  readonly unavailable?: true;
  /** What the model is for. */
  readonly description?: string;
  /** The efforts it takes, weakest first; absent when there is none to choose or its harness does not say. */
  readonly thinkingLevels?: readonly string[];
  readonly defaultThinkingLevel?: string;
  /** What the account runs when no model was chosen. */
  readonly isDefault?: true;
  /** Behind `Show more` (UI-2053). */
  readonly older?: true;
}

/** A model (`provider/id`) and an effort as chosen; an absent one is the account's own default. */
export interface ModelChoice {
  readonly model?: string;
  readonly thinkingLevel?: string;
}

/** The stored choices of {@link ModelChoice} by account; malformed ones are dropped. */
export function decodeModelChoices(stored: unknown): Readonly<Record<string, ModelChoice>> | undefined {
  const kept = record(stored);
  if (kept === undefined || Array.isArray(stored)) return undefined;
  return Object.fromEntries(
    Object.entries(kept).flatMap(([account, value]) => {
      const { model, thinkingLevel } = record(value) ?? {};
      const choice: ModelChoice = {
        ...(typeof model === "string" && splitModel(model) !== undefined ? { model } : {}),
        ...(typeof thinkingLevel === "string" && thinkingLevel !== "" ? { thinkingLevel } : {}),
      };
      return Object.keys(choice).length === 0 ? [] : [[account, choice]];
    }),
  );
}

/** The efforts to offer beside `model`: its own, else those its session reported; with none, none (UI-2053). */
export function effortLevels(model: ModelOption | undefined, reported: readonly string[]): readonly string[] {
  return model?.thinkingLevels ?? reported;
}

/** `choice` with its model changed to `model`: the effort stays only if that model takes it (UI-2053). */
export function withModel(choice: ModelChoice, model: ModelOption): ModelChoice {
  const { thinkingLevel } = choice;
  const kept =
    thinkingLevel !== undefined && (model.thinkingLevels === undefined || model.thinkingLevels.includes(thinkingLevel));
  return { model: model.value, ...(kept ? { thinkingLevel } : {}) };
}

/** What the process can do next: stop a running or starting one, restart a stopped or failed one. */
export type ProcessAction = "stop" | "restart";

export interface HeaderView {
  readonly title: string;
  /** The title is the "New thread" placeholder (DMN-1070). */
  readonly placeholder: boolean;
  /** `provider/id` of the current model. */
  readonly model: string | undefined;
  /** The available models; the current one is included even when the list has not arrived. */
  readonly models: readonly ModelOption[];
  readonly thinking: string | undefined;
  readonly thinkingLevels: readonly string[];
  /** `42% of 200k`. */
  readonly context: string | undefined;
  /** Context tokens used and the window, for the token meter (UI-158). */
  readonly usage:
    | { readonly used: number; readonly total: number; readonly compactionThresholdTokens?: number }
    | undefined;
  readonly status: ThreadStatus;
  /** Why the process failed. */
  readonly failure: string | undefined;
  readonly action: ProcessAction | undefined;
  /** The header offers unarchive instead of archive (UI-026). */
  readonly archived: boolean;
  /** The process failed because omp has no model it can use without a login or a key, or its saved model is
   * unavailable: offer Log in (UI-388, UI-751). */
  readonly login: boolean;
  /** omp offers no model at all: the model list offers Log in (UI-388). */
  readonly noModels: boolean;
  /** `provider/id` of the saved model the failed start could not use, absent from the usable models: the selector
   * shows it as unavailable, offers the usable ones and Log in; nothing changes until the user picks (UI-751). */
  readonly unavailable: string | undefined;
  /** The thread's approval mode when it is not `yolo` (PRT-450, UI-1052): a chip beside the model shows it. */
  readonly approvals: { readonly label: string; readonly description: string } | undefined;
}

/** The header of a thread; the cost comes from {@link threadCost} and {@link costLabel}, so the header does not depend
 * on the reducer state, which changes with every streamed delta. */
export function headerView(summary: ThreadSummary, details: ThreadDetails): HeaderView {
  const current = details.session?.model;
  const process = summary.process;
  const unavailable =
    process.state === "failed" &&
    details.modelsLoaded &&
    details.saved !== undefined &&
    !details.models.some((option) => modelValue(option) === details.saved)
      ? details.saved
      : undefined;
  const model = unavailable ?? (current === undefined ? undefined : modelValue(current));
  const models = details.models.map(modelOption);
  if (unavailable !== undefined) {
    models.unshift({
      value: unavailable,
      label: strings.shell.header.unavailableOption(unavailable),
      unavailable: true,
    });
  } else if (current !== undefined && !models.some((option) => option.value === model)) {
    models.unshift(modelOption(current));
  }
  const thinking = details.session?.thinkingLevel;
  const thinkingLevels = [...details.thinkingLevels];
  if (thinking !== undefined && !thinkingLevels.includes(thinking)) {
    thinkingLevels.unshift(thinking);
  }
  const usage = details.session?.contextUsage;
  const threshold = process.state === "running" ? usage?.compactionThresholdTokens : undefined;
  return {
    title: displayTitle(summary),
    placeholder: summary.titleSource === "placeholder" || summary.title.trim() === "",
    model,
    models,
    thinking,
    thinkingLevels,
    context:
      usage === undefined
        ? undefined
        : strings.shell.header.context(Math.round(usage.percent), compactNumber(usage.contextWindow)),
    usage:
      usage === undefined
        ? undefined
        : {
            used: Math.round((usage.percent / 100) * usage.contextWindow),
            total: usage.contextWindow,
            ...(threshold === undefined ? {} : { compactionThresholdTokens: threshold }),
          },
    status: threadStatus(summary),
    failure: process.state === "failed" ? process.message : undefined,
    action: processAction(process.state),
    archived: isArchived(summary),
    login:
      unavailable !== undefined ||
      (process.state === "failed" && (needsLogin(process.message) || needsLogin(process.stderr_tail))),
    noModels: details.modelsLoaded && (unavailable === undefined ? models : details.models).length === 0,
    unavailable,
    approvals:
      summary.approvalMode === undefined || summary.approvalMode === null || summary.approvalMode === "yolo"
        ? undefined
        : {
            label: strings.shell.header.approvals(summary.approvalMode),
            description: strings.shell.header.approvalsDescription(summary.approvalMode),
          },
  };
}

function processAction(state: ThreadSummary["process"]["state"]): ProcessAction {
  switch (state) {
    case "running":
    case "starting":
      return "stop";
    case "stopped":
    case "failed":
      return "restart";
  }
}

function modelValue(model: ModelInfo): string {
  return `${model.provider}/${model.id}`;
}

export function modelOption(model: ModelInfo): ModelOption {
  return {
    value: modelValue(model),
    label: `${model.name} (${model.provider})`,
    name: model.name,
    ...(model.label === undefined ? {} : { note: model.label }),
    ...(model.rank === undefined ? {} : { rank: model.rank }),
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(model.thinkingLevels === undefined ? {} : { thinkingLevels: model.thinkingLevels }),
    ...(model.defaultThinkingLevel === undefined ? {} : { defaultThinkingLevel: model.defaultThinkingLevel }),
    ...(model.isDefault ? { isDefault: true as const } : {}),
    ...(model.older ? { older: true as const } : {}),
  };
}

/** Search model names, IDs, providers and catalog labels (UI-1605). A rank never outranks a stronger match. */
export function searchModels(models: readonly ModelOption[], query: string): readonly ModelOption[] {
  const normalized = query.trim().toLowerCase();
  if (normalized === "") return models;
  return models
    .flatMap((option) => {
      const choice = splitModel(option.value);
      const fields = [option.value, choice?.provider, choice?.modelId, option.name, option.note];
      const score = Math.min(...fields.map((field) => modelMatchScore(field, normalized)));
      return Number.isFinite(score) ? [{ option, score }] : [];
    })
    .sort((a, b) => a.score - b.score || (a.option.rank ?? 0) - (b.option.rank ?? 0))
    .map(({ option }) => option);
}

function modelMatchScore(field: string | undefined, query: string): number {
  const value = field?.toLowerCase();
  if (value === query) return 0;
  if (value?.startsWith(query)) return 1;
  if (value?.includes(query)) return 2;
  return Infinity;
}

/** What a thread spent, split as omp's status line splits it (UI-690): the session's own model calls, its subagents'. */
export interface ThreadCost {
  /** The session's model calls (UI-691): its assistant messages, plus the calls omp makes outside the transcript. */
  readonly session: number;
  /** Its subagents' (UI-692). */
  readonly subagents: number;
}

/** The costs a transcript reports: its assistant messages', and its subagents' results'. */
interface TranscriptCosts {
  readonly assistant: number;
  readonly subagents: number;
}

/** Totals computed per transcript array: the header renders on every event, the transcript changes per message. */
const COSTS = new WeakMap<ThreadState["transcript"], TranscriptCosts>();

/** `usage.cost.total` of a message's usage or a result record; 0 when it is not a number. */
function usageCost(usage: unknown): number {
  const total = record(record(usage)?.cost)?.total;
  return typeof total === "number" ? total : 0;
}

/** What the result records of `details` cost: one record, or `{ results }` (AGT-382, AGT-383). */
function resultsCost(details: unknown): number {
  const found = record(details);
  const results = Array.isArray(found?.results) ? found.results : [found];
  return results.reduce<number>((sum, result) => sum + usageCost(record(result)?.usage), 0);
}

/**
 * What the assistant messages of a transcript cost, and the subagent results it read: each ended child's result
 * reaches its parent once (AGT-382), as a `subagent_result` message or a `task_wait` result, with its usage.
 */
function transcriptCosts(transcript: ThreadState["transcript"]): TranscriptCosts {
  const known = COSTS.get(transcript);
  if (known !== undefined) {
    return known;
  }
  let assistant = 0;
  let subagents = 0;
  for (const { message } of transcript) {
    if (message.role === "assistant") {
      assistant += usageCost(message.usage);
    } else if (
      (message.role === "toolResult" && message.toolName === "task_wait") ||
      (message.role === "custom" && message.customType === "subagent_result")
    ) {
      subagents += resultsCost(message.details);
    }
  }
  const costs = { assistant, subagents };
  COSTS.set(transcript, costs);
  return costs;
}

/**
 * What thread `state` spent (UI-690..UI-692): the session's own cost is its assistant messages' plus `untracked`
 * ({@link untrackedCost}); its subagents' is what the results of its ended children it read report.
 */
export function threadCost(state: ThreadState, untracked = 0): ThreadCost {
  const { assistant, subagents } = transcriptCosts(state.transcript);
  return { session: assistant + untracked, subagents };
}

/**
 * What omp spent outside the transcript (its `model_usage` entries: titles, judgments…, UI-691): `sessionCost`, the
 * cost `thread.session` reports, less what the transcript of `state` accounts for; never below 0.
 */
export function untrackedCost(sessionCost: number, state: ThreadState): number {
  return Math.max(0, sessionCost - transcriptCosts(state.transcript).assistant);
}

/** The cost to show (UI-690): `$0.3800 (+$1.27)` and its description; `undefined` while nothing was spent. */
export function costLabel(cost: ThreadCost | undefined): { text: string; description: string } | undefined {
  if (cost === undefined || (cost.session <= 0 && cost.subagents <= 0)) {
    return undefined;
  }
  const session = formatCost(cost.session);
  const subagents = cost.subagents > 0 ? formatCost(cost.subagents) : undefined;
  return {
    text: strings.shell.header.cost(session, subagents),
    description: strings.shell.header.costDescription(session, subagents),
  };
}

/** `$0.0123` below a dollar, `$1.23` above. */
export function formatCost(cost: number): string {
  return cost < 1 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** Counts per notices array: the header asks on every event, the notices change per notice. */
const COMPACTIONS = new WeakMap<ThreadState["notices"], number>();

/**
 * How many compactions, automatic or manual, the thread's notices saw end: the header reads the context usage again
 * when it changes (UI-030), whatever their outcome.
 */
export function compactionsEnded(notices: ThreadState["notices"]): number {
  const known = COMPACTIONS.get(notices);
  if (known !== undefined) {
    return known;
  }
  const count = notices.filter(({ frame }) => frame.type === "compaction_end").length;
  COMPACTIONS.set(notices, count);
  return count;
}

/** The model a thread whose start failed resumes with (UI-751): `thread.session`'s `model`. */
export function savedModel(session: Pick<ThreadSession, "model">): string | undefined {
  return session.model ?? undefined;
}

/** The model choice `provider/id` split in two (the id may contain slashes). */
export function splitModel(value: string): { provider: string; modelId: string } | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    return undefined;
  }
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

/** `thread.models`' result (`{ models: ModelInfo[] }`); malformed entries are skipped. */
export function decodeModels(result: unknown): ModelInfo[] {
  const models = record(result)?.models;
  return Array.isArray(models) ? models.flatMap((model) => decodeModel(model) ?? []) : [];
}

/** `thread.thinking_levels`' result (`{ levels: string[] }`). */
export function decodeThinkingLevels(result: unknown): string[] {
  const levels = record(result)?.levels;
  return Array.isArray(levels) ? levels.filter((level): level is string => typeof level === "string") : [];
}

/** The session fields in `thread.state`'s result. */
export function decodeSession(result: unknown): SessionDetails {
  const session = record(result);
  const usage = record(session?.contextUsage);
  const percent = usage?.percent;
  const contextWindow = usage?.contextWindow;
  const thinkingLevel = session?.thinkingLevel;
  const threshold = usage?.compactionThresholdTokens;
  return {
    model: decodeModel(session?.model),
    thinkingLevel: typeof thinkingLevel === "string" ? thinkingLevel : undefined,
    contextUsage:
      typeof percent === "number" && typeof contextWindow === "number"
        ? {
            percent,
            contextWindow,
            ...(typeof threshold === "number" && threshold >= 0 && threshold <= contextWindow
              ? { compactionThresholdTokens: threshold }
              : {}),
          }
        : undefined,
  };
}

function decodeModel(value: unknown): ModelInfo | undefined {
  const model = record(value);
  const { id, name, provider, label, rank, description, thinkingLevels, defaultThinkingLevel, isDefault, older } =
    model ?? {};
  return typeof id === "string" && typeof name === "string" && typeof provider === "string"
    ? {
        id,
        name,
        provider,
        ...(typeof label === "string" && label.trim() !== "" ? { label } : {}),
        ...(typeof rank === "number" && Number.isFinite(rank) ? { rank } : {}),
        ...(typeof description === "string" && description.trim() !== "" ? { description } : {}),
        ...(Array.isArray(thinkingLevels)
          ? { thinkingLevels: thinkingLevels.filter((level): level is string => typeof level === "string") }
          : {}),
        ...(typeof defaultThinkingLevel === "string" ? { defaultThinkingLevel } : {}),
        ...(isDefault === true ? { isDefault } : {}),
        ...(older === true ? { older } : {}),
      }
    : undefined;
}

/** `value` when it is an object, so optional chains reach into untyped results. */
function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isObject(value) ? value : undefined;
}
