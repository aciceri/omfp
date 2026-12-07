# 07 — Roadmap

The TypeScript cutover is complete. The [decision log](README.md#decision-log) records why; current requirements are
rows in the other specs, each cited by a running test (TST-040). Earlier milestones (M0–M19) are in the
[pre-cutover roadmap](https://github.com/aciceri/omfp/blob/128c32dc44f2cfc1eeada86106b4f2f9de8d583c/docs/specs/07-roadmap.md).

## Cutover milestones

- **M20–M21:** Bun kernel and supervised hosts, one pi session per thread, and the UI reducer on pi events (D-23, D-24, D-26).
- **M22–M25:** Workspace declarations and reload, omfp credentials and window login, agent tools, and TypeScript
  specs and test gates (D-28–D-38).
- **M26–M27:** The TypeScript daemon ran alongside the old one before taking over the omfp name and default paths.
  The Electron shell replaced Tauri (D-25, D-40).

## Spikes

| ID | Question | Answer |
| --- | --- | --- |
| S-17 | Can Tauri child webviews show pages that refuse framing? | [The archived prototype](https://github.com/aciceri/omfp/tree/305e295890ebd027586894fbd7144a6599792602/spikes/tauri-child-webview) showed sign-in working and used a GTK overlay to position the child view. The desktop now uses Electron (D-25). |
| S-18 | Can a TypeScript daemon on the pi SDK replace the Rust daemon and omp? | Yes: the shipped daemon isolates agent code in supervised workers and restarts a stuck worker without blocking the kernel (D-23, D-24). |
| S-19 | Can live voice prepare a WebRTC call without opening a microphone? | [Loopback probe](../../contrib/spikes/live-prewarm/README.md): yes, and synthetic silence sped up the first audio without requiring a second negotiation. The real provider and idle lifetime remain untested. |
