---
title: First run
description: Logging in to a model provider, the first workspace and thread, and what yolo mode means.
sidebar:
  order: 3
---

Choose how to run your first thread. Pi comes with omfp. If you already use Codex, Claude Code or Antigravity,
[configure that account](../concepts/harnesses/) and choose it in a new draft. You can skip the Pi
login. Each native profile uses its own CLI home.

## Logging in

For Pi, choose **Log in to a Pi provider** or configure a compatible endpoint. Pi threads on this
daemon share logins in `<data>/pi-agent/auth.json`. Standalone Pi uses its own `~/.pi/agent`.

- `:login` opens the provider picker (`:login anthropic` skips it); finish in the browser, or paste the code the
  provider's page shows. `:logout <provider>` removes omfp's stored credentials of that provider.
- Providers without a browser login ask for an API key instead: `:login google` takes a Gemini API key from
  [Google AI Studio](https://aistudio.google.com/apikey). The provider bills its use, apart from any plan you have.
- An API key in the daemon's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, …) works too.

New Pi threads use the default model saved in `<data>/pi-agent/settings.json` (`defaultProvider` and `defaultModel`),
else one of the providers you logged in to. `--model <provider/id>` on the daemon overrides both; the model button in the
message box switches a thread's model. Whether your provider's terms allow this use of a plan is between you and your provider.

## Local and compatible models

In the user's `init.ts` (`~/.config/omfp/init.ts` by default), add a provider to your existing plugin function:

```ts
ctx.models.defineProvider("local-example", {
  baseUrl: "http://127.0.0.1:8080/v1",
  models: [{ id: "example-model", contextWindow: 32768, maxTokens: 4096 }],
});
```

This works with endpoints that speak OpenAI Chat Completions. Use the server's exact model ID and its token limits.
Declarations are for text models; the defaults are a 32,768-token context and 4,096 output tokens. For an
authenticated endpoint, set `apiKeyEnv: "LOCAL_MODEL_API_KEY"` and give that variable to the daemon process. Omit
it only for servers that do not require authentication. Do not put keys in the init file.

For a model that thinks, set `reasoning: true` in its entry of `models` so the thread's thinking selector offers levels and omfp sends the
chosen one. `thinkingLevelMap` chooses the levels offered (`null` hides a level; `xhigh` and `max` are offered
only when mapped; at least one must remain) and the value sent for each. `compat.thinkingFormat` says how the level
is sent: `"openai"` sends the mapped value as `reasoning_effort`; `openrouter`, `deepseek`, `together`, `zai`,
`qwen`, `qwen-chat-template` and `string-thinking` use their own fields, and some of them send only whether thinking
is on (`qwen-chat-template` sets `chat_template_kwargs.enable_thinking`). `compat.supportsReasoningEffort` says
whether the server takes `reasoning_effort`. The same provider with a second model that thinks:

```ts
ctx.models.defineProvider("local-example", {
  baseUrl: "http://127.0.0.1:8080/v1",
  models: [
    { id: "example-model", contextWindow: 32768, maxTokens: 4096 },
    {
      id: "example-thinker",
      reasoning: true,
      compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: "medium", high: "high" },
      samplingParams: { temperature: 0.6 },
      samplingParamsByThinkingLevel: { off: { temperature: 0.7 } },
    },
  ],
});
```

Map `off` to the server's value for no thinking (here `none`): without one, many local servers think at their
template's default even when the thread's thinking is off. `samplingParams` are fields added to every request, and
`samplingParamsByThinkingLevel` overrides them per thinking level; they cannot set the fields omfp sends itself
(`model`, `messages`, `stream`, `store`, `tools`, the token limit, …). They replace whole top-level fields: a
`chat_template_kwargs` in `samplingParams` replaces the one `qwen-chat-template` sends, `enable_thinking` with it,
so the server no longer hears the thread's thinking level. The fields mean what they mean in Pi's `models.json`.

Restart the daemon after changing model declarations (running workers keep their catalog), then choose
`local-example/example-model` (or `local-example/example-thinker`) in the picker. Scripts can pass the same string as `threads.create { model }`.
Listing a model does not check endpoint reachability. If an existing thread cannot restore a saved model declared
in the user init, it refuses prompts instead of using the daemon's default. Restore the provider and restart the
daemon, or explicitly select another model in that thread.

Workspace init files may select models, not register providers; omfp does not read Pi's `models.json`. Built-in
provider IDs cannot be replaced. HTTP is allowed only on loopback **of the daemon**. The endpoint receives
conversation context and tool results, so use one you trust. Keep unauthenticated listeners and tunnel forwards on
loopback, and authenticate if other local processes are not trusted.

## A workspace and a thread

Every visible directory in the workspaces root (`~/.omfp`) is a [workspace](../concepts/workspaces-and-threads/),
plus each `--workspace <dir>` the daemon gets; `Space w` makes a new one from the window. Pick one in the left column
and type in the chat: that starts a thread, whose agent works in the workspace's directory.

## Yolo by default

A new Pi thread's agent runs commands and edits files without asking, with your user's
permissions, and nothing sandboxes it. That is what lets agents work in parallel and reshape the workspace while you
are away, and also why omfp can be unsafe if you don't know what you are doing. Run it on machines, accounts and
repositories you are willing to hand to an agent. A stricter [approval mode](../concepts/approvals/) can make the
agent ask before certain calls, but it does not sandbox those calls.

A native thread follows its chosen profile. For a [swarm](../concepts/swarms/), choose access and
eligible accounts at launch. A Pi default cannot grant a swarm permission to use another account.

## Pick up on your phone

Open omfp at a [private address](../security/#reaching-omfp-from-a-phone-or-another-computer)
both devices can reach. Choose **⋯ → Copy chat link** and open that link on the phone.
[Continue a chat](../concepts/continuing-a-chat/) explains how to change agents or switch laptops.

## Help from inside

The window's `:` line runs commands (`:help`, `:theme`, `:reload-init`, …) and `Space` starts the leader keys (`Space h h`
opens the help). Pi agents can read the [reference](../../agents/) at `omfp://docs`. Ask one how
something works or to build the view you want.

*AI-assisted harness updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
