# Native Claude Voice Mode spike

This experiment concerns the conversation-level audio WebSocket on `claude.ai`, not the separate Dictate or Read
Aloud endpoints. It does not activate a live voice backend or change the current voice panel.

## Observations

- A native client using an already authorized Claude web session received HTTP 101 on the conversation's voice
  WebSocket. The server emitted `session_server_initialized` before the client sent application frames.
- A typed test request produced PCM audio packets on the same socket. In one run the first packet arrived about
  1.44 seconds after sending the text; this does not measure turn detection, speaker playback, or network variability.
- Streaming a synthetic 16 kHz mono PCM recording and finishing input also produced playback events and binary
  audio on that socket. No real microphone was opened for the test.
- A registered test tool was invoked and its completed call arrived through the socket's message events. The tool
  result uses a separate first-party HTTPS request. That request returned HTTP 403 with `cf-mitigated: challenge`,
  so the native client has **not** completed a delegated turn. A native audio connection succeeding does not establish
  that the native tool-result path is accepted.

The repository contains a receive-only connection probe with offline tests and a session-scoped, bounded text
result store. It does not automate a challenge, start a browser, expose a credential API, or send production tool
results. Any further integration depends on an accepted way to complete the tool-result request.

## Intended delegation

Once the response path is available, expose only a tool that submits a prompt to the selected, writable thread and
one that checks the same session's pending jobs or reads another result chunk. Confirm the originating voice session
and thread before submitting. Return final assistant text for that request, never history, thinking, or tool logs.
Keep the complete written reply in the thread. Send the whole final text when it fits; otherwise return a next-chunk
reference. The store's 8 KiB chunk and 256 KiB session defaults are local bounds, not known provider limits. Claude
would synthesize its own spoken reply as part of Voice Mode.
