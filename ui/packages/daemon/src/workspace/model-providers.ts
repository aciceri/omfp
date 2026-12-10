/** Validate the user init's chat-model declarations and copy only supported metadata, never credentials. */

import { builtinProviders, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { DeclaredChatModel, DeclaredModelProvider } from "../contracts.ts";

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
  // The static catalog omits dynamic providers; google-ai-ultra needs an app-supplied client.
  builtinIds ??= new Set([
    ...getBuiltinProviders(),
    ...builtinProviders().map((provider) => provider.id),
    "google-ai-ultra",
  ]);
  return builtinIds.has(id);
}

/** An object with only the declared fields; never quote its contents in validation errors. */
function fields(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label}: expected an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label}: expected a plain object`);
  }
  if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || !allowed.includes(key))) {
    throw new TypeError(`${label}: only ${allowed.join(", ")} are supported`);
  }
  return value as Record<string, unknown>;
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

function modelOf(value: unknown, label: string): DeclaredChatModel {
  const { id, name, contextWindow, maxTokens } = fields(value, ["id", "name", "contextWindow", "maxTokens"], label);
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
  return {
    id,
    ...(name === undefined ? {} : { name }),
    ...(context === undefined ? {} : { contextWindow: context }),
    ...(max === undefined ? {} : { maxTokens: max }),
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
  if (!Array.isArray(models) || models.length === 0) throw new TypeError(`${label}: models must be a non-empty array`);
  const ids = new Set<string>();
  const checked: DeclaredChatModel[] = [];
  for (let index = 0; index < models.length; index += 1) {
    const modelLabel = `${label}: models[${index}]`;
    const copy = modelOf(models[index], modelLabel);
    if (ids.has(copy.id)) throw new TypeError(`${modelLabel}: duplicate model id`);
    ids.add(copy.id);
    checked.push(copy);
  }
  return { id, baseUrl: url, ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }), models: checked };
}
