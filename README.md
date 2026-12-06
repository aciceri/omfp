<!-- markdownlint-disable MD033 MD034 MD041 -->
<h1 align="right">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/wordmark-dark.svg">
    <img alt="omfp" src="docs/brand/wordmark-light.svg" height="64" align="left">
  </picture>
  <sub>A workspace your agents can reshape.</sub>
</h1>

<sub>The f stands for fabulous, right?</sub>

Different work needs different interfaces, not always the same chat. In omfp,
your agents can work in parallel and build the panels and controls they need
as they go. Use the same workspace in your browser, on your phone or in the
desktop app.

omfp embeds [pi](https://pi.dev) through its SDK. The local daemon hosts a pi
session in a worker for each thread, without launching the pi CLI. omfp adds
its own tools to those sessions, so agents can open panels, show interactive
cards and work with the same workspace you see.

https://github.com/user-attachments/assets/8fe5c860-9d36-4773-9cf7-6439df66605b

*One minute in omfp: an inbox as a deck of cards, a review room for a pull
request and a video editor, each asked for in the chat. Real views, staged
data.*

- **Agents reshape the UI live.** Everything around the chat is made of React
  widgets. Ask for a test dashboard or a deploy button and it shows up live;
  the built-ins work the same way, so agents can change those too.
- **Run agents in parallel.** Every conversation (a thread) is a separate pi
  session and keeps working when you close the window. Pick it up from your
  laptop or your phone.
- **Agents on a schedule.** Workspaces declare jobs: shell commands or agent
  prompts run by hand, on a cron schedule or as services, like a nightly
  cleanup or a morning digest.
- **Workspaces are directories.** Keep repositories, skills and
  omfp's views, widgets, jobs and keys (declared in `.omfp/init.ts`) together.
  Threads share the directory; its contents remain ordinary files.
- **One daemon, many windows.** A local headless daemon keeps the work running.
  Connect from a browser, phone or desktop app, and open as many windows as the
  workflow needs. The daemon is not meant to face the internet: reach it
  through a VPN, an SSH tunnel or an authenticating proxy
  ([remote access](https://omfp.dev/docs/humans/security/)).
- **Bring your subscription.** Works with your ChatGPT or Claude plan, or any
  API key pi supports.
- **Small core, explicit primitives.** omfp defines threads and how widgets
  plug into a workspace. What those primitives become is up to you and your
  agents.
- **Emacs philosophy at heart.** Change the tool from inside it, while it runs.
  No rebuilds.

Early and changing fast.

## Interfaces shaped by the work

Agents build and reshape these views live. They are examples, not prescribed
workflows: real omfp views from my own workspaces, where I asked an agent to
replace the private content (names, chats, repositories, conversations) with
invented data.

<img alt="A conversation adding an RSS feed to a blog, beside its open issues and the uncommitted diff" src="ui/packages/site/public/carousel/01-blog.webp">

*Ask, and the panel appears: the agent fixes an issue and puts the open issues
and the diff next to the conversation.*

<img alt="A browser widget showing Show HN with a summary tab the agent made" src="ui/packages/site/public/carousel/02-browser.webp">

*A browser the agent can drive: it opens Show HN and adds a five-point summary
as a tab under the page.*

<img alt="A pull request review widget with grouped diffs, beside the agent's review" src="ui/packages/site/public/carousel/03-pr-review.webp">

*Review a pull request: the diff grouped by topic, CI and threads in one tab,
the agent's remarks beside it.*

<img alt="omfp on a phone: a conversation with a card showing a rollout's progress and a reboot button" src="docs/brand/screenshot-phone.webp" width="320">

*From your phone: the same threads, and cards with live controls.*

[See more ways a workspace can take shape →](https://omfp.dev/#showcase)

**Docs:** [omfp.dev/docs](https://omfp.dev/docs/): install, first run, how it works.

---

<sub>This README is for humans. The slop lives in
[the docs](https://omfp.dev/docs/); anything else, ask your agent how omfp
works.\*</sub>

<sub>\* OK, this one is AI-generated too, but at least I read it.</sub>
