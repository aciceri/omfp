/**
 * Telemetry across the kernel and its hosts (DMN-1260): the kernel's `TelemetryHub` applies the effective `telemetry`
 * setting in the kernel and hands it to every host — before the host's `init`, then at each change — as a
 * `host.telemetry` notice; each host installs the same providers in its worker (`serveTelemetry`). A host being
 * stopped exports what it still holds as the last step of its drain (`Host.stop`, `onDrain`), and a stopping kernel
 * waits for those drains and asks any host still running (`telemetry.flush`), so the end of a trace is not lost with a
 * worker.
 */

import type { Endpoint } from "../rpc.ts";
import type { TelemetryConfig } from "./config.ts";
import {
  configureTelemetry,
  flushTelemetry,
  reportToStderr,
  shutdownTelemetry,
  type TelemetryVersions,
} from "./sdk.ts";

/** The notice carrying the configuration to a host. */
export const TELEMETRY_NOTICE = "host.telemetry";
/** The call that makes a host export what it holds. */
export const FLUSH_METHOD = "telemetry.flush";

/** The `host.telemetry` notice: effective settings (`null`: off) and the host's resource identity (DMN-1455). */
export interface TelemetryNotice {
  config: TelemetryConfig | null;
  host: string;
  versions: TelemetryVersions;
}

/** How long a host's last export may take before its worker is terminated anyway. */
export const FLUSH_MS = 2_000;

/** The kernel's telemetry: its own providers and the hosts it hands the configuration to. */
export class TelemetryHub {
  #config: TelemetryConfig | undefined;
  #key = "";
  readonly #hosts = new Map<Endpoint, string>();
  /** The last exports of hosts being stopped. */
  readonly #flushing = new Set<Promise<void>>();
  /** Reconfigurations of the kernel's own providers, one after the other. */
  #applying: Promise<void> = Promise.resolve();

  /** `report` hears export failures (a line on stderr, never a log record). */
  constructor(
    private readonly versions: TelemetryVersions,
    private readonly report: (line: string) => void,
  ) {}

  get enabled(): boolean {
    return this.#config !== undefined;
  }

  /**
   * Applies `config` (`undefined`: off) in the kernel and in every host; the same one again changes nothing. Resolves
   * once the kernel's own providers are in place.
   */
  set(config: TelemetryConfig | undefined): Promise<void> {
    const key = config === undefined ? "" : JSON.stringify(config);
    if (key === this.#key) return this.#applying;
    this.#key = key;
    this.#config = config;
    this.#applying = this.#applying.then(() =>
      configureTelemetry(config, {
        host: "kernel",
        versions: this.versions,
        bridgeConsole: false,
        report: this.report,
      }),
    );
    for (const [endpoint, host] of this.#hosts) endpoint.notify(TELEMETRY_NOTICE, this.#notice(host));
    return this.#applying;
  }

  /** Hands the configuration to the host behind `endpoint` now and at each change, until the returned function. */
  join(endpoint: Endpoint, host: string): () => void {
    this.#hosts.set(endpoint, host);
    if (this.#config !== undefined) endpoint.notify(TELEMETRY_NOTICE, this.#notice(host));
    return () => {
      this.#hosts.delete(endpoint);
    };
  }

  /** Waits for `flushed`, a stopping host's last export, in {@link flushHosts}. */
  flushing(flushed: Promise<void>): void {
    this.#flushing.add(flushed);
    void flushed.finally(() => this.#flushing.delete(flushed));
  }

  /**
   * Asks every host to export what it holds and waits for the stopping hosts' last exports, {@link FLUSH_MS} at most.
   * Without telemetry it still waits for the stopping hosts to be gone: a thread host stopped before the daemon (a
   * stop, restart, move or delete) may still be saving a credential (DMN-1710).
   */
  async flushHosts(): Promise<void> {
    if (this.#config === undefined) {
      await Promise.all(this.#flushing);
      return;
    }
    // A host that cannot answer in time is going away: what it holds is lost either way, the others still flush.
    await Promise.all([
      ...[...this.#hosts.keys()].map((endpoint) => endpoint.call(FLUSH_METHOD, null, FLUSH_MS).catch(() => {})),
      ...this.#flushing,
    ]);
  }

  /** Exports what the kernel holds and removes its providers. */
  async shutdown(): Promise<void> {
    await this.#applying;
    if (this.#config === undefined) return;
    this.#config = undefined;
    this.#key = "";
    await shutdownTelemetry();
  }

  #notice(host: string): TelemetryNotice {
    return { config: this.#config ?? null, host, versions: this.versions };
  }
}

/** The host side: installs the configuration of each `host.telemetry` notice and answers `telemetry.flush`. */
export function serveTelemetry(endpoint: Endpoint): void {
  endpoint.onNotice(TELEMETRY_NOTICE, (payload) => {
    const { config, host, versions } = payload as TelemetryNotice;
    void configureTelemetry(config ?? undefined, { host, versions, bridgeConsole: true, report: reportToStderr });
  });
  endpoint.handle(FLUSH_METHOD, async () => {
    await flushTelemetry();
    return null;
  });
}
