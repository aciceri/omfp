---
title: Adding a harness
description: Connect a coding agent, preserve its sessions and test it without a model account.
sidebar:
  order: 9
---

Imagine a coding agent that can run a turn and resume it tomorrow, but has no command to
compact its history. A user should be able to start that agent, close every window, reopen its
conversation and continue. The compact button should disappear for that thread. An older client
that sends the command anyway should get an explanation and leave the session untouched.

If you already use Pi, Codex, Claude Code or Antigravity, [configure a profile](../harnesses/).
Adding a new kind of harness is a source change. Paths below start at `ui/packages`.

## Decide who owns the conversation

| Owner | Responsibility |
| --- | --- |
| The harness | Runs turns, operates native tools and saves the vendor session under its own account. |
| The adapter | Recognizes acceptance and completion, translates activity, checks any required login and resumes the exact session. |
| The daemon | Owns the omfp thread ID, workspace, worker lifetime, subscriptions and calls available to the worker. |
| The swarm | Places new work, records attempts, delivers results to parents and authorizes integration. A follow-up keeps its original thread. |
| The window | Shows the account, location, controls and observed result. Closing it leaves the run in the daemon. |

A protocol such as ACP describes how to exchange messages. The adapter still has to check what the
agent supports. If it can start a session but cannot resume one, fail an attempted resume. Substituting
a fresh conversation would lose context. A user can choose a fresh thread through a handoff.

For an example, read `native/antigravity.ts` alongside `native/acp-permission.ts`. ACP 1 names
the session on a permission request. It gives omfp no reliable ID for the turn. A new process
for each prompt keeps older requests out of later turns. The adapter negotiates resume support
before accepting work. The native session lives across those processes. The connection ends with
the prompt, so the adapter offers no mid-turn steering or detached work.

## Connect a native session

1. **Declare the installation.** Add a kind to `protocol/src/harness.ts`. Fill in
   `daemon/src/native/installations.ts` and the display name in `app/src/strings/shell.ts`.
   Give the CLI its own store, environment selection and account checks. Decide which tool
   results can be shown live and what evidence proves the agent can see omfp tools. Keep SDK
   imports inside the worker. If the new launcher needs different fields, extend the parser in
   `native/profiles.ts` and include every choice that could change the session in the saved revision.
2. **Implement one session.** Under `daemon/src/native/`, implement the `Session` contract in
   `conversation.ts`, return the vendor ID and provide a way to close the session. Register the
   opener in `daemon/src/hosts/native.ts`. Use the vendor's start and resume operations. Parse its
   responses and associate each event with the active request. Pass the session itself to
   `NativeConversation`. Copying a class instance with object spread drops prototype methods
   such as `steer` and `answer`. The worker records each turn around the call to the original session.
3. **Prove when a turn starts and ends.** Call `turn.accept()` when the harness has accepted
   the input. Emit activity through `turn.emit`. Resolve the turn only on terminal evidence.
   A successful tool call alone cannot complete a swarm job. If a reply is lost after sending,
   report an uncertain result. Returning without calling `turn.accept()` also leaves an uncertain
   result. The next worker checks the receipt in `native/journal.ts` before it can send another
   prompt. It can still show the last saved history.
4. **Declare optional operations.** Set the adapter's initial capabilities in `native/launch.ts`.
   Use the request definitions in `agent/operations.ts` to install handlers on the worker port.
   At startup `readyWithOperations` reports the handlers actually installed. The list can narrow
   the initial set. Reloading a thread checks the new worker's list again. A new compaction button
   can ask `useSupports("thread.compact", threadId)`. Dispatch independently checks availability.

The kernel connects a thread to an adapter in `daemon/src/adapters.ts`. If an agent needs a
different kind of worker, implement `Harness` in `daemon/src/agent/harness.ts` and select it there.
The adapter supplies the entry point, initial capabilities, history reader and fresh launch data.
An existing thread must keep its stored owner and account. A missing adapter leaves a visible
error. It must never silently open the conversation in Pi.

## Keep the contract small

Every worker implements three requests in `daemon/src/agent/conversation.ts`.

| Request | What to verify |
| --- | --- |
| `say` | A refused message leaves no user message behind. An accepted turn settles once. `alone` requires an idle agent. `soon` takes priority over `after`. `into-turn` can only reach a live turn. |
| `stop` | Wait for cancellation. Return the waiting drafts with their attachments in order. A lost cancellation reply leaves the outcome uncertain. |
| `answer` | Match the current interaction and the expected kind of answer. Reject a stale or ambiguous reply. |

The two sides use `serve` and `asking` from `daemon/src/capability.ts` with the same declaration.
Use a decoder for each direction. For a method your harness lacks, omit its optional handler.
New windows negotiate `agentVersion: 1` and receive `unsupported`. Older windows receive
`omp_error`. An explicit empty list means no optional controls.

For plugin authors, `ctx.threads.follow(threadId, listener, { version: 2 })` delivers activity as
`{ kind: "agent", event }`. The older two-argument form keeps the historical `"pi"` label, even
for a native thread. Use the thread summary to identify the actual harness.

## Give the agent only the intended calls

Begin with pure mode. A native session can work with its own tools without an omfp bridge. To
let the agent reshape the workspace, opt into `tools: "omfp"`. The bridge exposes a catalog,
a call and an evaluation tool. Check the activation and the live task grant again just before
the operation. A tool discovered before a plugin reload may have the same name and different code.

Codex and Claude Code report their connected tools. Check that inventory as well as the
private helper's discovery request. [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup)
accepts MCP servers on both creation and resume. Antigravity does not return a tool inventory
in the session response. Give each pipe its own helper and require a fresh `tools/list` there.
Verify that an agent can use the tools in a real follow-up, even if discovery succeeds.

Full YOLO is an explicit choice for the run. Verify the harness can use it without waiting for a
window. Respect a denial. Hand a question back as a blocker if it genuinely needs a human.
The host's OS account determines what an unrestricted command can do. For a hard boundary,
isolate the process and its files outside omfp.

## Test the failure paths

Use a disposable data directory and scripted responses. From `ui/` inside the dev shell, start with
`bun test packages/daemon/test/agent/`. The installed CLI checks are optional. The ordinary suite
uses local fixtures.

To include the installed agents, set `OMFP_TEST_CODEX` and `OMFP_TEST_CLAUDE` to the absolute paths
of the two executables. Set `OMFP_TEST_CLAUDE_SDK` to the SDK's JavaScript entry file. To test two
releases at once, point `OMFP_TEST_CLAUDE_HOME_SDK` at a second installation. Only the Home profile
uses that override. Both use the same executable in this test. From `ui/`, run

```console
bun test --timeout 120000 packages/daemon/test/agent/installed-*.test.ts packages/daemon/test/kernel/installed.test.ts
```

These tests use temporary homes and scripted HTTP responses on loopback. Both installations must
refuse a required sign-in they cannot confirm. With sign-in checks off for the local fixture, each
must resume a conversation, call a workspace tool, stop an active request, return a waiting draft
and continue the conversation without sending that draft.

A separate test asks Claude to edit a disposable file with its own tools. In supervised mode the
file must stay untouched until approval. Refusing the question leaves it absent. Full YOLO allows
the edit without a window. An explicit Claude deny rule still prevents the edit in Full YOLO.

A five-thread run uses one slot with Pi disabled. Codex installs a tool. Both agents call it, and
the test checks which thread received each result. Another exercise runs Claude with two homes and
two local endpoints. It makes each account busy in turn, checks where a new task starts and verifies
that a pinned task waits. These tests leave successful subscription login, provider availability and
model quality untested.

| Tests under `daemon/test/` | Evidence to add |
| --- | --- |
| `agent/conversation.test.ts`, `agent/offer.test.ts` | Refusal, stop, queue order and the controls on each new worker. Add a new controller to the common cases if it owns its own queues. |
| `kernel/harnesses.test.ts`, `kernel/independent.test.ts` | No Pi packages, a real restart, the original session ID, a changed account and a missing capability. |
| `agent/journal.test.ts` | The worker can steer and answer through a class instance. A missing acceptance or lost result blocks replay across restart. |
| `agent/approval-lifetime.test.ts`, `approvals/lifetime.test.ts` | An old permission cannot survive a changed account, task or workspace. |
| `kernel/swarms.test.ts`, `kernel/pool.test.ts` | One slot, two machines, closed windows, a disconnected stop, reviewed repairs and one confirmed Git update. |

Run `just check` and `just test-ts test-contract` before submitting. Include the harness and SDK
versions you actually exercised. Separate scripted model behavior from evidence about live service
accounts.

For Antigravity, run `OMFP_TEST_AGY=/absolute/path/to/agy bun test packages/daemon/test/agent/antigravity.test.ts`
from `ui/`. On macOS, agy 1.6.3 negotiated ACP 1 and refused session creation in an empty home.
This test sends no model prompt. A scripted stdio peer covers text, images, approvals, cancellation,
loss and resume through the daemon. A successful signed-in Google turn remains unverified.

## Tested installations

These combinations passed the installed-agent checks above with Bun 1.4.5 and local model responses.

| Machine | Codex app-server | Claude Code | Claude Agent SDK |
| --- | --- | --- | --- |
| macOS, arm64 | 0.180.0 | 2.1.357 | 0.3.326 and 0.3.358 |
| Linux, x86-64 | 0.149.0 | 2.1.238 | 0.3.358 |

Version affects the request format. In the 0.180 protocol, omfp can ask for a resume without
turns and filter the server list by name. With 0.149 it uses the original thread ID and a full
server list. A separate ready event must name that thread, and the initialized server and
its three tools must match. An explicit disabled status always wins. The tests reject a list
with another page outstanding and a withdrawal during the sign-in check.

*AI-assisted guide by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
