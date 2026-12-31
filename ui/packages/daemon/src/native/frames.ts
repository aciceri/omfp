/** Newline JSON framing for either side of a local tool pipe. Bound bytes before decoding (DMN-1730, DMN-1737). */
import { isObject } from "@omfp/core";

export async function readFrames(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  receive: (frame: Record<string, unknown>) => boolean | undefined | Promise<boolean>,
  signal?: AbortSignal,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) return "io";
      const { value: chunk, done } = await reader.read();
      if (signal?.aborted) return "io";
      if (done) break;
      let start = 0;
      while (start < chunk.byteLength) {
        const nl = chunk.indexOf(10, start);
        const part = chunk.subarray(start, nl < 0 ? chunk.byteLength : nl);
        size += part.byteLength;
        if (size > limit) return "oversize";
        chunks.push(Buffer.from(part));
        if (nl < 0) break;
        try {
          const line = decoder.decode(Buffer.concat(chunks, size));
          chunks.length = 0;
          size = 0;
          if (line.trim()) {
            const frame: unknown = JSON.parse(line);
            if (!isObject(frame)) return "invalid";
            const more = receive(frame);
            if (more === false || (more instanceof Promise && !(await more))) return;
          }
        } catch {
          return "invalid";
        }
        start = nl + 1;
      }
    }
    if (size) return "truncated";
    return;
  } catch {
    return "io";
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
