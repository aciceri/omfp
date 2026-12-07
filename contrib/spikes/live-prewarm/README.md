# Live voice: warm WebRTC connections

This standalone probe tests pre-establishing the live voice connection before opening the microphone. It does not
change omfp's behavior or contact the realtime provider. Run from the repository root in the dev shell:

```sh
bun contrib/spikes/live-prewarm/probe.ts
```

Set `BROWSER` to the path of a Chromium-compatible executable if it is not `chromium`. The probe starts headless
Chromium with a fresh temporary profile and uses a synthesized tone instead of a microphone. Both WebRTC peers and
both ends of signaling and the sideband stay local; the Bun server runs the production `LiveTransport` against
its custom-endpoint test path.

The probe verifies that a WebRTC transceiver can negotiate with no input track, send a tone after attaching a track
without a second negotiation, go quiet on detach, and do so again. It also tries keeping the sender active while
idle with a synthetic silent track, not a muted microphone. It compares seven interleaved starts per variant from
synthetic track creation to tone detection at the remote peer; the cold path also sets up WebRTC, signaling and
the sideband. Timing does not include physical microphone startup or provider latency. Refresh and expiry are
forced transitions rather than wall-clock timers: a replacement call becomes ready with no microphone, and a real
sideband closure invalidates the slot so the next start falls back to a newly established call.

## Results

Chromium 158, three fresh profiles, seven interleaved starts per variant per profile. The ranges below are the
smallest and largest of the three run medians:

| Variant | Time to first received tone |
| --- | ---: |
| Cold | 183 ms |
| Warm, no active track between trials | 632–665 ms |
| Warm, synthetic silence between trials | 82–83 ms |

The first trackless attach just after negotiation was faster (50–67 ms); repeated activation after a period with
no active track was not consistently fast. The silent-track variant did not require a second SDP exchange and
saved about 100 ms in the loopback probe. These are browser and transport measurements, not forecasts of latency
against the real provider.

## What still needs validation

- Whether the Codex endpoint accepts a trackless SDP offer and receives audio attached later; whether its idle
  sessions expire, generate unsolicited responses, or count against quotas. The custom endpoint cannot answer
  these questions.
- Whether parking a single slot for the selected thread improves real clicks enough given microphone permission
  and device startup. Do not warm multiple threads, collect microphone audio, or send thread context while idle.
- A five-minute idle rotation is a candidate, not an observed provider limit. Never rotate an active call. A
  product prototype must coordinate ownership with the plugin's one-live-call-per-thread rule and fall back when
  activation races with expiry. The isolated probe intentionally permits independent calls to test the transport.
