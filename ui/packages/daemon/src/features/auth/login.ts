/**
 * `auth.login` (PRT-130..PRT-132, DMN-220..DMN-222, DMN-290, DMN-940): runs a provider's pi-ai OAuth flow in the
 * daemon and stores the credential in omfp's `auth.json`. The flow reaches one window as `login_*` window requests —
 * the page to open (`login_url`), progress (`login_progress`), text to paste (`login_input`, answered with
 * `windows.answer`, retired by `login_input_closed` if the callback wins, PRT-627) — and every window sees it on
 * the `index` topic's `login`, including the provider's sign-in notice (PRT-629). A choice with a default takes it
 * without asking (DMN-1711). One login runs at a time: a new
 * `auth.login`, `auth.login_cancel`, closing the window that shows it or the daemon stopping cancel it, and the cancelled
 * call fails with `conflict`.
 */

import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { LoggedIn, LoginActivity, WindowRequest } from "@omfp/protocol";
import type { CallContext, KernelContext } from "../../kernel/context.ts";
import { RpcFailure } from "../../rpc.ts";

/** How long a login and each of its `login_input`s may take. */
const LOGIN_TIMEOUT_MS = 10 * 60_000;

/** The running login. */
interface Running {
  providerId: string;
  name: string;
  /** The window showing it. */
  connection: number;
  activity: LoginActivity;
  abort: AbortController;
  /** Rejects the `auth.login` call at once when the login is cancelled. */
  cancelled: (error: RpcFailure) => void;
}

export class Logins {
  #running: Running | undefined;

  constructor(
    private readonly k: KernelContext,
    private readonly runtime: () => Promise<ModelRuntime>,
    /** Called after a login stored a credential. */
    private readonly stored: () => void,
  ) {
    k.windows.onClosed((connection) => {
      if (this.#running?.connection === connection) this.cancel();
    });
    k.onStop(() => {
      this.cancel();
    });
  }

  /** The running login, if any. */
  get running(): Running | undefined {
    return this.#running;
  }

  /** Cancels the running login; answers its provider, `null` when none ran. */
  cancel(): string | null {
    const running = this.#running;
    if (running === undefined) return null;
    this.#end();
    running.abort.abort();
    running.cancelled(new RpcFailure("conflict", `the login to ${running.name} was cancelled`));
    return running.providerId;
  }

  async login(providerId: string, call: CallContext): Promise<LoggedIn> {
    const models = await this.runtime();
    const oauth = models.getProvider(providerId)?.auth.oauth;
    if (oauth === undefined) {
      const known = models
        .getProviders()
        .filter((provider) => provider.auth.oauth !== undefined)
        .map((provider) => provider.id);
      throw new RpcFailure("bad_request", `unknown login provider ${providerId}; known: ${known.join(", ")}`);
    }
    const connection = this.#window(call);
    this.cancel();
    const name = oauth.name;
    const cancelled = Promise.withResolvers<never>();
    const running: Running = {
      providerId,
      name,
      connection,
      activity: { providerId, name, url: null, instructions: null, progress: null },
      abort: new AbortController(),
      cancelled: cancelled.reject,
    };
    this.#running = running;
    this.k.index.push({ kind: "login_changed", login: running.activity });
    const timeout = setTimeout(() => {
      if (this.#running === running) this.cancel();
    }, LOGIN_TIMEOUT_MS);
    try {
      await Promise.race([models.login(providerId, "oauth", this.#interaction(running)), cancelled.promise]);
    } catch (error) {
      if (error instanceof RpcFailure) throw error;
      // The flow failed on its own (or was aborted because a prompt was cancelled).
      if (this.#running === running) this.#end();
      if (running.abort.signal.aborted) throw new RpcFailure("conflict", `the login to ${name} was cancelled`);
      throw new RpcFailure("omp_error", error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timeout);
    }
    if (this.#running === running) this.#end();
    this.stored();
    return { providerId, name };
  }

  /** The caller's window, else the window used last; `conflict` with none (a connection that never reported is none). */
  #window(call: CallContext): number {
    const windows = this.k.windows.connections();
    const own = windows.find((window) => window.connection === call.connection);
    if (own !== undefined) return own.connection;
    const latest = windows.reduce<(typeof windows)[number] | undefined>(
      (best, window) => (best === undefined || window.lastActiveAt > best.lastActiveAt ? window : best),
      undefined,
    );
    if (latest === undefined) throw new RpcFailure("conflict", "no window is connected to show the login");
    return latest.connection;
  }

  #interaction(running: Running): AuthInteraction {
    const { providerId, name, connection } = running;
    const show = (request: WindowRequest | undefined, activity: Partial<LoginActivity>) => {
      if (this.#running !== running) return;
      if (request !== undefined) this.k.windows.notify(connection, request);
      running.activity = { ...running.activity, ...activity };
      this.k.index.push({ kind: "login_changed", login: running.activity });
    };
    return {
      signal: running.abort.signal,
      notify: (event: AuthEvent) => {
        switch (event.type) {
          case "auth_url": {
            const instructions = event.instructions ?? null;
            show(
              { kind: "login_url", providerId, name, url: event.url, launchUrl: null, instructions },
              { url: event.url, instructions },
            );
            return;
          }
          case "device_code": {
            const instructions = `Enter the code ${event.userCode}`;
            const url = event.verificationUri;
            show({ kind: "login_url", providerId, name, url, launchUrl: null, instructions }, { url, instructions });
            return;
          }
          case "progress":
            show({ kind: "login_progress", providerId, name, message: event.message }, { progress: event.message });
            return;
          case "info":
            show(undefined, { notice: { message: event.message, links: event.links ?? [] } });
            return;
        }
      },
      prompt: async (prompt: AuthPrompt) => {
        // The flow's recommended choice (a browser sign-in over a device code) is taken without asking (DMN-1711).
        if (prompt.type === "select" && prompt.default !== undefined) return prompt.default;
        const message =
          prompt.type === "select"
            ? `${prompt.message} (${prompt.options.map((option) => `${option.id}: ${option.label}`).join(", ")})`
            : prompt.message;
        const placeholder = prompt.type === "select" ? null : (prompt.placeholder ?? null);
        const flowSignal = running.abort.signal;
        const signal = prompt.signal === undefined ? flowSignal : AbortSignal.any([flowSignal, prompt.signal]);
        const answer = await this.k.windows
          .request(
            connection,
            { kind: "login_input", providerId, name, message, placeholder },
            {
              timeoutMs: LOGIN_TIMEOUT_MS,
              signal,
              onAbort: (requestId) => this.k.windows.notify(connection, { kind: "login_input_closed", requestId }),
            },
          )
          .catch(() => {
            // Pi aborts just the manual prompt when the browser callback wins. The flow may still be saving credentials.
            prompt.signal?.throwIfAborted();
            return null;
          });
        const value = answer?.kind === "login_input" ? (answer.value ?? null) : null;
        if (value === null) {
          // No answer, `null` or a closed window cancel the login (DMN-221).
          if (this.#running === running) this.cancel();
          throw new Error("login cancelled");
        }
        return value;
      },
    };
  }

  #end(): void {
    this.#running = undefined;
    this.k.index.push({ kind: "login_changed", login: null });
  }
}
