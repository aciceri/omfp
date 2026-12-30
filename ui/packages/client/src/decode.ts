/**
 * Validation of what the daemon sends: server frames, the `system.hello` and `subscribe` results, and topic snapshots.
 * A value that passes has the shape of its TypeScript type down to the fields the client and the reducer branch on;
 * nested omp wire objects are left to the reducer, which accepts any JSON. What `@omfp/protocol` says once, as a
 * decoder with its type (jobs, runs, terminals), is decoded by it whole (PRT-637).
 */

import { decode, isObject, type ThreadEvent, type ThreadState } from "@omfp/core";
import {
  CreatedBy,
  type ErrorBody,
  HarnessIdentity,
  type HelloResult,
  type IndexEvent,
  type IndexSnapshot,
  isErrorCode,
  JobEvent,
  JobState,
  JobsEvent,
  JobsState,
  type LoginActivity,
  OverlaySnapshot,
  PaletteSnapshot,
  type ParsedTopic,
  ProfileName,
  parseTopic,
  type ReleaseStatus,
  type ServerFrame,
  type Settings,
  type SubscribeResult,
  TerminalEvent,
  TerminalState,
  type Theme,
  type TopicEvent,
  type TransientEvent,
  type ViewsEvent,
  type ViewsState,
  type WidgetInfo,
  type WindowRequest,
  type WorkspaceBinding,
} from "@omfp/protocol";

/** A decoded value, or why it does not decode. */
export type Decoded<T> = { ok: true; value: T } | { ok: false; error: string };

function invalid<T>(error: string): Decoded<T> {
  return { ok: false, error };
}

function valid<T>(value: T): Decoded<T> {
  return { ok: true, value };
}

/** `value` as its `shape` decodes it, or that it is not the `expected`. */
function decoded<T>(shape: decode.Decoder<T>, value: unknown, expected: string): Decoded<T> {
  const made = decode.decodeOrUndefined(shape, value);
  return made === undefined ? invalid(`expected ${expected}`) : valid(made);
}

function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullish(value: unknown): value is null | undefined {
  return value === undefined || value === null;
}

function isOptionalString(value: unknown): value is string | null | undefined {
  return isNullish(value) || typeof value === "string";
}

function isNullableObject(value: unknown): boolean {
  return value === null || isObject(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasId(value: unknown): boolean {
  return isObject(value) && typeof value.id === "string";
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Optional live queue summary on a thread (PRT-746). */
function isOptionalQueueSummary(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isObject(value)) return false;
  if (
    !isNonNegativeInt(value.steering) ||
    !isNonNegativeInt(value.followUp) ||
    value.steering + value.followUp === 0 ||
    !isNonNegativeInt(value.enqueued) ||
    !isNonNegativeInt(value.processed) ||
    typeof value.oldestAt !== "number" ||
    !Number.isFinite(value.oldestAt) ||
    typeof value.since !== "number" ||
    !Number.isFinite(value.since) ||
    typeof value.lagging !== "boolean"
  ) {
    return false;
  }
  Object.freeze(value);
  return true;
}

function hasThread(value: unknown): boolean {
  if (!isObject(value) || typeof value.id !== "string") return false;
  if (!isOptionalQueueSummary(value.queue)) return false;
  const source = value.provenance;
  if (isObject(source) && isObject(source.createdBy) && Object.hasOwn(source.createdBy, "handoffFrom")) {
    const by = decode.decodeOrUndefined(CreatedBy, source.createdBy);
    if (by?.kind !== "user" || !by.handoffFrom || by.handoffFrom === value.id) return false;
    value.provenance = Object.freeze({ ...source, createdBy: Object.freeze(by) });
  }
  if (value.swarmId !== undefined && !decode.decodeOrUndefined(ProfileName, value.swarmId)) return false;
  if (value.harness !== undefined) {
    const checked = decode.decodeOrUndefined(HarnessIdentity, value.harness);
    if (!checked || value.agentMethods === undefined) return false;
    value.harness = Object.freeze(checked);
  }
  const methods = value.agentMethods;
  if (methods === undefined) return true;
  if (
    !Array.isArray(methods) ||
    methods.length > 128 ||
    !methods.every((m: unknown) => typeof m === "string" && m.length > 0 && m.length <= 128)
  )
    return false;
  Object.freeze(methods);
  return true;
}

function decodeErrorBody(value: unknown): Decoded<ErrorBody> {
  if (!isObject(value) || !isErrorCode(value.code) || typeof value.message !== "string") {
    return invalid("`error` needs a known `code` and a string `message`");
  }
  const body: ErrorBody = { code: value.code, message: value.message };
  if (value.details !== undefined) {
    body.details = value.details;
  }
  return valid(body);
}

/** An optional sign-in notice on the index (PRT-629). */
function isOptionalLoginNotice(value: unknown): boolean {
  return (
    value === undefined ||
    (isObject(value) &&
      typeof value.message === "string" &&
      Array.isArray(value.links) &&
      value.links.every(
        (link: unknown) =>
          isObject(link) &&
          typeof link.url === "string" &&
          (link.label === undefined || typeof link.label === "string"),
      ))
  );
}

/** The running login of the `index` topic (DMN-290): `null` (none), or its provider with the optional parts of its
 * flow. */
function isLoginActivity(value: unknown): boolean {
  return (
    isNullish(value) ||
    (isObject(value) &&
      typeof value.providerId === "string" &&
      typeof value.name === "string" &&
      [value.url, value.instructions, value.progress].every(isOptionalString) &&
      isOptionalLoginNotice(value.notice))
  );
}

/** {@link isLoginActivity}'s value with its missing page and progress fields `null`. */
function loginActivity(value: unknown): LoginActivity | null {
  if (!isObject(value)) {
    return null;
  }
  const login = value as unknown as LoginActivity;
  return {
    providerId: login.providerId,
    name: login.name,
    url: login.url ?? null,
    instructions: login.instructions ?? null,
    progress: login.progress ?? null,
    ...(login.notice === undefined ? {} : { notice: login.notice }),
  };
}

function isReleaseStatus(value: unknown): value is ReleaseStatus | null | undefined {
  if (isNullish(value)) return true;
  if (!isObject(value) || !isOptionalString(value.web)) return false;
  return isNullish(value.pending) || (isObject(value.pending) && isOptionalString(value.pending.title));
}

const INDEX_EVENTS: Record<IndexEvent["kind"], (event: Record<string, unknown>) => boolean> = {
  workspace_upserted: (event) => hasId(event.workspace),
  workspace_removed: (event) => typeof event.workspaceId === "string",
  thread_upserted: (event) => hasThread(event.thread),
  thread_removed: (event) => typeof event.threadId === "string",
  theme_changed: (event) => isTheme(event.theme),
  settings_changed: (event) => isSettings(event.settings),
  init_changed: (event) => isOptionalString(event.init),
  widgets_changed: (event) => isWidgetList(event.widgets),
  models_changed: (event) => isSeq(event.models),
  login_changed: (event) => isLoginActivity(event.login),
  release_changed: (event) => isReleaseStatus(event.release),
};

/** The theme when the daemon sends none (DMN-1273): the built-in themes only. */
export const NO_THEME: Theme = { css: null };

/** The settings when the daemon sends none: every default, no binding over the default keymap. */
export const NO_SETTINGS: Settings = { ui: {}, keymap: [], error: null };

function isTheme(value: unknown): value is Theme {
  return isObject(value) && (value.css === null || typeof value.css === "string");
}

function isKeymapEntry(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.mode === "string" &&
    typeof value.keys === "string" &&
    typeof value.command === "string"
  );
}

/** A `views/<id>` keymap (PRT-060): `[keymap]`-shaped entries with optional string `args`. */
function isWorkspaceKeymap(value: unknown): value is WorkspaceBinding[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isKeymapEntry(entry) &&
        (entry.args === undefined ||
          (Array.isArray(entry.args) && entry.args.every((arg: unknown) => typeof arg === "string"))),
    )
  );
}

function isModus(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    isOptionalString(value.description) &&
    Array.isArray(value.views) &&
    value.views.every(
      (view: unknown) =>
        isObject(view) && typeof view.id === "string" && typeof view.title === "string" && view.layout !== undefined,
    ) &&
    isWorkspaceKeymap(value.keymap)
  );
}

function isSettings(value: unknown): value is Settings {
  return (
    isObject(value) &&
    isObject(value.ui) &&
    isWorkspaceKeymap(value.keymap) &&
    (value.error === null || typeof value.error === "string") &&
    (isNullish(value.modi) || (Array.isArray(value.modi) && value.modi.every(isModus))) &&
    (value.shell === undefined ||
      value.shell === null ||
      (isObject(value.shell) && Object.values(value.shell).every((reference) => typeof reference === "string"))) &&
    (value.views === undefined ||
      value.views === null ||
      (isObject(value.views) &&
        isObject(value.views.default) &&
        typeof value.views.default.id === "string" &&
        typeof value.views.default.title === "string" &&
        value.views.default.layout !== undefined))
  );
}

const THREAD_EVENTS: Record<ThreadEvent["kind"], (event: Record<string, unknown>) => boolean> = {
  pi: (event) => isObject(event.event) && typeof event.event.type === "string",
  history: (event) => isObject(event.session) && Array.isArray(event.messages),
  process: (event) => isObject(event.state) && typeof event.state.state === "string",
  interaction_resolved: (event) =>
    typeof event.id === "string" && isObject(event.resolution) && typeof event.resolution.by === "string",
  interaction: (event) => isObject(event.request) && typeof event.request.id === "string",
  interaction_cancelled: (event) => typeof event.id === "string",
  presentation: (event) => isObject(event.request) && typeof event.request.method === "string",
  commands: (event) => Array.isArray(event.commands),
  extension_error: (event) => isObject(event.error),
  command_output: (event) => typeof event.text === "string",
  open_file: (event) =>
    typeof event.id === "string" && typeof event.connection === "number" && typeof event.path === "string",
  notify: (event) =>
    typeof event.id === "string" &&
    typeof event.connection === "number" &&
    typeof event.title === "string" &&
    typeof event.body === "string",
  unknown: (event) => "raw" in event,
};

function checkKind(table: Record<string, (event: Record<string, unknown>) => boolean>, event: unknown): boolean {
  if (!isObject(event) || typeof event.kind !== "string" || !Object.hasOwn(table, event.kind)) {
    return false;
  }
  return table[event.kind]?.(event) === true;
}

function isWidgetInfo(value: unknown): value is WidgetInfo {
  return (
    isObject(value) &&
    typeof value.name === "string" &&
    (value.source === "workspace" || value.source === "user") &&
    typeof value.version === "string" &&
    isOptionalString(value.entry)
  );
}

function isWidgetList(value: unknown): value is WidgetInfo[] {
  return Array.isArray(value) && value.every(isWidgetInfo);
}

const VIEWS_EVENTS: Record<ViewsEvent["kind"], (event: Record<string, unknown>) => boolean> = {
  views_manifest: () => true,
  views_widgets: (event) => isWidgetList(event.widgets),
  views_methods: (event) => isStringArray(event.methods),
  views_keymap: (event) => isWorkspaceKeymap(event.keymap),
  views_init: (event) => isOptionalString(event.init),
  widget_stored: (event) => typeof event.instance === "string" && typeof event.key === "string" && "value" in event,
};

/** An event checked against its topic's table: as it came, its checked fields being all the client branches on. */
const checked = (table: Record<string, (event: Record<string, unknown>) => boolean>) => (event: unknown) =>
  checkKind(table, event) ? (event as TopicEvent) : undefined;

const viewEvent = checked(VIEWS_EVENTS);
function decodeViewEvent(raw: unknown) {
  const event = viewEvent(raw);
  if (event?.kind !== "views_keymap") return event;
  const { palette: presets, overlay: panels, ...rest } = event;
  const palette = decode.decodeOrUndefined(PaletteSnapshot, presets);
  const overlay = decode.decodeOrUndefined(OverlaySnapshot, panels);
  if ((presets !== undefined && !palette) || (panels !== undefined && !overlay)) return undefined;
  return { ...rest, ...(palette && { palette }), ...(overlay && { overlay }) };
}

/** The event of each kind of topic, or `undefined`; a job's, a workspace's jobs' and a terminal's by their shape. */
const EVENTS: Record<ParsedTopic["kind"], (event: unknown) => TopicEvent | undefined> = {
  index: checked(INDEX_EVENTS),
  thread: checked(THREAD_EVENTS),
  views: decodeViewEvent,
  job: (event) => decode.decodeOrUndefined(JobEvent, event),
  jobs: (event) => decode.decodeOrUndefined(JobsEvent, event),
  terminal: (event) => decode.decodeOrUndefined(TerminalEvent, event),
};

/** Decodes the `event` of a frame on `topic`: its kind must belong to the topic's kind. */
function decodeTopicEvent(topic: ParsedTopic, event: unknown): Decoded<TopicEvent> {
  const made = EVENTS[topic.kind](event);
  return made === undefined ? invalid(`not a ${topic.kind} event`) : valid(made);
}

/** Decodes the `event` of a transient frame (PRT-054): a plugin's `signal`, only on a thread topic. */
function decodeTransientEvent(topic: ParsedTopic, event: unknown): Decoded<TransientEvent> {
  if (!isObject(event) || event.kind !== "signal" || topic.kind !== "thread") {
    return invalid(`not a transient event of ${topic.kind}`);
  }
  if (typeof event.name !== "string") {
    return invalid("a `signal` needs a `name`");
  }
  return valid({ kind: "signal", name: event.name, data: event.data ?? null });
}

/** Decodes the `request` of a window request frame (PRT-124, PRT-131, DMN-375): `run_command`, `check_widget`, a
 * login's `login_url`, `login_progress`, `login_input` and `login_input_closed` (PRT-627), or an agent's `notify`. */
function decodeWindowRequest(request: unknown): Decoded<WindowRequest> {
  if (!isObject(request)) {
    return invalid("a window request needs a `request` object");
  }
  switch (request.kind) {
    case "run_command": {
      const { command, args } = request;
      return typeof command === "string" && isStringArray(args)
        ? valid({ kind: "run_command", command, args })
        : invalid("`run_command` needs a string `command` and string `args`");
    }
    case "check_widget": {
      const { reference, version, timeoutMs } = request;
      return typeof reference === "string" && isOptionalString(version) && isSeq(timeoutMs)
        ? valid({ kind: "check_widget", reference, version: version ?? null, timeoutMs })
        : invalid("`check_widget` needs a string `reference`, a `version` and a `timeoutMs`");
    }
    case "login_url": {
      const { providerId, name, url, launchUrl, instructions } = request;
      return typeof providerId === "string" &&
        typeof name === "string" &&
        typeof url === "string" &&
        isOptionalString(launchUrl) &&
        isOptionalString(instructions)
        ? valid({
            kind: "login_url",
            providerId,
            name,
            url,
            launchUrl: launchUrl ?? null,
            instructions: instructions ?? null,
          })
        : invalid("`login_url` needs a string `providerId`, `name` and `url`");
    }
    case "login_progress": {
      const { providerId, name, message } = request;
      return typeof providerId === "string" && typeof name === "string" && typeof message === "string"
        ? valid({ kind: "login_progress", providerId, name, message })
        : invalid("`login_progress` needs a string `providerId`, `name` and `message`");
    }
    case "login_input": {
      const { providerId, name, message, placeholder, secret } = request;
      return typeof providerId === "string" &&
        typeof name === "string" &&
        typeof message === "string" &&
        isOptionalString(placeholder)
        ? valid({
            kind: "login_input",
            providerId,
            name,
            message,
            placeholder: placeholder ?? null,
            ...(secret === true ? { secret } : {}),
          })
        : invalid("`login_input` needs a string `providerId`, `name` and `message`");
    }
    case "login_input_closed": {
      const { requestId } = request;
      return typeof requestId === "string"
        ? valid({ kind: "login_input_closed", requestId })
        : invalid("`login_input_closed` needs a string `requestId`");
    }
    case "notify": {
      const { threadId, title, body, url, tag } = request;
      return isOptionalString(threadId) &&
        typeof title === "string" &&
        typeof body === "string" &&
        isOptionalString(url) &&
        isOptionalString(tag)
        ? valid({ kind: "notify", threadId: threadId ?? null, title, body, url: url ?? null, tag: tag ?? null })
        : invalid("`notify` needs a string `title` and `body`; `threadId`, `url` and `tag` are strings when given");
    }
    default:
      return invalid("unknown window request `kind`");
  }
}

/** Decodes a JSON-parsed daemon frame (PRT-010, PRT-022, PRT-023, PRT-054, PRT-124). */
export function decodeServerFrame(value: unknown): Decoded<ServerFrame> {
  if (!isObject(value)) {
    return invalid("a frame must be a JSON object");
  }
  switch (value.type) {
    case "thread_starting": {
      const { id, threadId } = value;
      const thread = decode.decodeOrUndefined(ProfileName, threadId);
      return typeof id === "string" && thread !== undefined
        ? valid(Object.freeze({ type: "thread_starting", id, threadId: thread }))
        : invalid("A thread start needs the create request ID and a valid provisional thread ID.");
    }
    case "response": {
      const { id, ok } = value;
      if (typeof id !== "string" || typeof ok !== "boolean") {
        return invalid("a response needs a string `id` and a boolean `ok`");
      }
      if (ok) {
        if (value.error !== undefined) {
          return invalid("a successful response has no `error`");
        }
        return valid({ type: "response", id, ok, result: value.result ?? null });
      }
      if (value.error === undefined || value.result !== undefined) {
        return invalid("a failed response needs an `error` and no `result`");
      }
      const error = decodeErrorBody(value.error);
      return error.ok ? valid({ type: "response", id, ok, error: error.value }) : error;
    }
    case "event": {
      const { topic, epoch, seq } = value;
      const parsed = typeof topic === "string" ? parseTopic(topic) : undefined;
      if (typeof topic !== "string" || parsed === undefined || typeof epoch !== "string" || !isSeq(seq)) {
        return invalid("an event needs a valid `topic`, a string `epoch` and a non-negative integer `seq`");
      }
      const event = decodeTopicEvent(parsed, value.event);
      if (!event.ok) {
        return invalid(`invalid event for topic ${topic}: ${event.error}`);
      }
      return valid({ type: "event", topic, epoch, seq, event: event.value });
    }
    case "resync_required": {
      const { topic } = value;
      if (typeof topic !== "string" || parseTopic(topic) === undefined) {
        return invalid("`resync_required` needs a valid `topic`");
      }
      return valid({ type: "resync_required", topic });
    }
    case "transient": {
      const { topic } = value;
      const parsed = typeof topic === "string" ? parseTopic(topic) : undefined;
      if (typeof topic !== "string" || parsed === undefined) {
        return invalid("a transient frame needs a valid `topic`");
      }
      const event = decodeTransientEvent(parsed, value.event);
      return event.ok ? valid({ type: "transient", topic, event: event.value }) : event;
    }
    case "window_request": {
      const { id } = value;
      if (typeof id !== "string") {
        return invalid("a window request needs a string `id`");
      }
      const request = decodeWindowRequest(value.request);
      return request.ok ? valid({ type: "window_request", id, request: request.value }) : request;
    }
    default:
      return invalid("unknown frame `type`");
  }
}

/** Decodes the result of `system.hello` (PRT-005, PRT-150). */
export function decodeHelloResult(value: unknown): Decoded<HelloResult> {
  if (
    !isObject(value) ||
    typeof value.protocol !== "number" ||
    typeof value.daemon !== "string" ||
    typeof value.omp !== "string" ||
    !isStringArray(value.warnings) ||
    typeof value.widgetBase !== "string" ||
    typeof value.fileBase !== "string" ||
    !isStringArray(value.methods) ||
    !isSeq(value.connection)
  ) {
    return invalid(
      "expected `protocol`, `daemon`, `omp`, `warnings`, `widgetBase`, `fileBase`, `methods` and `connection`",
    );
  }
  return valid({
    protocol: value.protocol,
    daemon: value.daemon,
    omp: value.omp,
    warnings: value.warnings,
    widgetBase: value.widgetBase,
    fileBase: value.fileBase,
    methods: value.methods,
    connection: value.connection,
  });
}

/** Decodes the result of `subscribe` (PRT-020). */
export function decodeSubscribeResult(value: unknown): Decoded<SubscribeResult> {
  if (isObject(value) && typeof value.epoch === "string") {
    const { epoch } = value;
    if (value.mode === "replay" && isSeq(value.fromSeq)) {
      return valid({ mode: "replay", epoch, fromSeq: value.fromSeq });
    }
    if (value.mode === "snapshot" && isSeq(value.seq) && "state" in value) {
      return valid({ mode: "snapshot", epoch, seq: value.seq, state: value.state });
    }
  }
  return invalid("expected a `replay` ({epoch, fromSeq}) or a `snapshot` ({epoch, seq, state})");
}

/** Decodes the state of an `index` snapshot; a missing `theme` is {@link NO_THEME}, missing `settings`
 * {@link NO_SETTINGS}, missing `widgets` none (the user host's widgets, PRT-470), a missing `init` (the user's init
 * file version, PRT-095), a missing `models` (the count of
 * usable models, PRT-141) and a missing `login` (the running login, DMN-290) `null`. */
export function decodeIndexSnapshot(value: unknown): Decoded<IndexSnapshot> {
  if (
    !isObject(value) ||
    !Array.isArray(value.workspaces) ||
    !value.workspaces.every(hasId) ||
    !Array.isArray(value.threads) ||
    !value.threads.every(hasThread)
  ) {
    return invalid("expected `workspaces` and `threads`, each a list of objects with an `id`");
  }
  const theme = value.theme ?? NO_THEME;
  if (!isTheme(theme)) {
    return invalid("expected `theme` to be `{ css: string | null }`");
  }
  const settings = value.settings ?? NO_SETTINGS;
  if (!isSettings(settings)) {
    return invalid("expected `settings` to be `{ ui, keymap: { mode, keys, command }[], error }`");
  }
  if (!isOptionalString(value.init)) {
    return invalid("expected `init` to be a string or `null`");
  }
  if (!(isNullish(value.widgets) || isWidgetList(value.widgets))) {
    return invalid("expected `widgets` to be a list of `{ name, source, version, entry }`");
  }
  if (!(isNullish(value.models) || isSeq(value.models))) {
    return invalid("expected `models` to be a count or `null`");
  }
  if (!isLoginActivity(value.login)) {
    return invalid("expected `login` to be `{ providerId, name, url, instructions, progress }` or `null`");
  }
  if (!isReleaseStatus(value.release)) {
    return invalid("expected `release` to be `{ web, pending: { title } | null }` or `null`");
  }
  const login = loginActivity(value.login);
  // Every list holds objects with a string `id`, the key the model files them under.
  return valid({
    ...(value as IndexSnapshot),
    theme,
    settings,
    init: value.init ?? null,
    widgets: value.widgets ?? [],
    models: value.models ?? null,
    login,
    release: value.release ?? null,
  });
}

const THREAD_STATE_FIELDS: Record<keyof ThreadState, (field: unknown) => boolean> = {
  process: (field) => isObject(field) && typeof field.state === "string",
  session: isNullableObject,
  settled: (field) => typeof field === "boolean",
  transcript: Array.isArray,
  streaming: isNullableObject,
  tools: Array.isArray,
  queue: isObject,
  interactions: Array.isArray,
  presentation: isObject,
  commands: Array.isArray,
  todo_phases: Array.isArray,
  notices: Array.isArray,
  open_file: isNullableObject,
  notify: isNullableObject,
};

/** Decodes the state of a `thread/<id>` snapshot: the daemon's `ThreadState` (PRT-021). */
export function decodeThreadState(value: unknown): Decoded<ThreadState> {
  const state = value;
  if (!isObject(state)) {
    return invalid("a thread state must be an object");
  }
  for (const [field, check] of Object.entries(THREAD_STATE_FIELDS)) {
    if (!check(state[field])) {
      return invalid(`invalid or missing thread state field \`${field}\``);
    }
  }
  // Every field checked above; nested omp wire objects are the reducer's business.
  return valid(value as ThreadState);
}

function isStoredMap(value: unknown): value is Record<string, Record<string, unknown>> {
  return isObject(value) && Object.values(value).every(isObject);
}

/** Decodes the state of a `views/<workspaceId>` snapshot (PRT-040, PRT-060, PRT-095); `manifest`, `init` and
 * `declared` (PRT-510) default to `null`, `keymap` to no bindings, `methods` to none. */
export function decodeViewsState(value: unknown): Decoded<ViewsState> {
  if (
    !isObject(value) ||
    !isWidgetList(value.widgets) ||
    !isStoredMap(value.stored) ||
    !(value.keymap === undefined || isWorkspaceKeymap(value.keymap)) ||
    !isOptionalString(value.init) ||
    !(value.methods === undefined || isStringArray(value.methods))
  ) {
    return invalid("expected `{ manifest, widgets: { source, name, version, entry }[], stored, keymap? }`");
  }
  const overlay = decode.decodeOrUndefined(OverlaySnapshot, value.overlay);
  if (value.overlay !== undefined && !overlay)
    return invalid("The workspace overlay is invalid. The client cannot restore these panels.");
  const raw = value.palette;
  const palette = raw === undefined ? undefined : decode.decodeOrUndefined(PaletteSnapshot, raw);
  if (raw !== undefined && palette === undefined)
    return invalid("The workspace palette is invalid. The client cannot restore these commands and shortcuts.");
  return valid({
    ...(palette && { palette }),
    ...(overlay && { overlay }),
    manifest: value.manifest ?? null,
    declared: value.declared ?? null,
    widgets: value.widgets,
    stored: value.stored,
    keymap: value.keymap ?? [],
    init: value.init ?? null,
    methods: value.methods ?? [],
  });
}

/** Decodes the state of a `job/<id>` snapshot (PRT-041, PRT-637). */
export const decodeJobState = (value: unknown): Decoded<JobState> =>
  decoded(JobState, value, "`{ job: { id, workspaceId, command, startedAt, status }, lines, dropped }`");

/** Decodes the state of a `terminal/<id>` snapshot (TRM-100, TRM-103, PRT-637). */
export const decodeTerminalState = (value: unknown): Decoded<TerminalState> =>
  decoded(
    TerminalState,
    value,
    "`{ terminal: { id, workspaceId, command, cwd, cols, rows, startedAt, status }, scrollback, dropped }`",
  );

/** Decodes the state of a `jobs/<workspaceId>` snapshot (PRT-200, PRT-637); `error` defaults to `null`. */
export function decodeJobsState(value: unknown): Decoded<JobsState> {
  const state = decoded(JobsState, value, "`{ jobs: { name, job, status, run, lastRun, nextAt }[], error }`");
  return state.ok ? valid({ ...state.value, error: state.value.error ?? null }) : state;
}
