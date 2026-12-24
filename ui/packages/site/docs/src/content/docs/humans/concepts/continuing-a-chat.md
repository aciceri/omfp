---
title: Continue a chat on your phone
description: Reopen the same session, switch coding agents or send an edited part of a conversation to your other laptop.
sidebar:
  order: 7
---

Claude is working on your laptop. You have your phone with you. Where should the next reply go?

| What you want | What to do | What stays with you |
| --- | --- | --- |
| Keep talking to Claude on Work | Open the same chat link on your phone. | The original session, sign-in, running turn and project. |
| Ask Codex to pick up on Work | In **Continue this chat**, select a local account. | The text you review and the same project files. Codex starts a new session. |
| Continue on Home | In **Continue this chat**, select **Home · atlas** and send a draft. | The text you review. You choose the account on Home and use Home's copy of the project. |

## Keep the same session

Open Work's omfp in a browser using a [private address](../../security/#reaching-omfp-from-a-phone-or-another-computer)
your phone can reach. In the chat header, open **⋯** and choose **Copy chat link**. Open the link
on your phone and sign in to that daemon if asked. You can also open omfp on your phone and pick
the chat in **Threads**. The browser can install the web app on your home screen.

Before you send a follow-up to Claude, Codex or Antigravity, check the line above the
message box. It shows the saved profile, harness, account, machine and access. Open **⋯**
for the tool scope and login policy. The label alone cannot verify who is signed in.

The link contains the server address and thread ID. It omits the login token, page settings and
conversation. Treat it as private. A link starting with `http://127.0.0.1:7420` points at the device
that opens it. On a phone that means the phone itself.

Keep Work awake and its daemon running. Closing the laptop's browser window is fine. If you lose
the connection, wait for the chat to reconnect and check the last reply before resending anything.
A free slot on Home never takes over a reply to this chat.

## Switch agents here

1. Tap the branching arrow in the chat header to open **Continue this chat**.
2. Pick a [harness and account](../harnesses/). Check the machine, sign-in label and access.
   **Full YOLO** can run commands as that machine's OS user without asking.
3. Write what the next agent should do. For a starting point, tap **Last reply**, **Last exchange**
   or **Recent chat** while the box is empty. Edit the result. For example, add “The fix is on branch fix/login.
   Please check the offline case before committing.”
4. Tap **Start thread**. Either agent can change the same files. Let one finish writing before the
   other edits them. Reopen **Continue this chat** to go between the two active threads.

The shortcuts take text from user messages and finished assistant replies. They skip images, tool
results, private reasoning and interrupted replies. Recent chat takes up to 20 messages, newest
first in the selection and then shown in reading order. The shortcuts fit the selection into 60,000
UTF-16 units. The final draft can contain up to 65,536 units. Some characters, including most emoji,
use two. Read the text before sending. A reply can quote sensitive data even when the original tool
output stays behind.

## Continue on another machine

[Pair the projects](#pair-the-projects) once. Each machine needs its own checkout. If the next agent
needs a local edit, share it separately through your usual Git workflow and check the branch on Home.
The messages alone cannot tell omfp whether the two copies match.

1. On Work, open **Continue this chat**. Pick **Home · atlas**. Check the address and the text.
2. Tap **Send draft**. Home stores the text for review. Delivery starts no agent and consumes no
   model turn. Work keeps its own session. The machines exchange the edited text, a random reference
   and the machine and project labels. Login details, vendor session IDs, files and diffs stay local.
3. Tap **Open Home · atlas ↗**. Sign in to Home's omfp. If you closed the link, open **Threads** on
   Home and choose **Handoff inbox**. It lists drafts waiting on that machine.
4. Check the project and source. Edit the text again if needed. Choose an account on Home and tap
   **Start thread**, or discard the draft. Home uses its own [local profile](../harnesses/).
5. To return to the original, open **Continue this chat** on Home and tap **Return to Work · atlas ↗**.
   A return link simply opens the other chat. Each agent still has its own history.

## Take an answer back to the original chat

Say Codex on Home found a problem and you want Claude on Work to fix it.

1. In Codex's chat, tap **Continue this chat → Last reply**. Check the text. Choose **Work · atlas**,
   tap **Send draft**, then open Work. You can also find the draft in Work's inbox.
2. On Work, tap **Use existing chat**. Select the original Claude conversation. Check the title,
   account and access before tapping **Copy into chat**.
3. You should now see the original conversation with the reply waiting in its message box. Review
   it, add instructions and tap **Send** when ready. Claude keeps its own session.

If both chats are on the same laptop, tap **Use existing chat** in the first dialog and skip the
transfer. Copying never sends a message or replaces an existing draft, even one containing only an
attachment. A heading keeps a leading command in the quoted text. The copy belongs to that window.
After a machine transfer the received draft stays in the inbox until discarded or expired.

### If the connection drops

After **Send draft**, look in Home's inbox. Retrying the same unchanged draft in the same dialog
uses the same reference. After **Start thread**, reopen the link or check **Threads** for an existing
conversation before trying again. A lost reply can mean that the first turn already ran.

A pending draft expires 24 hours after delivery. Closing a review leaves the received
text in the inbox. Edits made while reviewing stay in the window until you start a thread or copy them into a chat.
Each pairing can hold eight pending drafts and each daemon can hold 64 in total. Each machine keeps
the latest 256 records of past transfers and shows up to 32 shortcuts per chat. Accepting a draft,
dismissing it or confirming delivery makes that record recent, even if the draft arrived hours ago.
If a failed start puts the draft back in your inbox, its original expiry still applies. Older links
can stop working. You can still open the conversation from **Threads**.

## Pair the projects

Open the workspace on both machines. Set up [private access](../../security/#reaching-omfp-from-a-phone-or-another-computer)
so both laptops and your phone can reach both addresses. Each browser needs its own access to the
daemon it opens. Allow the exact browser origin with `--allowed-origin` on each daemon.

Use HTTPS origins with no path or trailing slash. For local tests, numeric loopback HTTP origins
also work. A reverse proxy must pass the direct daemon request to `POST /api/handoff/v1` without
redirects, preserving the bearer authorization, JSON type, body and content length. The request
has no browser origin. A proxy that redirects every request to an interactive login will prevent
delivery.

In each daemon's config directory (normally `~/.config/omfp`, or the directory given to `--config`),
create a private `handoffs.json`. Use a regular file owned by the daemon user or root with mode
`0600`. Keep it outside the checkout. Use the actual absolute workspace path on **that** machine
after resolving any symlinks.

Generate a fresh secret once per pair of projects, for example with `openssl rand -hex 32`.
Replace the placeholder on both sides with the same 64 lowercase hex digits. Transfer it privately.
Use a different secret from any worker enrollment or daemon login. Replace the example addresses.

**On Work**, point to Home and name Work's local folder.

```json
{
  "version": 1,
  "node": "Work",
  "links": [
    {
      "node": "Home",
      "project": "atlas",
      "origin": "https://home.example.invalid",
      "workspace": "/srv/work/atlas",
      "token": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
    }
  ]
}
```

**On Home**, point to Work and name Home's local folder.

```json
{
  "version": 1,
  "node": "Home",
  "links": [
    {
      "node": "Work",
      "project": "atlas",
      "origin": "https://work.example.invalid",
      "workspace": "/srv/home/atlas",
      "token": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS"
    }
  ]
}
```

The machine labels in the two pairing files must match in opposite directions, including case.
These are display names for the link. They do not select a profile. Use the same project label.
The two folders may have different names. If a folder disappears, drafts for that project stay
hidden until the folder returns or the drafts expire. Other projects stay available.
Test with a harmless note, find it in Home's inbox and
discard it. Removing a link on that machine blocks further deliveries and access through that pairing.
It cannot retract text already delivered to the other machine or undo a started turn.

Pairing lets the machines exchange drafts. To distribute work automatically across approved accounts,
configure [worker enrollment](../swarms/) separately.

*AI-assisted guide by OpenAI Codex (GPT-6). Reasoning effort unavailable.*
