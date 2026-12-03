/**
 * What the agent waits on the user for (DMN-050..DMN-052, DMN-055, AGT-096, AGT-097), in the thread host:
 *
 * - Dialogs: the `ask` tool's HTML form (`form` request, as omp's `ask`: the app's form card renders it) and every pi
 *   extension's `ctx.ui` `select` / `confirm` / `input` / `editor` become `interaction` events; the kernel's
 *   `interaction.respond` reaches `Dialogs.respond` (`thread.interaction_respond`), which emits `interaction_resolved`
 *   and settles the waiting call. A dialog whose call is aborted or times out emits `interaction_cancelled`.
 * - Cards: an `omfp_card` call with `wait` waits for the kernel's `card.answer` (`thread.card_answer`).
 */

import type {
  ExtensionAPI,
  ExtensionRunner,
  ExtensionUIContext,
  ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import type { DialogRequest } from "@omfp/core";
import type { CardAnswer, InteractionResponse } from "@omfp/protocol";
import { Type } from "typebox";
import type { CardAnswerToHost, InteractionAnswer } from "../../../features/agents/contract.ts";
import { RpcFailure } from "../../../rpc.ts";
import type { ThreadHostContext } from "../../feature.ts";
import { isSubagentHost } from "../subagents/contract.ts";
import { errorText, textResult } from "./common.ts";

/** A dialog request without its id, which `Dialogs.open` picks. */
type NewDialog = DialogRequest extends infer R ? (R extends DialogRequest ? Omit<R, "id"> : never) : never;

/** The pending dialogs of one thread host. */
export class Dialogs {
  readonly #pending = new Map<string, (response: InteractionResponse | undefined) => void>();

  constructor(private readonly host: ThreadHostContext) {}

  /**
   * Shows `request` in the windows and waits for its answer; `undefined` when `signal` aborts it or `timeoutMs` runs
   * out (the windows then close it).
   */
  open(request: NewDialog, signal?: AbortSignal, timeoutMs?: number): Promise<InteractionResponse | undefined> {
    const id = crypto.randomUUID();
    const { promise, resolve } = Promise.withResolvers<InteractionResponse | undefined>();
    if (signal?.aborted) return Promise.resolve(undefined);
    const withdraw = () => {
      if (!this.#pending.delete(id)) return;
      this.host.emit({ kind: "interaction_cancelled", id });
      resolve(undefined);
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(withdraw, timeoutMs);
    signal?.addEventListener("abort", withdraw, { once: true });
    this.#pending.set(id, (response) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", withdraw);
      resolve(response);
    });
    this.host.emit({
      kind: "interaction",
      request: { ...request, id, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) } as DialogRequest,
    });
    return promise;
  }

  /** A window's answer (`thread.interaction_respond`): the first one wins. */
  respond(answer: InteractionAnswer): null {
    const settle = this.#pending.get(answer.interactionId);
    if (settle === undefined) {
      throw new RpcFailure("already_resolved", `interaction ${answer.interactionId} is no longer pending`);
    }
    this.#pending.delete(answer.interactionId);
    this.host.emit({ kind: "interaction_resolved", id: answer.interactionId, resolution: answer.resolution });
    settle("cancelled" in answer.response ? undefined : answer.response);
    return null;
  }

  /** `ctx.ui`'s dialogs over this host's windows, the rest of `base` kept (presentation, TUI no-ops). */
  uiContext(base: ExtensionUIContext): ExtensionUIContext {
    const value = (response: InteractionResponse | undefined) =>
      response !== undefined && "value" in response ? response.value : undefined;
    return {
      ...base,
      select: async (title: string, options: string[], opts?: ExtensionUIDialogOptions) =>
        value(await this.open({ method: "select", title, options }, opts?.signal, opts?.timeout)),
      confirm: async (title: string, message: string, opts?: ExtensionUIDialogOptions) => {
        const response = await this.open({ method: "confirm", title, message }, opts?.signal, opts?.timeout);
        return response !== undefined && "confirmed" in response && response.confirmed;
      },
      input: async (title: string, placeholder?: string, opts?: ExtensionUIDialogOptions) =>
        value(
          await this.open(
            { method: "input", title, ...(placeholder === undefined ? {} : { placeholder }) },
            opts?.signal,
            opts?.timeout,
          ),
        ),
      editor: async (title: string, prefill?: string) =>
        value(await this.open({ method: "editor", title, ...(prefill === undefined ? {} : { prefill }) })),
    };
  }

  /** Routes the dialogs of `runner`'s `ctx.ui` here (after every bind, which sets a new context). */
  install(runner: ExtensionRunner): void {
    runner.setUIContext(this.uiContext(runner.getUIContext()), "rpc");
  }
}

/** The waiting `omfp_card` calls of one thread host, by tool call id. */
export class Cards {
  readonly #waiting = new Map<string, (answer: CardAnswer) => void>();

  /** Waits for the answer of card `toolCallId`; `undefined` once `signal` aborts or `timeoutMs` runs out. */
  wait(
    toolCallId: string,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): Promise<CardAnswer | undefined> {
    // An abort before the wait (e.g. while the card's code compiled) fires no `abort` event any more.
    if (signal?.aborted) return Promise.resolve(undefined);
    const { promise, resolve } = Promise.withResolvers<CardAnswer | undefined>();
    const stop = () => {
      this.#waiting.delete(toolCallId);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(undefined);
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    this.#waiting.set(toolCallId, (answer) => {
      this.#waiting.delete(toolCallId);
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(answer);
    });
    return promise;
  }

  /** `card.answer` (`thread.card_answer`): the first answer ends the wait. */
  answer({ toolCallId, answer }: CardAnswerToHost): null {
    const settle = this.#waiting.get(toolCallId);
    if (settle === undefined)
      throw new RpcFailure("already_resolved", `no omfp_card call ${toolCallId} waits for an answer`);
    settle(answer);
    return null;
  }
}

const ASK_DESCRIPTION = `Ask the user to fill in one HTML form; blocks until they submit or cancel.

Ask only for materially different tradeoffs the user must decide.
Default: act using code/config/docs/history and conventions.
Several viable choices: pick conservative/standard, proceed, state choice.

- \`html\`: one <form> of plain semantic HTML, rendered natively in the user's omfp window.
  - NEVER <script>, <style>, style=, or buttons (<button>, type="submit"): the UI supplies Submit and Cancel.
- Every control needs a name; the submitted form data arrives as JSON \`{"name": value}\`.
- One-of: \`<input type="radio">\`; many-of: type="checkbox"; long lists: <select>.
- Wrap each control in a <label>; group a question in a <fieldset> with a <legend>, or put it in a <p> right before the group.
- Radio and checkbox groups automatically get an "Other" free-text answer. NEVER add your own "Other" option or a text field for it.
- Preselect your recommendation with checked/selected/value.
- Context the user needs to decide (findings, tradeoffs, diffs, drafts) goes inside the form: <p>, <ul>, <table>, <pre>.
- Keep forms short: a few questions, 2–5 options each; ask follow-ups in a later call.
- Yes/no decisions on a series of items: a <booldeck> of <card>s, each answered yes (true) or no (false).
- Answer values: radio group or <select> → the chosen value; checkbox group or <select multiple> → an array; a lone
  checkbox or radio group left unchecked → omitted; type="number" → a number; text fields → their text.
- Example:
\`\`\`html
<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file, no new service</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared across instances, needs ops</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>
\`\`\``;

/** Registers `ask` and `omfp_card`. */
export function registerInteractionTools(
  pi: ExtensionAPI,
  host: ThreadHostContext,
  dialogs: Dialogs,
  cards: Cards,
): void {
  pi.registerTool({
    name: "ask",
    label: "Ask",
    description: ASK_DESCRIPTION,
    parameters: Type.Object({ html: Type.String({ description: "one HTML <form>" }) }),
    executionMode: "sequential",
    async execute(_id, args, signal, _onUpdate, ctx) {
      if (!/<(input|select|textarea)\b[^>]*\bname\s*=/i.test(args.html)) {
        throw new Error(
          "the form has no named controls. Put at least one <input>, <select> or <textarea> with a `name` attribute inside the <form>.",
        );
      }
      const response = await dialogs.open({ method: "form", html: args.html }, signal);
      if (signal?.aborted) throw new Error("Ask input was cancelled");
      if (response === undefined || !("data" in response)) {
        ctx.abort();
        throw new Error("Ask tool was cancelled by the user");
      }
      // The transcript's `ask` card lists each answer under its control's name.
      const answers = Object.entries(response.data).map(([name, value]) => ({
        name,
        question: name,
        answer: Array.isArray(value)
          ? value.map(String).join(", ")
          : typeof value === "boolean"
            ? value
              ? "yes"
              : "no"
            : String(value),
      }));
      return textResult(`User answers:\n${JSON.stringify(response.data, null, 2)}`, { answers });
    },
  });

  pi.registerTool({
    name: "omfp_card",
    label: "Card",
    description:
      "Draws a widget (a React component, as in views) in this tool call's card in the chat, for one moment of the " +
      "conversation: a terminal showing something (useTerminal), a chart of a result, a question with its own " +
      "controls. Nothing is written; content that should stay goes in a mount (omfp_ui_mount). Give exactly one of " +
      "widget, a reference (a widget the workspace declares, by name; omfp:<name>), and code, the source of a " +
      "one-file component (default export) compiled now as card.tsx: it imports only react, react/jsx-runtime, " +
      "react-dom, omfp/sdk and omfp/kit, and a compile error is this tool's error. props are the component's props, " +
      'title the card\'s title. Answers JSON: {"status":"shown"} at once without wait. With wait: true it waits for ' +
      "the user: the widget calls submit(value) (any JSON) or cancel() of useAnswer() from omfp/sdk, and the tool " +
      'answers {"status":"submitted","value":…} or {"status":"cancelled"} (the card also offers Cancel itself); with ' +
      'timeoutSeconds, {"status":"timeout"} once they passed. The widget mounts again whenever the card is shown, so ' +
      "a waiting widget draws its finished state from useAnswer().state instead of asking again. Read " +
      "omfp://docs/widgets, section Cards in the chat, before writing one.",
    parameters: Type.Object({
      widget: Type.Optional(
        Type.String({ minLength: 1, description: "A widget reference: a declared widget's name; omfp:<name>." }),
      ),
      code: Type.Optional(
        Type.String({
          minLength: 1,
          description: "The source of a one-file React component (default export), compiled as card.tsx.",
        }),
      ),
      props: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "The component's props." })),
      title: Type.Optional(Type.String({ description: "The card's title." })),
      wait: Type.Optional(
        Type.Boolean({
          description: "Wait until the user answers through useAnswer() (or cancels) and answer with it.",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: "With wait: stop waiting after this long; the answer's status is then timeout.",
        }),
      ),
    }),
    async execute(toolCallId, args, signal, onUpdate) {
      // A subagent's tool calls are not in the thread's chat: its card would show nowhere, nobody could answer it.
      if (isSubagentHost(host)) {
        throw new Error(
          "omfp_card is not available to subagents: nobody sees their tool calls. Put what to show in your result, " +
            "or ask the user with `ask`.",
        );
      }
      if ((args.widget === undefined) === (args.code === undefined)) {
        throw new Error(
          "give exactly one of `widget` (a widget reference) and `code` (the source of a one-file component)",
        );
      }
      if (args.timeoutSeconds !== undefined && args.wait !== true) {
        throw new Error("`timeoutSeconds` needs `wait: true`: a card without wait answers at once");
      }
      if (args.code !== undefined) {
        try {
          await host.callKernel("widgets.compile", { code: args.code });
        } catch (error) {
          throw new Error(errorText(error));
        }
      }
      if (args.wait !== true) return textResult(JSON.stringify({ status: "shown" }), { status: "shown" });
      const waiting = cards.wait(
        toolCallId,
        signal,
        args.timeoutSeconds === undefined ? undefined : args.timeoutSeconds * 1000,
      );
      // From now on `card.answer` reaches the wait: the partial result tells the windows (and tests) so.
      onUpdate?.(textResult(JSON.stringify({ status: "waiting" }), { status: "waiting" }));
      const answer = await waiting;
      if (signal?.aborted) throw new Error("The card's wait was aborted");
      const result =
        answer === undefined
          ? { status: "timeout" }
          : answer.kind === "submit"
            ? { status: "submitted", value: answer.value }
            : { status: "cancelled" };
      return textResult(JSON.stringify(result), result);
    },
  });
}
