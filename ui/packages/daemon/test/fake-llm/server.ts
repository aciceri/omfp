/**
 * Scripted OpenAI-compatible server for deterministic pi runs over HTTP (docs/specs-next/06-testing.md, "Fake LLM";
 * TST-020): a test registers it on pi's `ModelRuntime` as an `openai-completions` provider, so the session talks to it
 * through pi's real provider code. Each chat request consumes the next `Step` of the `Script`; a request the script
 * does not expect is answered with HTTP 500 and recorded in `failures()`, so the test can fail with the offending
 * request in hand. A gated step holds its reply until the test releases it, which keeps the agent busy
 * deterministically. Listens on 127.0.0.1, port 0.
 */

/** A function call the assistant makes. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

/** What the assistant answers: optional text, then optional tool calls. */
export interface Reply {
  text?: string;
  toolCalls?: ToolCall[];
}

/** Condition a request must meet for its step to answer. */
export interface Matcher {
  /** The text of the last `user` message contains this substring. */
  lastUserContains: string;
}

/** One expected request and the reply to it. */
export interface Step {
  /** Replies only if the request satisfies it; otherwise the request fails the run. */
  when?: Matcher;
  reply: Reply;
  /** Holds the reply until `releaseGate` for this step. */
  gated?: boolean;
  /**
   * May answer a matching request that arrives while other steps are still ahead of it (agents running side by
   * side). Needs `when`.
   */
  anyOrder?: boolean;
}

/** An ordered list of replies the fake model gives, one per chat request. */
export interface Script {
  model: string;
  steps: Step[];
}

/** Characters per streamed text delta. Small, so even short replies arrive in several chunks. */
const TEXT_CHUNK_CHARS = 4;
/** Characters per streamed tool-call argument fragment. */
const ARGUMENT_CHUNK_CHARS = 8;

type Json = Record<string, unknown>;

/** What the server keeps of `Promise.withResolvers()` (the ES2023 lib in use has no name for its result). */
interface Resolvers<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

interface Gate {
  arrived: Resolvers<void>;
  released: Resolvers<Reply | undefined>;
}

/** A running fake LLM bound to `127.0.0.1` on a free port; `stop()` (or `await using`) shuts it down. */
export class FakeLlm {
  readonly model: string;
  readonly #server: Bun.Server<undefined>;
  /** The steps not answered yet, with their position in the script. */
  readonly #steps: [number, Step][];
  readonly #requests: Json[] = [];
  readonly #failures: string[] = [];
  /** One entry per step, defined for gated steps. */
  readonly #gates: (Gate | undefined)[];

  private constructor(script: Script) {
    this.model = script.model;
    this.#steps = script.steps.map((step, index) => [index, step]);
    this.#gates = script.steps.map((step) =>
      step.gated ? { arrived: Promise.withResolvers(), released: Promise.withResolvers() } : undefined,
    );
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // A gated step may hold a request for as long as the test needs.
      idleTimeout: 0,
      routes: {
        "/v1/models": () =>
          Response.json({
            object: "list",
            data: [{ id: this.model, object: "model", created: 0, owned_by: "fake-llm" }],
          }),
        "/v1/chat/completions": { POST: (request) => this.#chat(request) },
        "/__requests": () => Response.json(this.#requests),
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
  }

  /** Binds a free loopback port and serves `script`. */
  static start(script: Script): FakeLlm {
    return new FakeLlm(script);
  }

  /** OpenAI-style base URL, including `/v1`. */
  get baseUrl(): string {
    return `http://127.0.0.1:${this.#server.port}/v1`;
  }

  /** Bodies of every chat request received, in order. */
  requests(): Json[] {
    return [...this.#requests];
  }

  /** One message per request the script did not expect. */
  failures(): string[] {
    return [...this.#failures];
  }

  /** `true` when every step was consumed and no unexpected request arrived. */
  isExhaustedCleanly(): boolean {
    return this.#steps.length === 0 && this.#failures.length === 0;
  }

  /** Resolves once the request for gated step `step` (0-based) has arrived and is being held. */
  waitForGate(step: number): Promise<void> {
    return this.#gate(step).arrived.promise;
  }

  /**
   * Lets gated step `step` (0-based) send its reply, or `reply` instead of the script's: for an answer that depends on
   * what the test learns while the step is held (an id the daemon made).
   */
  releaseGate(step: number, reply?: Reply): void {
    this.#gate(step).released.resolve(reply);
  }

  /** Releases every held step and closes the server and its connections. */
  async stop(): Promise<void> {
    for (const gate of this.#gates) gate?.released.resolve(undefined);
    await this.#server.stop(true);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }

  #gate(step: number): Gate {
    const gate = this.#gates[step];
    if (gate === undefined) throw new Error(`step ${step} is not gated`);
    return gate;
  }

  async #chat(http: Request): Promise<Response> {
    const request = (await http.json()) as Json;
    this.#requests.push(request);
    const popped = this.#pop(request);
    if (typeof popped === "string") {
      this.#failures.push(popped);
      return Response.json({ error: { message: popped } }, { status: 500 });
    }
    const [index, step] = popped;
    let reply = step.reply;
    const gate = this.#gates[index];
    if (gate !== undefined) {
      gate.arrived.resolve();
      reply = (await gate.released.promise) ?? reply;
    }
    const id = `chatcmpl-fake-${index + 1}`;
    if (request.stream === true) {
      return new Response(sseBody(streamChunks(id, this.model, request, reply)), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    return Response.json(completion(id, this.model, request, reply));
  }

  /** The step answering `request`, or why none does. */
  #pop(request: Json): [number, Step] | string {
    const front = this.#steps[0];
    if (front === undefined) return `unexpected request: script exhausted; request: ${JSON.stringify(request)}`;
    const matches = (step: Step) =>
      step.when === undefined || (lastUserText(request)?.includes(step.when.lastUserContains) ?? false);
    const position = matches(front[1])
      ? 0
      : this.#steps.findIndex(([, step]) => step.anyOrder === true && step.when !== undefined && matches(step));
    if (position === -1) {
      return (
        `request did not match ${JSON.stringify(front[1].when)}; last user message: ` +
        `${JSON.stringify(lastUserText(request))}; request: ${JSON.stringify(request)}`
      );
    }
    const [popped] = this.#steps.splice(position, 1);
    if (popped === undefined) throw new Error("the position exists");
    return popped;
  }
}

/** Text of the last `user` message, whether `content` is a string or a list of parts. */
export function lastUserText(request: Json): string | undefined {
  const messages = Array.isArray(request.messages) ? (request.messages as Json[]) : [];
  const message = messages.findLast((message) => message.role === "user");
  if (message === undefined) return undefined;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return (content as Json[]).map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

/** Splits `text` into pieces of at most `size` characters, never inside a character. */
export function splitChars(text: string, size: number): string[] {
  const chars = Array.from(text);
  const pieces: string[] = [];
  for (let start = 0; start < chars.length; start += size) pieces.push(chars.slice(start, start + size).join(""));
  return pieces;
}

/** Rough token count used for `usage`; pi only needs plausible numbers. */
function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

function finishReason(reply: Reply): string {
  return (reply.toolCalls?.length ?? 0) === 0 ? "stop" : "tool_calls";
}

function chunk(id: string, model: string, delta: Json, finish: string | null): Json {
  return {
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function usage(request: Json, reply: Reply): Json {
  const prompt = approxTokens(JSON.stringify(request));
  const completion =
    approxTokens(reply.text ?? "") +
    (reply.toolCalls ?? []).reduce((sum, call) => sum + approxTokens(JSON.stringify(call.arguments)), 0);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/** The streamed chunks for `reply`: role, text deltas, tool-call fragments, finish reason, usage. */
export function streamChunks(id: string, model: string, request: Json, reply: Reply): Json[] {
  const chunks = [chunk(id, model, { role: "assistant", content: "" }, null)];
  for (const piece of splitChars(reply.text ?? "", TEXT_CHUNK_CHARS)) {
    chunks.push(chunk(id, model, { content: piece }, null));
  }
  for (const [index, call] of (reply.toolCalls ?? []).entries()) {
    const opening = { index, id: call.id, type: "function", function: { name: call.name, arguments: "" } };
    chunks.push(chunk(id, model, { tool_calls: [opening] }, null));
    for (const fragment of splitChars(JSON.stringify(call.arguments), ARGUMENT_CHUNK_CHARS)) {
      chunks.push(chunk(id, model, { tool_calls: [{ index, function: { arguments: fragment } }] }, null));
    }
  }
  chunks.push(chunk(id, model, {}, finishReason(reply)));
  chunks.push({
    id,
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [],
    usage: usage(request, reply),
  });
  return chunks;
}

/** Server-sent events body: one `data:` event per chunk, then `data: [DONE]`. */
export function sseBody(chunks: Json[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

/** Non-streaming answer: the whole reply as one `chat.completion`. */
export function completion(id: string, model: string, request: Json, reply: Reply): Json {
  const message: Json = { role: "assistant", content: reply.text ?? null };
  const calls = reply.toolCalls ?? [];
  if (calls.length > 0) {
    message.tool_calls = calls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }));
  }
  return {
    id,
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason(reply) }],
    usage: usage(request, reply),
  };
}
