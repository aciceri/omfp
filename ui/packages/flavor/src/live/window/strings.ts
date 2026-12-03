/** The live voice's texts (UI-180..UI-188, UI-530, UI-999, UI-1079). */
export const text = {
  start: "Start live voice",
  end: "End live voice",
  /** `:live` (UI-108). */
  toggle: "Start or end live voice (:live)",
  panel: "Live voice",
  level: "Voice level",
  status: {
    idle: "off",
    connecting: "connecting",
    listening: "listening",
    working: "working",
    speaking: "speaking",
    muted: "muted",
    error: "error",
  },
  /** Status line hints after their key chips. */
  hint: { mute: "mute", unmute: "unmute", end: "end", dismiss: "dismiss" },
  elsewhere: (client: string) => `in another window (${client})`,
  /** A prompt was typed in the chat since the call started: the voice does not know it (UI-199). */
  behind: "chat changed since start",
  endButton: "End",
  /** The own panel's mute toggle (UI-182, UI-183): one name, its pressed state says whether it is muted. */
  mute: "Mute",
  dismiss: "Dismiss",
  /** Why the mic button cannot start a call (UI-180). */
  insecure:
    "live voice needs a secure page: the browser gives the microphone only to localhost, 127.0.0.1 or HTTPS; open omfp on one of those",
  unsupported: "live voice needs WebRTC and a microphone, which this window does not offer",
  microphone: (reason: string) => `live voice could not open the microphone: ${reason}`,
  peer: (reason: string) => `live voice could not set up the call: ${reason}`,
  stopFailed: (reason: string) => `live voice could not end the session: ${reason}`,
  /** `:mute` (UI-530): this window's call. */
  muteCommand: "Mute or unmute live voice",
  muteDescription:
    "Mutes the microphone of this window's live voice call, or unmutes it, like Space on the live panel and its Mute button. Offered only while this window runs a call.",
  /** The own panel's mode toggle (UI-1079): pressed while the call is direct. */
  direct: "Direct",
  directTitle:
    "Direct voice: what you say goes to the agent as your own message and the voice reads its answer; off, the voice relays",
  /** `:live-mode` (UI-1079). */
  modeCommand:
    "How live voice works (:live-mode [relay|direct]; no mode switches): this window's call at once, the next calls until the daemon restarts",
  modeDescription:
    "relay (the default): the voice talks with you and hands your requests to the agent. direct: your words go to the agent as your own messages and the voice reads its answers aloud. It switches this window's running call at once, and sets the next calls' until the daemon restarts.",
  unknownMode: (mode: string) => `live voice: no mode \`${mode}\`: relay or direct`,
  /** `:voice` (UI-999). */
  voiceCommand:
    "Voice of live calls (:voice <voice>: one of the realtime model's voices, sol by default), until the daemon restarts",
};
