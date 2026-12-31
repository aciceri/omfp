/**
 * Validate the user init's chat-model declarations and copy only supported metadata, never credentials (DMN-1692),
 * including how pi sends a thinking level to the model (DMN-1696).
 */

import { types } from "node:util";
import type {
  DeclaredChatModel,
  DeclaredJson,
  DeclaredModelProvider,
  DeclaredThinkingFormat,
  DeclaredThinkingLevel,
} from "../contracts.ts";
import { THINKING_LEVELS } from "../contracts.ts";

export interface ModelProviderDefinition {
  /** Base URL of an OpenAI Chat Completions endpoint. HTTP is allowed only on loopback. */
  baseUrl: string;
  /** Name of an environment variable the daemon reads, omitted if authentication is not required. */
  apiKeyEnv?: string;
  models: readonly DeclaredChatModel[];
}

let builtinIds: ReadonlySet<string> | undefined;

/** Can this provider come from the bundled catalog without an operator declaration? */
export function isBuiltinModelProvider(id: string): boolean {
  if (builtinIds) return builtinIds.has(id);
  // Only a Pi model declaration needs this synchronous catalog. A native-only installation
  // can run a workspace without it. Failure to load it leaves the declaration unregistered.
  const { builtinProviders, getBuiltinProviders }: typeof import("@earendil-works/pi-ai/providers/all") = require(
    Bun.fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/providers/all")),
  );
  // The static catalog omits dynamic providers; google-ai-ultra needs an app-supplied client.
  builtinIds = new Set([
    ...getBuiltinProviders(),
    ...builtinProviders().map((provider) => provider.id),
    "google-ai-ultra",
  ]);
  return builtinIds.has(id);
}

/**
 * The own data fields of `value`, read without running getters (which could throw text of their own), as a fresh
 * record; an accessor field fails.
 */
function dataFields(value: object, label: string): Record<string, unknown> {
  notProxy(value, label);
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string")) {
    throw new TypeError(`${label}: symbol keys are not supported`);
  }
  const copy: Record<string, unknown> = Object.create(null);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!("value" in descriptor)) throw new TypeError(`${label}: getters and setters are not supported`);
    copy[key] = descriptor.value;
  }
  return copy;
}

/** A proxy's traps would run (and could throw text of their own) on every inspection: refuse it first. */
function notProxy(value: object, label: string): void {
  if (types.isProxy(value)) throw new TypeError(`${label}: proxies are not supported`);
}

/** An object with only the declared fields; never quote its contents in validation errors. */
function fields(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object") throw new TypeError(`${label}: expected an object`);
  notProxy(value, label);
  if (Array.isArray(value)) throw new TypeError(`${label}: expected an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label}: expected a plain object`);
  }
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || !allowed.includes(key))) {
    throw new TypeError(`${label}: only ${allowed.join(", ")} are supported`);
  }
  return dataFields(value, label);
}

/** The items of a plain array, read without running getters or a custom iterator. */
function arrayItems(value: unknown[], label: string): unknown[] {
  notProxy(value, label);
  if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError(`${label}: expected a plain array`);
  const own = dataFields(value, label);
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!(String(index) in own)) throw new TypeError(`${label}: arrays cannot have holes`);
    items.push(own[String(index)]);
  }
  if (Object.keys(own).length !== value.length + 1) throw new TypeError(`${label}: arrays cannot have extra fields`);
  return items;
}

function baseUrlOf(value: unknown, label: string): string {
  const error = () => new TypeError(`${label}: baseUrl must be an HTTP(S) URL without userinfo, query or fragment`);
  if (typeof value !== "string" || /[\s\\?#]/u.test(value)) throw error();
  const authority = /^https?:\/\/([^/]+)/iu.exec(value)?.[1];
  const url = URL.parse(value);
  if (authority === undefined || authority.includes("@") || !url || url.username || url.password) throw error();
  const { hostname } = url;
  // URL canonicalizes IPv4 to dotted decimal. A DNS name beginning with 127. is not loopback.
  const loopback = hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(hostname);
  if (url.protocol === "http:" && !loopback) throw new TypeError(`${label}: baseUrl must use HTTPS except on loopback`);
  return url.href.replace(/\/+$/u, "");
}

function tokenLimit(value: unknown, field: string, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label}: ${field} must be a positive safe integer`);
  }
  return value;
}

/** pi's `openai-completions` thinking formats that need no further configuration. */
const THINKING_FORMATS: readonly DeclaredThinkingFormat[] = [
  "openai",
  "openrouter",
  "deepseek",
  "together",
  "zai",
  "qwen",
  "qwen-chat-template",
  "string-thinking",
];

/**
 * Request fields pi itself sets apart from thinking; sampling parameters, merged over the request body, must not
 * replace them (`store: false` keeps conversations out of provider-side storage).
 */
const RESERVED_SAMPLING_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "store",
  "prompt_cache_key",
  "prompt_cache_retention",
  "tools",
  "tool_choice",
  "tool_stream",
  "max_tokens",
  "max_completion_tokens",
]);

const MAX_JSON_DEPTH = 8;

function booleanOf(value: unknown, field: string, label: string): boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${label}: ${field} must be a boolean`);
  return value;
}

/** A deep copy of plain JSON data. */
function jsonOf(value: unknown, label: string, depth = 0): DeclaredJson {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${label}: numbers must be finite`);
    return value;
  }
  if (depth >= MAX_JSON_DEPTH) throw new TypeError(`${label}: nested deeper than ${MAX_JSON_DEPTH} levels`);
  if (typeof value === "object") notProxy(value, label);
  if (Array.isArray(value)) return arrayItems(value, label).map((item) => jsonOf(item, label, depth + 1));
  return jsonObjectOf(value, label, depth);
}

function jsonObjectOf(value: unknown, label: string, depth: number): Record<string, DeclaredJson> {
  if (value === null || typeof value !== "object") throw new TypeError(`${label}: expected plain JSON data`);
  notProxy(value, label);
  if (Array.isArray(value)) throw new TypeError(`${label}: expected plain JSON data`);
  const prototype = Object.getPrototypeOf(value);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Reflect.ownKeys(value).some((key) => typeof key !== "string")
  ) {
    throw new TypeError(`${label}: expected plain JSON data`);
  }
  const copy: Record<string, DeclaredJson> = {};
  for (const [key, item] of Object.entries(dataFields(value, label))) {
    // pi merges these with Object.assign, where a `__proto__` field would set the request's prototype instead.
    if (key === "__proto__") throw new TypeError(`${label}: __proto__ is not a supported field`);
    copy[key] = jsonOf(item, label, depth + 1);
  }
  return copy;
}

function samplingParamsOf(value: unknown, field: string, label: string): Record<string, DeclaredJson> {
  const params = jsonObjectOf(value, `${label}: ${field}`, 0);
  if (Object.keys(params).some((key) => key.length === 0 || RESERVED_SAMPLING_FIELDS.has(key))) {
    throw new TypeError(`${label}: ${field} cannot set ${[...RESERVED_SAMPLING_FIELDS].join(", ")} or an empty field`);
  }
  return params;
}

function thinkingLevelMapOf(value: unknown, label: string): Partial<Record<DeclaredThinkingLevel, string | null>> {
  const map = fields(value, THINKING_LEVELS, `${label}: thinkingLevelMap`);
  const copy: Partial<Record<DeclaredThinkingLevel, string | null>> = {};
  for (const level of THINKING_LEVELS) {
    const effort = map[level];
    if (effort === undefined) continue;
    if (effort !== null && (typeof effort !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/u.test(effort))) {
      throw new TypeError(`${label}: thinkingLevelMap values must be null or 1 to 64 ASCII letters, digits, _, . or -`);
    }
    copy[level] = effort;
  }
  // pi offers off through high unless mapped to null, xhigh and max only when mapped to a string.
  const offered = THINKING_LEVELS.some((level) =>
    level === "xhigh" || level === "max" ? typeof copy[level] === "string" : copy[level] !== null,
  );
  if (!offered) throw new TypeError(`${label}: thinkingLevelMap must leave at least one thinking level`);
  return copy;
}

function compatOf(value: unknown, label: string): NonNullable<DeclaredChatModel["compat"]> {
  const { thinkingFormat, supportsReasoningEffort } = fields(
    value,
    ["thinkingFormat", "supportsReasoningEffort"],
    `${label}: compat`,
  );
  if (thinkingFormat !== undefined && !THINKING_FORMATS.some((format) => format === thinkingFormat)) {
    throw new TypeError(`${label}: compat.thinkingFormat must be one of ${THINKING_FORMATS.join(", ")}`);
  }
  const effort = booleanOf(supportsReasoningEffort, "compat.supportsReasoningEffort", label);
  return {
    ...(thinkingFormat === undefined ? {} : { thinkingFormat: thinkingFormat as DeclaredThinkingFormat }),
    ...(effort === undefined ? {} : { supportsReasoningEffort: effort }),
  };
}

function samplingByLevelOf(
  value: unknown,
  label: string,
): Partial<Record<DeclaredThinkingLevel, Record<string, DeclaredJson>>> {
  const byLevel = fields(value, THINKING_LEVELS, `${label}: samplingParamsByThinkingLevel`);
  const copy: Partial<Record<DeclaredThinkingLevel, Record<string, DeclaredJson>>> = {};
  for (const level of THINKING_LEVELS) {
    if (byLevel[level] === undefined) continue;
    copy[level] = samplingParamsOf(byLevel[level], `samplingParamsByThinkingLevel.${level}`, label);
  }
  return copy;
}

const MODEL_FIELDS = [
  "id",
  "name",
  "contextWindow",
  "maxTokens",
  "reasoning",
  "thinkingLevelMap",
  "compat",
  "samplingParams",
  "samplingParamsByThinkingLevel",
] as const;

function modelOf(value: unknown, label: string): DeclaredChatModel {
  const model = fields(value, MODEL_FIELDS, label);
  const { id, name, contextWindow, maxTokens } = model;
  if (typeof id !== "string" || id.length === 0 || /\s/u.test(id)) {
    throw new TypeError(`${label}: id must be a non-empty string without whitespace`);
  }
  if (name !== undefined && (typeof name !== "string" || name.trim().length === 0)) {
    throw new TypeError(`${label}: name must be a non-empty string`);
  }
  const context = tokenLimit(contextWindow, "contextWindow", label);
  const max = tokenLimit(maxTokens, "maxTokens", label);
  if ((max ?? 4096) > (context ?? 32768)) {
    throw new TypeError(`${label}: maxTokens cannot exceed contextWindow (defaults: 4096 and 32768)`);
  }
  const reasoning = booleanOf(model.reasoning, "reasoning", label);
  // Without reasoning pi never sends a thinking level, so these would be silently ignored.
  for (const field of ["thinkingLevelMap", "compat"] as const) {
    if (model[field] !== undefined && reasoning !== true) {
      throw new TypeError(`${label}: ${field} requires reasoning: true`);
    }
  }
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(context === undefined ? {} : { contextWindow: context }),
    ...(max === undefined ? {} : { maxTokens: max }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(model.thinkingLevelMap === undefined
      ? {}
      : { thinkingLevelMap: thinkingLevelMapOf(model.thinkingLevelMap, label) }),
    ...(model.compat === undefined ? {} : { compat: compatOf(model.compat, label) }),
    ...(model.samplingParams === undefined
      ? {}
      : { samplingParams: samplingParamsOf(model.samplingParams, "samplingParams", label) }),
    ...(model.samplingParamsByThinkingLevel === undefined
      ? {}
      : { samplingParamsByThinkingLevel: samplingByLevelOf(model.samplingParamsByThinkingLevel, label) }),
  };
}

export function checkModelProvider(id: string, definition: ModelProviderDefinition): DeclaredModelProvider {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id)) {
    throw new TypeError(
      "models.defineProvider: id must start with a lowercase ASCII letter or digit and use at most 64 lowercase letters, digits, _ or -",
    );
  }
  const label = `models.defineProvider(${id})`;
  if (isBuiltinModelProvider(id)) throw new TypeError(`${label}: cannot redefine a built-in provider`);
  const { baseUrl, apiKeyEnv, models } = fields(definition, ["baseUrl", "apiKeyEnv", "models"], label);
  const url = baseUrlOf(baseUrl, label);
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(apiKeyEnv))) {
    throw new TypeError(`${label}: apiKeyEnv must be an environment variable name`);
  }
  const items = Array.isArray(models) ? arrayItems(models, `${label}: models`) : [];
  if (items.length === 0) throw new TypeError(`${label}: models must be a non-empty array`);
  const ids = new Set<string>();
  const checked: DeclaredChatModel[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const modelLabel = `${label}: models[${index}]`;
    const copy = modelOf(items[index], modelLabel);
    if (ids.has(copy.id)) throw new TypeError(`${modelLabel}: duplicate model id`);
    ids.add(copy.id);
    checked.push(copy);
  }
  return { id, baseUrl: url, ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }), models: checked };
}
