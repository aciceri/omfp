// Answer narrow Italian questions about current weather directly from Open-Meteo (DMN-1623).

const LOOKUP_MS = 2_000;
const MAX_BYTES = 64 * 1024;
const UNAVAILABLE = "Non riesco a verificare il meteo adesso.";
const QUESTION = /^che tempo (?:c['’]è|fa|ci fosse) ad? (.{1,48}?)[?.]?$/iu;
const NAME = /^\p{Script=Latin}+(?:[-'’]\p{Script=Latin}+)*$/u;
const PARTICLE = /^(?:a|al|alla|d['’]|da|de|dei|del|della|di|in|sul|sulla)$/iu;
const NOT_CITY =
  /^(?:adesso|appartamento|casa|ditta|domani|dopodomani|e|ieri|indirizzo|mia|mio|oggi|piazza|qui|scuola|stasera|strada|studio|ufficio|via|viale|vicolo|zona)$/iu;

/** Do not send the utterance, an address, or a loosely extracted phrase to the geocoder. */
function cityCandidate(utterance: string): string | undefined {
  if (utterance.length > 100 || /[\p{Cc}\p{Cf}]/u.test(utterance)) return;
  const query = QUESTION.exec(utterance.trim().normalize("NFC"))?.[1];
  if (!query) return;
  const words = query.split(" ");
  if (words.length > 5 || words.some((word) => !NAME.test(word) || NOT_CITY.test(word))) return;
  // Dictate sometimes lowercases a single proper name. For longer names require proper-name
  // capitalization, with the usual Italian particles allowed between name words.
  if (words.length > 1 && words.some((word, i) => !/^\p{Lu}/u.test(word) && !(i > 0 && PARTICLE.test(word)))) return;
  return query[0]?.toLocaleUpperCase("it-IT") + query.slice(1);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function cityKey(value: string): string {
  return value.normalize("NFC").replaceAll("’", "'").toLocaleLowerCase("it-IT");
}

async function json(url: URL, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing weather response body");
  let done = false;
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (!response.ok || response.redirected || Number(response.headers.get("content-length")) > MAX_BYTES) {
      throw new Error("Invalid weather response");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        done = true;
        return JSON.parse(text + decoder.decode()) as unknown;
      }
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) throw new Error("Weather response too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!done) cancel();
    reader.releaseLock();
  }
}

function condition(code: unknown): string {
  switch (code) {
    case 0:
      return " e il cielo è sereno";
    case 1:
    case 2:
      return " e il cielo è parzialmente nuvoloso";
    case 3:
      return " e il cielo è coperto";
    case 45:
    case 48:
      return " e c’è nebbia";
    case 51:
    case 53:
    case 55:
    case 56:
    case 57:
      return " e pioviggina";
    case 61:
    case 63:
    case 65:
    case 66:
    case 67:
    case 80:
    case 81:
    case 82:
      return " e piove";
    case 71:
    case 73:
    case 75:
    case 77:
    case 85:
    case 86:
      return " e nevica";
    case 95:
    case 96:
    case 99:
      return " e c’è un temporale";
    default:
      return "";
  }
}

async function lookup(city: string, signal: AbortSignal): Promise<string> {
  const geocode = new URL("https://geocoding-api.open-meteo.com/v1/search");
  geocode.search = new URLSearchParams({ name: city, count: "5", language: "it" }).toString();
  const results = record(await json(geocode, signal))?.results;
  if (!Array.isArray(results)) return UNAVAILABLE;
  const key = cityKey(city);
  for (const candidate of results as unknown[]) {
    const place = record(candidate);
    const { name, latitude, longitude } = place ?? {};
    if (
      typeof name !== "string" ||
      cityKey(name) !== key ||
      !numberIn(latitude, -90, 90) ||
      !numberIn(longitude, -180, 180)
    ) {
      continue;
    }
    const forecast = new URL("https://api.open-meteo.com/v1/forecast");
    forecast.search = new URLSearchParams({
      latitude: String(latitude),
      longitude: String(longitude),
      current: "temperature_2m,weather_code",
      temperature_unit: "celsius",
    }).toString();
    const current = record(record(await json(forecast, signal))?.current);
    const temperature = current?.temperature_2m;
    if (!numberIn(temperature, -100, 70)) return UNAVAILABLE;
    const degrees = Math.round(temperature);
    const description = degrees === 1 ? "c’è 1 grado" : `ci sono ${degrees} gradi`;
    return `A ${city} ${description}${condition(current?.weather_code)}.`;
  }
  return UNAVAILABLE;
}

/** Undefined means this is not a weather question; a failed match must not fall through. */
export async function voiceWeather(utterance: string, signal: AbortSignal): Promise<string | undefined> {
  const city = cityCandidate(utterance);
  if (!city) return undefined;
  if (signal.aborted) return UNAVAILABLE;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), LOOKUP_MS);
  const combined = AbortSignal.any([signal, deadline.signal]);
  let onAbort: (() => void) | undefined;
  try {
    // Bound the caller's wait even if a pending request or response body ignores cancellation.
    return await new Promise<string>((resolve, reject) => {
      onAbort = () => resolve(UNAVAILABLE);
      combined.addEventListener("abort", onAbort, { once: true });
      void lookup(city, combined).then(resolve, reject);
    });
  } catch {
    return UNAVAILABLE;
  } finally {
    clearTimeout(timer);
    if (onAbort) combined.removeEventListener("abort", onAbort);
    deadline.abort();
  }
}
