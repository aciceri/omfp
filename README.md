<!-- markdownlint-disable MD033 MD034 MD041 -->
<h1 align="right">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/wordmark-dark.svg">
    <img alt="omfp" src="docs/brand/wordmark-light.svg" height="64" align="left">
  </picture>
  <sub>A workspace your agents can reshape.</sub>
</h1>

<sub>The f stands for fabulous, right?</sub>

omfp is a local workspace with the [Pi coding agent](https://pi.dev) built in.
Start a conversation on your laptop and
[keep talking on your phone](ui/packages/site/docs/src/content/docs/humans/concepts/continuing-a-chat.md).
Switch agents or send a draft to another computer when you want a second opinion.
The default view starts with a chat and an empty side panel that you or an agent can fill.

For a pull request review, ask an agent to bring the diff and checks into one
panel and have a second agent look for missing tests. Add a button that sends
only the findings you select back to the coding agent. To use it on the next
PR, ask the agent to save the panel and its actions as files in the workspace,
loaded from `.omfp/init.ts`.

omfp borrows an idea from Emacs: **change the tool from inside it, while it runs.**

[Install](https://omfp.dev/docs/humans/install/) · [First run](https://omfp.dev/docs/humans/first-run/) · [Releases](https://github.com/aciceri/omfp/releases) · [Website](https://omfp.dev/)

## Demo

https://github.com/user-attachments/assets/8fe5c860-9d36-4773-9cf7-6439df66605b

*One minute in omfp: an inbox as a deck of cards, a review room for a pull
request and a video editor, each asked for in the chat.*

## Example workspaces

These views run in omfp with staged data. They're examples of what you can
build, not workflows that ship with the app.

<img alt="A pull request review widget with grouped diffs, beside the agent's review" src="ui/packages/site/public/carousel/03-pr-review.webp">

*The agent groups a pull request's diffs by topic and puts CI and review
threads in one tab, beside its review.*

<img alt="omfp on a phone: a conversation with a card showing a rollout's progress and a reboot button" src="docs/brand/screenshot-phone.webp" width="320">

*On a phone: ask for rollout progress and get a card with controls in the chat.*

[More screenshots](https://omfp.dev/#showcase)

## How it works

- **Kernel.** Close every window and the work keeps running. The local daemon's
  kernel stores state and supervises workers for threads and workspaces. To
  connect from another device, set up [private access](https://omfp.dev/docs/humans/security/).
- **Agents.** Pi runs in a worker through its SDK. You can also use
  [Codex, Claude Code or Antigravity](ui/packages/site/docs/src/content/docs/humans/concepts/harnesses.md)
  with its own session, account and tools. The local omfp bridge lets Codex and
  Claude Code change a workspace while they work. Antigravity uses the installed
  `agy acp` and its own tools on one machine.
- **Swarms.** Give a coordinator a goal. Let the daemon place new tasks on
  [selected accounts and machines](ui/packages/site/docs/src/content/docs/humans/concepts/swarms.md)
  and return results to the original conversation. Optionally require review
  and a passing test on the combined change before a conditional Git push.
- **Flavor.** The default flavor gives you a layout, React widgets and
  keybindings. Keep them, change them one at a time, or replace the flavor.
  Your workspace can define its own views, tools and scheduled jobs without
  modifying or rebuilding omfp.

Early and changing fast. [Architecture](https://omfp.dev/docs/humans/architecture/) ·
[Remote access](https://omfp.dev/docs/humans/security/) · [All docs](https://omfp.dev/docs/)

---

<sub>This README is for humans. The slop lives in
[the docs](https://omfp.dev/docs/); anything else, ask your agent how omfp
works.\*</sub>

<sub>\* OK, this one is AI-generated too, but at least I read it.</sub>

*AI-assisted harness updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
