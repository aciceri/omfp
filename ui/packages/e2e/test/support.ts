/** What every journey file shares: a started, connected journey stopped after its test. */

import { Journey, type JourneyOptions } from "../src/journey.ts";

/** Each journey's whole budget: starting Chromium and the hosts takes a few seconds. */
export const JOURNEY_MS = 90_000;

const running: Journey[] = [];

/**
 * Stops every journey started since the last call, even after a failure or a timeout; one failing stop does not leave
 * the others running. Each test file registers it with `afterEach(stopJourneys)`: a hook registered here would run
 * only for the first file that imports this module.
 */
export async function stopJourneys(): Promise<void> {
  await Promise.allSettled(running.splice(0).map((journey) => journey.stop()));
}

/** Starts journey `name` and waits until the app is connected with its index. */
export async function start(name: string, options: JourneyOptions = {}): Promise<Journey> {
  const journey = await Journey.start(name, options);
  running.push(journey);
  await journey.connected();
  return journey;
}

/** `init.ts` of a workspace with `body` inside `apply(ctx)`. */
export function initFile(body: string): string {
  return `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
${body}
}
`;
}
