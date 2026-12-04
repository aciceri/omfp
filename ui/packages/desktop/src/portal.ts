/**
 * The XDG desktop portal (Linux), on the session bus:
 *
 * - the session's colour scheme: Chromium follows GTK's theme, not the portal's `org.freedesktop.appearance
 *   color-scheme`, so a dark desktop left the page light. The shell reads it at start and follows `SettingChanged`;
 *   without a session bus or portal nothing changes;
 * - `OpenURI` (DMN-182, UI-380): the user's handler of a URL, started by the portal in the session's own environment.
 */

import { Bus, type Message, Variant } from "./dbus.ts";

const PORTAL = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const SETTINGS = "org.freedesktop.portal.Settings";
const OPEN_URI = "org.freedesktop.portal.OpenURI";
const NAMESPACE = "org.freedesktop.appearance";
const KEY = "color-scheme";

/** The connection `OpenURI` goes through, made at the first use and kept: the portal drops the requests of a sender that
 * left the bus (an application chooser it shows among them). */
let opener: Promise<Bus> | undefined;

function openerBus(): Promise<Bus> {
  if (opener === undefined) {
    const connecting = Bus.connect();
    opener = connecting;
    const forget = () => {
      if (opener === connecting) opener = undefined;
    };
    connecting.then((bus) => bus.onClose(forget), forget);
  }
  return opener;
}

/** Asks the portal to open `url` with the user's handler; whether it took the request (no session bus or portal: no). */
export async function openUri(url: string): Promise<boolean> {
  try {
    const bus = await openerBus();
    await bus.call({
      destination: PORTAL,
      path: PORTAL_PATH,
      interface: OPEN_URI,
      member: "OpenURI",
      signature: "ssa{sv}",
      body: ["", url, []],
    });
    return true;
  } catch {
    return false;
  }
}

/** The window theme of a portal value: 1 prefers dark, 2 prefers light, 0 and anything else the toolkit's. */
export type Scheme = "dark" | "light" | "system";

/** The scheme of a portal value however it is wrapped (`ReadOne` answers a `v`, the older `Read` a `v` in a `v`). */
export function schemeOf(value: unknown): Scheme {
  let inner = value;
  while (inner instanceof Variant) inner = inner.value;
  if (inner === 1) return "dark";
  if (inner === 2) return "light";
  return "system";
}

/** Reads the portal's colour scheme on `bus`; `undefined` without a portal. */
export async function readScheme(bus: Bus): Promise<Scheme | undefined> {
  const call = (member: string) =>
    bus.call({
      destination: PORTAL,
      path: PORTAL_PATH,
      interface: SETTINGS,
      member,
      signature: "ss",
      body: [NAMESPACE, KEY],
    });
  try {
    const [value] = await call("ReadOne");
    return schemeOf(value);
  } catch {
    try {
      const [value] = await call("Read");
      return schemeOf(value);
    } catch {
      return undefined;
    }
  }
}

/** Follows the portal's colour scheme: `apply` at start and on every change; the returned function stops it. */
export async function followColorScheme(apply: (scheme: Scheme) => void): Promise<() => void> {
  let bus: Bus;
  try {
    bus = await Bus.connect();
  } catch {
    return () => {};
  }
  // A change heard while the first read is on its way is newer than what the read answers.
  let changed = false;
  bus.onSignal((message: Message) => {
    if (message.interface !== SETTINGS || message.member !== "SettingChanged") return;
    const [namespace, key, value] = message.body;
    if (namespace !== NAMESPACE || key !== KEY) return;
    changed = true;
    apply(schemeOf(value));
  });
  // A bus refusing the match still answers the read below: the scheme is applied once, only its changes are missed.
  await bus
    .addMatch(`type='signal',interface='${SETTINGS}',member='SettingChanged',path='${PORTAL_PATH}'`)
    .catch(() => {});
  const scheme = await readScheme(bus);
  if (scheme !== undefined && !changed) apply(scheme);
  return () => bus.close();
}
