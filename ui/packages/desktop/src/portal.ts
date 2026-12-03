/**
 * The session's colour scheme through the XDG settings portal (UI-195, Linux): Chromium follows GTK's theme, not the
 * portal's `org.freedesktop.appearance color-scheme`, so a dark desktop left the page light. The shell reads it at
 * start and follows `SettingChanged`; without a session bus or portal nothing changes.
 */

import { Bus, type Message, Variant } from "./dbus.ts";

const PORTAL = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const SETTINGS = "org.freedesktop.portal.Settings";
const NAMESPACE = "org.freedesktop.appearance";
const KEY = "color-scheme";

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
  await bus
    .addMatch(`type='signal',interface='${SETTINGS}',member='SettingChanged',path='${PORTAL_PATH}'`)
    .catch(() => {});
  const scheme = await readScheme(bus);
  if (scheme !== undefined && !changed) apply(scheme);
  return () => bus.close();
}
