/** Listen before the other side can answer. A directory watch can miss a newly written marker (DMN-1710). */
export function disposal(agentDir: string, waitingFor: "disposing" | "release") {
  const channel = new BroadcastChannel(agentDir);
  const { promise: received, resolve } = Promise.withResolvers<void>();
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (data === waitingFor) resolve();
  };
  return Object.freeze({
    received,
    notify: () => channel.postMessage(waitingFor === "disposing" ? "release" : "disposing"),
    [Symbol.dispose]: () => channel.close(),
  });
}
