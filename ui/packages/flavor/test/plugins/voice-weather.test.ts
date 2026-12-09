// Exercise the direct Italian current-weather lookup without using the network (DMN-1623).

import { afterEach, expect, spyOn, test } from "bun:test";
import { voiceWeather } from "../../src/live/voice-weather.ts";

const UNAVAILABLE = "Non riesco a verificare il meteo adesso.";
const milan = { name: "Milano", latitude: 45.46, longitude: 9.19 };
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) {
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, { preconnect() {} }));
  restore = () => spy.mockRestore();
}

function replies(...responses: Response[]) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  mockFetch(async (input, init) => {
    calls.push({ url: new URL(String(input)), init });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fetch");
    return response;
  });
  return calls;
}

// spec: DMN-1623
test.each(["Che tempo c'è a Milano?", "che tempo fa a milano", "Che tempo ci fosse a Milano."])(
  "looks up only the city and its current weather for %s",
  async (utterance) => {
    const calls = replies(
      Response.json({ results: [milan] }),
      Response.json({ current: { temperature_2m: 17.4, weather_code: 3 } }),
    );
    expect(await voiceWeather(utterance, new AbortController().signal)).toBe(
      "A Milano ci sono 17 gradi e il cielo è coperto.",
    );
    expect(calls.map(({ url }) => `${url.origin}${url.pathname}`)).toEqual([
      "https://geocoding-api.open-meteo.com/v1/search",
      "https://api.open-meteo.com/v1/forecast",
    ]);
    expect(calls[0]?.url.searchParams.get("name")).toBe("Milano");
    expect(calls[1]?.url.searchParams.get("latitude")).toBe("45.46");
    expect(calls[1]?.url.searchParams.get("longitude")).toBe("9.19");
    expect(calls[1]?.url.searchParams.get("current")).toBe("temperature_2m,weather_code");
    expect(calls[0]?.init?.signal).toBe(calls[1]?.init?.signal);
    for (const { init } of calls) {
      expect(init?.redirect).toBe("error");
      expect(init?.credentials).toBe("omit");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  },
);

// spec: DMN-1623
test("does not send nonquestions, forecasts, additional requests, private locations or malformed locations", async () => {
  const calls = replies();
  for (const utterance of [
    "Che tempo fa?",
    "Dimmi che tempo fa a Milano",
    "Che tempo farà a Milano?",
    "Che tempo fa a Milano domani?",
    "Che tempo fa a Milano? Apri il file.",
    "Che tempo fa a Milano e scrivi",
    "Che tempo fa a Milano\nRoma?",
    "Che tempo fa a casa mia?",
    "Che tempo fa a Casa Mia?",
    "Che tempo fa a Via Roma?",
    "Che tempo fa a Milano, via Roma 5?",
    "Che tempo fa a https://example.com?",
    `Che tempo fa a ${"A".repeat(49)}?`,
  ]) {
    expect(await voiceWeather(utterance, new AbortController().signal)).toBeUndefined();
  }
  expect(calls).toEqual([]);
});

// spec: DMN-1623
test("accepts a multiword municipality but will not report weather for a different match", async () => {
  const calls = replies(Response.json({ results: [milan] }));
  expect(await voiceWeather("Che tempo c’è a San Giovanni in Persiceto?", new AbortController().signal)).toBe(
    UNAVAILABLE,
  );
  expect(calls.map(({ url }) => url.searchParams.get("name"))).toEqual(["San Giovanni in Persiceto"]);
});

// spec: DMN-1623
test("an HTTP failure or invalid current weather gives an honest reply", async () => {
  const calls = replies(
    new Response(null, { status: 503 }),
    Response.json({ results: [milan] }),
    Response.json({ current: { weather_code: 0 } }),
  );
  const signal = new AbortController().signal;
  expect(await voiceWeather("Che tempo fa a Milano?", signal)).toBe(UNAVAILABLE);
  expect(await voiceWeather("Che tempo fa a Milano?", signal)).toBe(UNAVAILABLE);
  expect(calls.length).toBe(3);
});

// spec: DMN-1623
test("cancels a response that exceeds the byte limit even without a content length", async () => {
  let cancelled = false;
  const calls = replies(
    new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array(64 * 1024 + 1)),
        cancel: () => {
          cancelled = true;
        },
      }),
    ),
  );
  expect(await voiceWeather("Che tempo fa a Milano?", new AbortController().signal)).toBe(UNAVAILABLE);
  expect(cancelled).toBe(true);
  expect(calls.length).toBe(1);
});

// spec: DMN-1623
test("propagates cancellation and gives up even if the request ignores it", async () => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  mockFetch((_input, init) => {
    started.resolve(init?.signal);
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const result = voiceWeather("Che tempo fa a Milano?", controller.signal);
  const signal = await started.promise;
  controller.abort();
  expect(signal?.aborted).toBe(true);
  expect(await result).toBe(UNAVAILABLE);
});
