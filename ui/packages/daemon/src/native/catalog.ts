/**
 * The models of a native account (DMN-2050): what each installed CLI reports, in one shape. A model carries its own
 * reasoning levels, since they differ between the models of one account. The provider is the harness's kind and the
 * `id` is what the CLI takes back. Read by the adapters of a running session and by `hosts/native-models.ts`.
 */
import { isObject } from "@omfp/core";
import type { AvailableModel } from "@omfp/protocol";

const said = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
function distinct(values: readonly unknown[]): string[] {
  return [...new Set(values.map(said).filter((value) => value !== undefined))];
}

/** The level a model runs with: the one wanted when it takes it, else its default, else its strongest. */
export function levelFor(
  model: Pick<AvailableModel, "thinkingLevels" | "defaultThinkingLevel">,
  wanted: string | undefined,
): string | undefined {
  const levels = model.thinkingLevels ?? [];
  if (wanted !== undefined && levels.includes(wanted)) return wanted;
  return model.defaultThinkingLevel ?? levels.at(-1);
}

function entry(
  provider: string,
  id: string,
  name: string,
  levels: readonly string[],
  fallback: string | undefined,
  more: { readonly description?: string | undefined; readonly isDefault?: boolean; readonly older?: boolean },
): AvailableModel {
  const level = fallback !== undefined && levels.includes(fallback) ? fallback : undefined;
  return {
    provider,
    id,
    name,
    ...(more.description === undefined ? {} : { description: more.description }),
    thinkingLevels: [...levels],
    ...(level === undefined ? {} : { defaultThinkingLevel: level }),
    ...(more.isDefault ? { isDefault: true } : {}),
    ...(more.older ? { older: true } : {}),
  };
}

export interface Settled {
  readonly model?: string;
  readonly effort?: string;
}

/** What Claude Code's settings resolve to: the model and effort a session without a choice runs with. */
export function claudeSettings(raw: unknown): Settled {
  if (!isObject(raw)) return {};
  const applied = isObject(raw.applied) ? raw.applied : undefined;
  const effective = isObject(raw.effective) ? raw.effective : undefined;
  const effort = said(applied?.effort) ?? said(effective?.effortLevel);
  const model = said(applied?.model) ?? said(effective?.model);
  return { ...(effort === undefined ? {} : { effort }), ...(model === undefined ? {} : { model }) };
}

/**
 * Claude Code lists aliases (`default`, `opus`) beside exact models. An alias moves to a later model with an update,
 * so the list holds what each stands for now, once, under the name of that model rather than "Default".
 */
export function claudeModels(raw: unknown, settled: Settled = {}): AvailableModel[] {
  if (!Array.isArray(raw)) return [];
  const listed = raw.filter(isObject).flatMap((item) => {
    const value = said(item.value);
    return value === undefined ? [] : [{ item, value, id: said(item.resolvedModel) ?? value }];
  });
  const preset = listed.find((one) => one.value === "default")?.id;
  const chosen = listed.find((one) => one.value === settled.model || one.id === settled.model)?.id;
  const standard = chosen ?? preset ?? listed[0]?.id;
  const models = new Map<string, AvailableModel>();
  for (const { item, value, id } of listed) {
    if (models.has(id) || (value === "default" && listed.some((one) => one.id === id && one.value !== "default")))
      continue;
    const levels =
      item.supportsEffort === false || !Array.isArray(item.supportedEffortLevels)
        ? []
        : distinct(item.supportedEffortLevels);
    const fallback = settled.effort !== undefined && levels.includes(settled.effort) ? settled.effort : "high";
    models.set(
      id,
      entry("claude", id, said(item.displayName) ?? value, levels, fallback, {
        description: said(item.description),
        isDefault: id === standard,
        older: item.overflow === true,
      }),
    );
  }
  return [...models.values()];
}

/** Codex's `model/list`; hidden models are its own to use. `settled` is the account's configuration. */
export function codexModels(raw: unknown, settled: Settled = {}): AvailableModel[] {
  if (!Array.isArray(raw)) return [];
  const listed = raw.filter(isObject).flatMap((item) => {
    const id = said(item.model) ?? said(item.id);
    return id === undefined || item.hidden === true ? [] : [{ item, id }];
  });
  const standard = listed.some((one) => one.id === settled.model)
    ? settled.model
    : (listed.find((one) => one.item.isDefault === true) ?? listed[0])?.id;
  return listed.map(({ item, id }) => {
    const efforts = Array.isArray(item.supportedReasoningEfforts) ? item.supportedReasoningEfforts : [];
    const levels = distinct(efforts.map((option) => (isObject(option) ? option.reasoningEffort : undefined)));
    const fallback =
      settled.effort !== undefined && levels.includes(settled.effort)
        ? settled.effort
        : said(item.defaultReasoningEffort);
    return entry("codex", id, said(item.displayName) ?? id, levels, fallback, {
      description: said(item.description),
      isDefault: id === standard,
    });
  });
}

export interface AcpSelect {
  readonly configId: string;
  readonly current?: string;
  readonly options: readonly { readonly value: string; readonly name: string }[];
}

function select(option: Record<string, unknown>, configId: string): AcpSelect {
  const options = new Map<string, string>();
  const flat = (Array.isArray(option.options) ? option.options : []).filter(isObject);
  for (const item of flat.flatMap((one) => (Array.isArray(one.options) ? one.options.filter(isObject) : [one]))) {
    const value = said(item.value);
    if (value !== undefined && !options.has(value)) options.set(value, said(item.name) ?? value);
  }
  const current = said(option.currentValue);
  return {
    configId,
    ...(current === undefined ? {} : { current }),
    options: [...options].map(([value, name]) => ({ value, name })),
  };
}

/** The model and reasoning options of an ACP session. The reasoning one describes the selected model only. */
export function acpChoices(raw: unknown): { readonly model?: AcpSelect; readonly thought?: AcpSelect } {
  let model: AcpSelect | undefined;
  let thought: AcpSelect | undefined;
  for (const option of Array.isArray(raw) ? raw.filter(isObject) : []) {
    const id = said(option.id);
    if (id === undefined || (option.type !== "select" && !Array.isArray(option.options))) continue;
    if (option.category === "thought_level" || option.category === "thinking" || id === "thought_level") {
      const found = select(option, id);
      if (found.options.length > 0) thought ??= found;
    } else if (option.category === "model" || id === "model") model ??= select(option, id);
  }
  return { ...(model === undefined ? {} : { model }), ...(thought === undefined ? {} : { thought }) };
}

/** An Antigravity model beside the levels its session offered while it was selected. */
export function antigravityModel(
  { value, name }: { readonly value: string; readonly name: string },
  thought: AcpSelect | undefined,
  isDefault: boolean,
): AvailableModel {
  const levels = (thought?.options ?? []).map((option) => option.value);
  return entry("antigravity", value, name, levels, thought?.current, { isDefault });
}

/** The exact model behind an alias a Claude profile or its settings may name, such as `opus`. */
export function claudeModelId(raw: unknown, name: string | undefined): string | undefined {
  if (name === undefined || !Array.isArray(raw)) return name;
  const lower = name.toLowerCase();
  const found = raw
    .filter(isObject)
    .find((item) => said(item.value)?.toLowerCase() === lower || said(item.resolvedModel)?.toLowerCase() === lower);
  return said(found?.resolvedModel) ?? said(found?.value) ?? name;
}

/** The model in use, and else the one that stands for it: what an unlisted model can do is not known. */
export function inUse(models: readonly AvailableModel[], id: string | undefined): AvailableModel | undefined {
  return models.find((model) => model.id === id) ?? models.find((model) => model.isDefault) ?? models[0];
}
