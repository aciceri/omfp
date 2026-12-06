<!-- markdownlint-disable MD033 MD034 MD041 -->
<h1 align="right">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/wordmark-dark.svg">
    <img alt="omfp" src="docs/brand/wordmark-light.svg" height="64" align="left">
  </picture>
  <sub>A workspace your agents can reshape.</sub>
</h1>

<sub>The f stands for fabulous, right?</sub>

Ask an agent to set up a pull request review: start a second agent to check
for missing tests, collect both reviews in one place, and add a button that
sends the findings you select back to the coding agent. Then ask it to save
the workflow in the workspace so you can run it again.

omfp borrows an idea from Emacs: **change the tool from inside it, while it runs.**

https://github.com/user-attachments/assets/8fe5c860-9d36-4773-9cf7-6439df66605b

*One minute in omfp: an inbox as a deck of cards, a review room for a pull
request and a video editor, each asked for in the chat. Real views, staged
data.*

[Install](https://omfp.dev/docs/humans/install/) · [First run](https://omfp.dev/docs/humans/first-run/) · [Releases](https://github.com/aciceri/omfp/releases) · [Website](https://omfp.dev/)

## Interfaces shaped by the work

<img alt="A conversation adding an RSS feed to a blog, beside its open issues and the uncommitted diff" src="ui/packages/site/public/carousel/01-blog.webp">

*Ask, and the panel appears: the agent fixes an issue and puts the open issues
and the diff next to the conversation.*

<img alt="A browser widget showing Show HN with a summary tab the agent made" src="ui/packages/site/public/carousel/02-browser.webp">

*A browser the agent can drive: it opens Show HN and adds a five-point summary
as a tab under the page.*

<img alt="A pull request review widget with grouped diffs, beside the agent's review" src="ui/packages/site/public/carousel/03-pr-review.webp">

*The agent groups a pull request's diffs by topic and puts CI and review
threads in one tab, beside its review.*

<img alt="omfp on a phone: a conversation with a card showing a rollout's progress and a reboot button" src="docs/brand/screenshot-phone.webp" width="320">

*From your phone: the same threads, and cards with live controls.*

[See more ways a workspace can take shape →](https://omfp.dev/#showcase)

## How it works

- **A small kernel.** The local daemon stores state and supervises workers for
  threads and workspaces. Close every window and the work keeps running; pick
  it back up in the browser, on your phone or in the desktop app.
- **Pi, embedded via its SDK.** Each thread gets its own [pi](https://pi.dev)
  session in a worker. omfp doesn't launch the CLI: it can register tools and
  hooks directly in the session. A workspace can give agents its own tools
  and connect them to the same actions its interface uses.
- **A replaceable flavor.** The default flavor provides a layout, React widgets
  and keybindings. Keep or replace them. A workspace is a directory: put its
  views, widgets, tools, keys and jobs in `.omfp/init.ts` and the files it loads.
  You or your agents can change the workflow, wire a button to an action or
  schedule an agent job, without rebuilding the app.

Early and changing fast. [Architecture](https://omfp.dev/docs/humans/architecture/) ·
[Remote access](https://omfp.dev/docs/humans/security/) · [All docs](https://omfp.dev/docs/)

---

<sub>This README is for humans. The slop lives in
[the docs](https://omfp.dev/docs/); anything else, ask your agent how omfp
works.\*</sub>

<sub>\* OK, this one is AI-generated too, but at least I read it.</sub>
