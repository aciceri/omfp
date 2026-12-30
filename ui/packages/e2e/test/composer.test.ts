/** Thread and draft composers on desktop and phones (UI-2092, UI-1271, UI-1272, UI-1727, UI-1762, UI-1967..1769, UI-1972, UI-1973, UI-1975, UI-1976). */

import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessCatalog, ThreadList, ThreadSummary } from "@omfp/protocol";
import { FakeLlm } from "../../daemon/test/fake-llm/server.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import type { Journey } from "../src/journey.ts";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

const COMPOSER = "[data-testid=composer]";
const FIELD = `${COMPOSER} [data-testid=composer-input]`;
const PICKER = `${COMPOSER} input[type=file]`;
const ATTACHMENT = `${COMPOSER} [data-testid=attachment]`;
const REMOVE = `${COMPOSER} [data-testid=attachment-remove]`;
const SEND = `${COMPOSER} [data-testid=send]`;
const STATUS = `${COMPOSER} [data-testid=send-status][role=status]`;
const PENDING = "[data-testid=pending-message]";
const ACTIVITY = `${COMPOSER} [data-testid=composer-activity]`;

const MULTILINE = `first line${Keys.enter}second line`;
const MULTILINE_VALUE = "first line\nsecond line";

afterEach(stopJourneys);

/** Check the real button boxes and hit areas, not just whether the page itself has a scrollbar. */
async function expectLayout(journey: Journey, width: number, busy = false): Promise<void> {
  const issues = await journey.session.execute(
    `
    const [selector, width, busy] = arguments;
    const form = document.querySelector(selector);
    const box = form.getBoundingClientRect();
    const issues = [];
    const check = (ok, message) => { if (!ok) issues.push(message); };
    const ids = ['model-switcher', 'attach-files', 'live-mic', ...(busy ? ['send-alternative'] : []), 'send'];
    const field = form.querySelector('textarea');
    const fieldBox = field.getBoundingClientRect();
    const fits = (rect, container) => rect.left >= container.left - 1 && rect.right <= container.right + 1;
    check(innerWidth === width && document.documentElement.scrollWidth <= width, 'page overflows');
    check(box.left >= 0 && box.right <= width && form.scrollWidth <= form.clientWidth + 1,
      'composer overflows (left=' + box.left + ', right=' + box.right +
      ', scrollWidth=' + form.scrollWidth + ', clientWidth=' + form.clientWidth + ')');
    check(fieldBox.width > 0 && fits(fieldBox, box) && field.scrollWidth <= field.clientWidth + 1, 'field overflows');
    let last;
    for (const id of ids) {
      const button = form.querySelector('[data-testid=' + id + ']');
      if (!button) { issues.push(id + ' missing'); continue; }
      const r = button.getBoundingClientRect();
      check(fits(r, box) && r.top >= box.top && r.bottom <= Math.min(innerHeight, box.bottom), id + ' is clipped');
      check(r.width >= 26 && r.height >= 26, id + ' tap target is ' + r.width + ' × ' + r.height);
      if (last) {
        check(r.left >= last.right - 1, id + ' is out of order or overlaps');
        check(Math.abs(r.top + r.bottom - last.top - last.bottom) <= 2, id + ' wraps to a different row');
      }
      if (!button.matches(':disabled,[aria-disabled=true]')) {
        check(button.contains(document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)),
          id + ' is not hittable');
      }
      last = r;
    }
    const thumbnail = form.querySelector('[data-testid=attachment]');
    if (thumbnail) {
      const r = thumbnail.getBoundingClientRect();
      check(fits(r, box) && r.bottom <= fieldBox.top + 1, 'attachment does not fit above the field');
    }
    return issues;
    `,
    [COMPOSER, width, busy],
  );
  expect(issues).toEqual([]);
}

async function expectEmptyPreviewFits(journey: Journey): Promise<void> {
  const issues = await journey.session.execute(
    `
    const field = document.querySelector(arguments[0]);
    if (field.value !== '') return ['expected an empty composer'];
    if (field.placeholder === '') return [];
    const placeholder = getComputedStyle(field, '::placeholder');
    if (placeholder.visibility === 'hidden' || Number(placeholder.opacity) === 0 ||
      placeholder.color === 'rgba(0, 0, 0, 0)' || placeholder.color === 'transparent') return [];
    const style = getComputedStyle(field);
    const context = document.createElement('canvas').getContext('2d');
    const { fontStyle, fontWeight, fontSize, fontFamily } = placeholder;
    context.font = [fontStyle, fontWeight, fontSize, fontFamily].join(' ');
    context.letterSpacing = placeholder.letterSpacing === 'normal' ? '0px' : placeholder.letterSpacing;
    const available = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const width = context.measureText(field.placeholder).width;
    return !field.placeholder.includes('\\n') && width <= available + 1 ? [] :
      ['placeholder does not fit whole: ' + JSON.stringify(field.placeholder) + ' (' + width + ' > ' + available + ')'];
    `,
    [FIELD],
  );
  expect(issues).toEqual([]);
}

/** Pick a real PNG via the input's change event without opening an OS dialog in headless Chromium. */
async function pickFile(journey: Journey): Promise<void> {
  expect(
    await journey.session.execute(
      `
      const input = document.querySelector(arguments[0]);
      if (!input || input.disabled) return false;
      const png = document.createElement('canvas').toDataURL('image/png').split(',')[1];
      const bytes = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
      const selection = new DataTransfer();
      selection.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
      input.files = selection.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
      `,
      [PICKER],
    ),
  ).toBe(true);
  await journey.element(`${ATTACHMENT} img`);
  await journey.element(`${REMOVE}[aria-label]:not(:disabled)`);
}

/** Hold one outgoing RPC until the pending UI has been inspected. A matching success can
 * pass through, wait for the test to deliver it, or be lost on disconnect. Keep events live. */
async function holdRequest(
  journey: Journey,
  method: "harnesses.list" | "harnesses.create" | "threads.create" | "thread.prompt" | "thread.set_model",
) {
  await journey.session.execute(
    `
    const method = arguments[0];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : null;
      if (frame?.type === 'request' && frame.method === method) {
        WebSocket.prototype.send = send;
        window.releaseComposerRequest = (reply) => {
          delete document.documentElement.dataset.heldComposerRequest;
          if (reply !== 'pass') {
            const receive = this.onmessage;
            this.onmessage = (event) => {
              const incoming = JSON.parse(event.data);
              if (incoming.type === 'response' && incoming.id === frame.id && incoming.ok === true) {
                if (reply === 'lose-reply') {
                  this.onmessage = null;
                  document.documentElement.dataset.lostComposerReply = method;
                  this.close();
                } else {
                  this.onmessage = receive;
                  const receipts = (window.composerReceipts ??= []);
                  receipts.push(() => receive.call(this, event));
                  document.documentElement.dataset.heldReceipts = String(receipts.length);
                }
                return;
              }
              receive.call(this, event);
            };
          }
          send.call(this, data);
        };
        document.documentElement.dataset.heldComposerRequest = method;
      } else {
        send.call(this, data);
      }
    };
    `,
    [method],
  );
  return async (mode: "pass" | "lose-reply" | "hold-reply" = "pass") => {
    await journey.session.execute(
      "window.releaseComposerRequest(arguments[0]); delete window.releaseComposerRequest;",
      [mode],
    );
    if (mode === "lose-reply") await journey.element(`html[data-lost-composer-reply='${method}']`);
  };
}

/** Release one of the held successes and report how many are still in flight. */
function deliverReceipt(journey: Journey, which: "oldest" | "newest") {
  return journey.session.execute(
    `
      const receipts = window.composerReceipts;
      const deliver = arguments[0] === 'oldest' ? receipts?.shift() : receipts?.pop();
      if (!deliver) throw new Error("Cannot deliver the prompt response. No receipt is pending in the test window.");
      deliver();
      document.documentElement.dataset.heldReceipts = String(receipts.length);
      return receipts.length;
    `,
    [which],
  );
}

/** Let the real index and transcript arrive, withholding only the receipt. Sample each visible frame from
 * the submitted draft through acceptance. Counting just the final rows missed the original race. */
async function expectFirstRow(j: Journey, release: Awaited<ReturnType<typeof holdRequest>>, text: string) {
  await j.session.execute(`
    const rows = '[data-testid=draft-thread], [data-testid=thread-row]';
    window.rowFaults = [];
    const observe = () => {
      const all = [...document.querySelectorAll(rows)].filter(row => row.getClientRects().length > 0);
      if ((all.length !== 1 || all[0].getAttribute('aria-current') !== 'true') && !window.rowFaults.length) {
        window.rowFaults.push(all.map(row => [row.dataset.testid, row.getAttribute('aria-current')]));
      }
      window.rowObservation = requestAnimationFrame(observe);
    };
    observe();
  `);
  await release("hold-reply");
  await j.element("html[data-held-receipts='1']");
  await j.element("[data-testid=thread-row]");
  await j.screenshot("indexed-before-receipt");
  expect(await j.texts("[data-testid=draft-thread]")).toEqual([]);
  await j.element("[data-testid=thread-row][aria-current=true]");
  await j.element(STATUS, "Starting thread…");
  await j.element(`${FIELD}[readonly]`);
  expect(await j.session.execute("return document.querySelector(arguments[0]).value", [FIELD])).toBe(text);
  expect(await deliverReceipt(j, "oldest")).toBe(0);
  await j.element("[data-testid=thread]");
  expect(await j.session.execute("cancelAnimationFrame(window.rowObservation); return window.rowFaults;")).toEqual([]);
}

// spec: UI-1737, UI-1967, UI-1976, UI-2179
test(
  "one click opens the native account picker before discovery returns",
  async () => {
    const j = await start("accounts", { folders: ["alpha"], model: { native: "alpha" } });
    const release = await holdRequest(j, "harnesses.list");
    await j.click("[data-testid=add-thread]");
    await j.element("html[data-held-composer-request='harnesses.list']");
    await j.type(FIELD, "First native message", { enter: true });
    await j.element(STATUS, "Choose an account to send");
    await j.element(`${SEND}:disabled`);
    await j.click("[data-testid=model-switcher]");
    await j.screenshot("pending");
    await j.element("[data-testid=accounts-note]", "Loading accounts");
    await release();
    await j.element("[role=option]", "Work · Claude Code");
    expect(await j.texts("[data-testid=model-accounts] [role=option]")).toHaveLength(2);
    await j.screenshot("ready");
    await j.click("[role=option]", "Work · Claude Code");
    await closeSwitcher(j);
    await j.element(`${SEND}:enabled`);
    expect(
      await j.session.execute("return document.activeElement === document.querySelector(arguments[0])", [FIELD]),
    ).toBe(true);
    expect((await j.call<ThreadList>("threads.list", {})).threads).toHaveLength(0);
    const first = await holdRequest(j, "harnesses.create");
    await j.keys(Keys.enter);
    await j.element("html[data-held-composer-request='harnesses.create']");
    await expectFirstRow(j, first, "First native message");
    await j.element("[data-testid=message]", "First native message");
    await j.element("[data-testid=harness-account]", "business");
    expect((await j.call<ThreadList>("threads.list", {})).threads).toHaveLength(1);
  },
  JOURNEY_MS,
);

/** The switcher stays open after a pick (UI-2052); closing it leads back to the message. */
async function closeSwitcher(j: Journey): Promise<void> {
  await j.keys(Keys.escape);
  await j.gone("[data-testid=model-switcher-dialog]");
}

// spec: UI-2179, UI-1971, UI-1973, UI-2182, PRT-753
test.each(["away", "back"] as const)(
  "another window can start the same Antigravity account and keep its own row (%s)",
  async (visit) => {
    const j = await start(`two-starts-${visit}`, {
      folders: ["alpha"],
      model: { native: "alpha" },
      size: { width: 1144, height: 850 },
    });
    const workspaceId = await j.workspaceId("alpha");
    const dir = mkdtempSync(join(j.dir, "profiles-"));
    const profiles = installProfiles(dir, join(j.home, "alpha"));
    profiles.write([{ ...profiles.antigravity, id: "Work", account: "local", tools: "omfp" }], "Mac");
    copyFileSync(join(dir, "harnesses.json"), join(j.dir, "config", "harnesses.json"));
    const {
      profiles: [profile],
    } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
    if (!profile) throw new Error("Expected the test workspace to offer Antigravity.");
    await j.click("[data-testid=add-thread]");
    await j.click("[data-testid=model-switcher]:enabled");
    await j.click("[role=option]", "Work · Antigravity");
    await closeSwitcher(j);
    await pickFile(j);
    const release = await holdRequest(j, "harnesses.create");
    await j.type(FIELD, "Check the attached image", { enter: true });
    await j.element("html[data-held-composer-request='harnesses.create']");
    // A separate socket wins the race to publish an untitled thread on the same account.
    const other = await j.call<ThreadSummary>("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
    });
    const otherRow = `[data-testid=thread-row][data-thread-id="${other.id}"]`;
    await j.element(otherRow);
    await j.element("[data-testid=draft-thread][aria-current=true]");
    await release("hold-reply");
    await j.element("html[data-held-receipts='1']");
    const ownRow = `[data-testid=thread-row]:not([data-thread-id="${other.id}"])`;
    await j.element(`${ownRow}[aria-current=true]`);
    expect(await j.texts("[data-testid=draft-thread]")).toEqual([]);
    expect(await j.texts("[data-testid=thread-row]")).toHaveLength(2);
    await j.element(STATUS, "Starting thread…");
    await j.element(`${ATTACHMENT} img`);
    await j.screenshot("before-receipt");
    await j.click(otherRow);
    await j.element(`${otherRow}[aria-current=true]`);
    await j.element(`[data-testid=thread][data-thread-id="${other.id}"]`);
    const value = () => j.session.execute("return document.querySelector(arguments[0]).value", [FIELD]);
    if (visit === "back") {
      await j.click(ownRow);
      await j.element(STATUS, "Starting thread…");
      await j.click(FIELD);
      expect(await value()).toBe("Check the attached image");
    }
    expect(await deliverReceipt(j, "oldest")).toBe(0);
    if (visit === "away") {
      await j.element(`${otherRow}[aria-current=true]`);
      expect(await value()).toBe("");
      await j.click(ownRow);
    }
    await j.element("[data-testid=message]", "Check the attached image");
    if (visit === "back") {
      await j.keys("Follow up");
      expect(await value()).toBe("Follow up");
    }
    expect((await j.call<ThreadList>("threads.list", {})).threads).toHaveLength(2);
  },
  JOURNEY_MS,
);

function modelsAt(baseUrl: string) {
  const models = [
    { id: "one", name: "First model" },
    { id: "two", name: "Second model" },
  ];
  const init = `import flavor from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(flavor);
  ctx.models.defineProvider("local-test", ${JSON.stringify({ baseUrl, models })});
};
`;
  return { folders: ["alpha"], flavor: { init } };
}

/** The message must remain readable and the whole action must receive clicks during recovery. */
async function expectUncoveredComposer(j: Journey) {
  await j.element("[data-testid=error]");
  const overlap = await j.session.execute(
    `
    const toast = document.querySelector('[data-testid=toasts]').getBoundingClientRect();
    return Array.from(arguments, selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      const width = Math.max(0, Math.min(toast.right, box.right) - Math.max(toast.left, box.left));
      const height = Math.max(0, Math.min(toast.bottom, box.bottom) - Math.max(toast.top, box.top));
      return Math.round(width * height);
    });
  `,
    [COMPOSER, SEND],
  );
  expect(overlap).toEqual([0, 0]);
}

// spec: UI-2179, UI-023, UI-1971, DMN-211, UI-2180
test(
  "a slow host failure replaces the one selected starting row with its editable draft",
  async () => {
    await using server = FakeLlm.start({ model: "one", steps: [] });
    const j = await start("host-rollback", { ...modelsAt(server.baseUrl), model: "fail-init-released" });
    await j.click("[data-testid=add-thread]");
    await j.click("[data-testid=model-switcher]:enabled");
    await j.click("[role=option]", "First model");
    await closeSwitcher(j);
    await j.type(FIELD, "Review the attachment");
    await pickFile(j);
    await j.click(`${SEND}:enabled`);
    await j.element("[data-testid=thread-row][aria-current=true]");
    await j.element(STATUS, "Starting thread…");
    await j.element(`${FIELD}[readonly]`);
    expect(await j.texts("[data-testid=draft-thread]")).toEqual([]);
    expect((await j.call<ThreadList>("threads.list", {})).threads).toHaveLength(1);
    await j.screenshot("waiting");
    writeFileSync(join(j.home, "alpha", ".release-init"), "");
    await j.element("[data-testid=draft-thread][aria-current=true]");
    await j.element(`${SEND}:enabled`);
    await j.gone("[data-testid=thread-row]");
    await j.element(`${ATTACHMENT} img`);
    expect(await j.session.execute("return document.querySelector(arguments[0]).value", [FIELD])).toBe(
      "Review the attachment",
    );
    expect(await j.texts(STATUS)).toEqual([""]);
    expect((await j.call<ThreadList>("threads.list", {})).threads).toEqual([]);
    expect(server.requests()).toHaveLength(0);
    await j.screenshot("restored");
    await expectUncoveredComposer(j);
    await j.session.resize(1144, 715);
    await expectUncoveredComposer(j);
    expect(
      await j.session.execute(
        `
      const send = document.querySelector(arguments[0]);
      const box = send.getBoundingClientRect();
      return send.contains(document.elementFromPoint(box.right - 5, box.top + box.height / 2));
    `,
        [SEND],
      ),
    ).toBe(true);
    await j.screenshot("restored-narrow");
  },
  JOURNEY_MS,
);

// spec: UI-064, UI-1727, UI-1968, UI-1969, UI-1975, UI-2094, UI-2180
test(
  "when a success reply is lost the window warns before retry and reconnects without sending again",
  async () => {
    await using server = FakeLlm.start({
      model: "one",
      steps: [
        { when: { lastUserContains: "Missing first receipt" }, reply: { text: "First arrived." } },
        { when: { lastUserContains: "Missing second receipt" }, reply: { text: "Second arrived." } },
      ],
    });
    const j = await start("lost-receipt", modelsAt(server.baseUrl));
    await j.click("[data-testid=add-thread]");
    await j.element(`${COMPOSER}[data-draft=true]`);
    await j.click("[data-testid=model-switcher]:enabled");
    await j.click("[role=option]", "First model");
    await closeSwitcher(j);
    const value = () => j.session.execute("return document.querySelector(arguments[0]).value", [FIELD]);
    const first = await holdRequest(j, "threads.create");
    await j.type(FIELD, "Missing first receipt");
    await j.click(`${SEND}:enabled`);
    await j.element(STATUS, "Starting thread…");
    await first("lose-reply");
    await j.element("[data-testid=toasts]", "Your first message may have been sent. Check your threads");
    await expectUncoveredComposer(j);
    await j.click("[data-testid=error] [data-testid=toast-dismiss]");
    await j.gone("[data-testid=error]");
    await j.connected();
    await j.element(`${SEND}:enabled`);
    expect(await value()).toBe("Missing first receipt");
    await j.element(STATUS, "This may have been sent. Check your threads.");
    await j.element("[data-testid=thread-row]", "Missing first receipt");
    await j.screenshot("first");
    await j.click("[data-testid=thread-row]", "Missing first receipt");
    await j.element("[data-testid=message]", "First arrived.");
    await j.element(`${COMPOSER}[data-busy=false]`);
    const second = await holdRequest(j, "thread.prompt");
    await j.type(FIELD, "Missing second receipt");
    await j.keys(Keys.enter);
    await j.element(STATUS, "Sending…");
    await j.element(PENDING, "Missing second receipt");
    await second("lose-reply");
    await j.element("[data-testid=toasts]", "Message may have been sent");
    await expectUncoveredComposer(j);
    await j.click("[data-testid=error] [data-testid=toast-dismiss]");
    await j.gone("[data-testid=error]");
    await j.connected();
    await j.element("[data-testid=message]", "Second arrived.");
    await j.element(`${COMPOSER}[data-busy=false]`);
    expect(await j.texts(PENDING)).toEqual([]);
    expect(await value()).toBe("");
    expect(await j.texts(STATUS)).toEqual([""]);
    await j.screenshot("second");
    expect(await j.texts("[data-testid=thread-row]")).toHaveLength(1);
    expect(server.requests().map(({ model }) => model)).toEqual(["one", "one"]);
    expect(server.isExhaustedCleanly()).toBe(true);
  },
  JOURNEY_MS,
);

// spec: UI-023, UI-030, UI-060, UI-1967, UI-1968, UI-1972, UI-1973, UI-1979, UI-2179
test(
  "the send button lights up and Enter shows progress before each reply",
  async () => {
    await using server = FakeLlm.start({
      model: "one",
      steps: [
        { when: { lastUserContains: "First message" }, reply: { text: "First reply." } },
        { when: { lastUserContains: "Second message" }, reply: { text: "Second reply." } },
      ],
    });
    const j = await start("send", modelsAt(server.baseUrl));
    await j.click("[data-testid=add-thread]");
    await j.element(`${COMPOSER}[data-draft=true]`);
    const appearance = async (enabled: boolean) => {
      await j.element(`${SEND}:${enabled ? "enabled" : "disabled"}`);
      return j.session.execute(
        `
          const style = getComputedStyle(document.querySelector(arguments[0]));
          return [style.backgroundImage, style.backgroundColor, style.opacity];
        `,
        [SEND],
      );
    };
    const blank = await appearance(false);
    await j.screenshot("empty");
    await j.type(FIELD, "First message");
    const ready = await appearance(true);
    expect(ready).not.toEqual(blank);
    await j.click("[data-testid=model-switcher]:enabled");
    await j.click("[role=option]", "First model");
    await closeSwitcher(j);
    expect(await appearance(true)).toEqual(ready);
    await j.screenshot("ready");

    const releaseFirst = await holdRequest(j, "threads.create");
    await j.keys(Keys.enter);
    await j.element("html[data-held-composer-request='threads.create']");
    await j.element(STATUS, "Starting thread…");
    expect(await j.texts("[data-testid=draft-empty]")).toEqual([""]);
    await j.element(`${FIELD}[readonly]`);
    await j.element(`${SEND}:disabled`);
    await j.screenshot("starting");
    await expectFirstRow(j, releaseFirst, "First message");
    await j.element(`${STATUS}, [data-testid=thread-loading][role=status]`, "Sent");
    await j.element("[data-testid=message]", "First reply.");
    await j.element(`${COMPOSER}[data-busy=false]`);
    await j.element(`${SEND}:disabled`);
    await j.screenshot("first-accepted");
    expect(
      await j.session.execute("return document.activeElement === document.querySelector(arguments[0])", [FIELD]),
    ).toBe(true);
    await j.keys("Second message");
    await j.element(`${SEND}:enabled`);
    const switchModel = await holdRequest(j, "thread.set_model");
    await j.click("[data-testid=model-switcher]:enabled");
    await j.click("[role=option]", "Second model");
    await j.element("html[data-held-composer-request='thread.set_model']");
    await j.element(STATUS, "Switching model…");
    await j.element(`${SEND}:disabled`);
    await j.screenshot("switching");
    await closeSwitcher(j);
    expect(
      await j.session.execute("return document.activeElement === document.querySelector(arguments[0])", [FIELD]),
    ).toBe(true);
    await j.keys(Keys.enter);
    const value = () => j.session.execute("return document.querySelector(arguments[0]).value", [FIELD]);
    expect(await value()).toBe("Second message");
    await switchModel();
    await j.element(`${SEND}:enabled`);
    expect(await value()).toBe("Second message");
    expect(server.requests().map(({ model }) => model)).toEqual(["one"]);

    const release = await holdRequest(j, "thread.prompt");
    await j.keys(Keys.enter);
    await j.element("html[data-held-composer-request='thread.prompt']");
    await j.keys(Keys.enter);
    await j.element(STATUS, "Sending…");
    await j.element(`${SEND}:disabled`);
    expect(
      await j.session.execute("return document.activeElement === document.querySelector(arguments[0])", [FIELD]),
    ).toBe(true);
    await j.element(`${PENDING}[data-phase=sending]`, "Second message");
    await j.screenshot("sending");
    await release();
    await j.element(STATUS, "Sent");
    await j.element("[data-testid=message]", "Second reply.");
    expect(await j.texts(PENDING)).toEqual([]);
    // The transcript takes over without a second entrance, which would blink.
    expect(
      await j.session.execute(`
        const animation = (role) => getComputedStyle(document.querySelector('[data-testid=message][data-role=' + role + ']')).animationName;
        return [document.documentElement.dataset.motion, animation('user'), animation('assistant')];
      `),
    ).toEqual(["full", "none", "omfp-slide-in"]);
    await j.screenshot("accepted");
    const transcript = await j.texts("[data-testid=message]");
    expect(transcript.filter((line) => line.includes("Second reply."))).toHaveLength(1);
    expect(server.requests().map(({ model }) => model)).toEqual(["one", "two"]);
    expect(server.isExhaustedCleanly()).toBe(true);
  },
  JOURNEY_MS,
);

/** Let both assistant messages arrive before either prompt response (UI-1968).
 * A transcript event does not settle a pending call, even when the agent is already idle. */
async function lateReceipts(layout: "desktop" | "phone") {
  await using server = FakeLlm.start({
    model: "one",
    steps: [
      { when: { lastUserContains: "Plan the day" }, reply: { text: "Ready to plan." } },
      { when: { lastUserContains: "First stop" }, reply: { text: "Take the train." } },
      { when: { lastUserContains: "Next stop" }, reply: { text: "Visit the library." } },
    ],
  });
  const j = await start(`receipts-${layout}`, modelsAt(server.baseUrl));
  await j.click("[data-testid=add-thread]");
  await j.element(`${COMPOSER}[data-draft=true]`);
  await j.click("[data-testid=model-switcher]:enabled");
  await j.click("[role=option]", "First model");
  await closeSwitcher(j);
  await j.type(FIELD, "Plan the day", { enter: true });
  await j.element("[data-testid=message]", "Ready to plan.");
  await j.element(`${COMPOSER}[data-busy=false]`);
  const screen = layout === "phone" ? await phone(j, 320, { mobile: true, height: 320 }) : undefined;
  try {
    const prompt = async (input: string, answer: string, pending: 1 | 2) => {
      const release = await holdRequest(j, "thread.prompt");
      await j.type(FIELD, input);
      await j.element(`${SEND}:enabled`);
      if (screen) await screen.tap(SEND);
      else await j.keys(Keys.enter);
      await j.element("html[data-held-composer-request='thread.prompt']");
      await release("hold-reply");
      await j.element(`html[data-held-receipts='${pending}']`);
      await j.element("[data-testid=message]", answer);
      await j.element(`${COMPOSER}[data-busy=false]`);
      await j.element(`${SEND}:disabled`);
    };
    await prompt("First stop", "Take the train.", 1);
    await j.element(STATUS, "Sending…");
    await prompt("Next stop", "Visit the library.", 2);
    const status = await j.element(STATUS, "Sending 2 messages…");
    expect(
      await j.session.execute(
        `
          const el = arguments[0], r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
            el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        `,
        [j.session.reference(status)],
      ),
    ).toBe(true);
    // Both messages are in the transcript already, so neither shows a second time.
    expect(await j.texts(PENDING)).toEqual([]);
    await j.screenshot("two");
    expect(await deliverReceipt(j, screen ? "oldest" : "newest")).toBe(1);
    await j.element(STATUS, "Sending…");
    if (!screen) {
      await j.click("[data-testid=add-thread]");
      await j.element(`${COMPOSER}[data-draft=true]`);
      expect(await j.texts(STATUS)).toEqual([""]);
      await j.click("[data-testid=thread-row]", "Plan the day");
      await j.element("[data-testid=message]", "Visit the library.");
      await j.element(STATUS, "Sending…");
    }
    await j.screenshot("one");
    expect(await deliverReceipt(j, "oldest")).toBe(0);
    await j.element(STATUS, "2 messages sent");
    expect(server.requests().map(({ model }) => model)).toEqual(["one", "one", "one"]);
    expect(server.isExhaustedCleanly()).toBe(true);
  } finally {
    screen?.close();
  }
}

// spec: UI-060, UI-1968
test(
  "two late receipts on desktop arrive in reverse order across a chat switch",
  () => lateReceipts("desktop"),
  JOURNEY_MS,
);

// spec: UI-1968
test(
  "two late receipts on a short phone arrive in send order after both answers",
  () => lateReceipts("phone"),
  JOURNEY_MS,
);

async function expectLongActivityHidden(journey: Journey, marker: string): Promise<void> {
  await journey.element(`${ACTIVITY} [data-testid=activity-duration]`);
  await journey.element(`${ACTIVITY} [data-testid=abort]`);
  expect(
    await journey.session.execute(
      `
      const row = document.querySelector(arguments[0]);
      const label = row.querySelector('[data-testid=activity-label]');
      const duration = row.querySelector('[data-testid=activity-duration]');
      const abort = row.querySelector('[data-testid=abort]');
      const preview = row.querySelector('.omfp-composer__activity-preview');
      const bounds = row.getBoundingClientRect();
      const fits = (r) => r.width > 0 && r.height > 0 && r.left >= bounds.left - 1 && r.right <= bounds.right + 1;
      const target = abort.getBoundingClientRect();
      return {
        duration: duration.textContent.trim() !== '' && fits(duration.getBoundingClientRect()),
        abort: fits(target) && target.width >= 26 && target.height >= 26,
        hiddenWhole: label?.textContent.includes(arguments[1]) && (
          label.getClientRects().length === 0 || getComputedStyle(label).visibility === 'hidden' ||
          (preview && ['hidden', 'clip'].includes(getComputedStyle(preview).overflowY) &&
            label.getBoundingClientRect().top >= preview.getBoundingClientRect().bottom - 0.5)
        ),
      };
      `,
      [ACTIVITY, marker],
    ),
  ).toEqual({ duration: true, abort: true, hiddenWhole: true });
}

/** Both composers at a phone width: previews, attachments and one touch-sized action row. */
async function phoneComposers(width: number): Promise<void> {
  const journey = await start(`composer-${width}`, { folders: ["alpha"] });
  const cdp = await phone(journey, width);
  try {
    const { id } = await journey.call<{ id: string }>("threads.create", {
      workspace: { id: await journey.workspaceId("alpha") },
      prompt: "hello phone",
    });
    await journey.click("[data-testid=area-button][data-area=threads]");
    await journey.click(`[data-testid=thread-row][data-thread-id="${id}"]`);
    await journey.element("[data-testid=message]", "you said hello phone");
    await journey.element(`${COMPOSER}[data-busy=false]`);
    await expectEmptyPreviewFits(journey);
    await expectLayout(journey, width);
    await pickFile(journey);
    await expectLayout(journey, width);
    await journey.click(REMOVE);
    await journey.gone(ATTACHMENT);

    // The !command preview is deliberately much longer than the entire phone, before any file is attached.
    const marker = "long-activity-preview-";
    await journey.type(FIELD, `!echo ${marker.repeat(12)}`);
    const releaseShell = await holdRequest(journey, "thread.prompt");
    await journey.click(SEND);
    await journey.element(ACTIVITY);
    await expectLongActivityHidden(journey, marker);
    await pickFile(journey);
    await expectLongActivityHidden(journey, marker);
    await expectLayout(journey, width);
    await journey.click(REMOVE);
    await journey.gone(ATTACHMENT);
    await releaseShell();
    await journey.gone(ACTIVITY);

    const gate = join(journey.dir, "composer-turn-gate");
    try {
      await journey.call("thread.prompt", { threadId: id, text: `slow ${gate}` });
      await journey.element(`${COMPOSER}[data-busy=true]`);
      await journey.element(`${ACTIVITY} [data-testid=activity-label]`, "Working…");
      expect(
        await journey.session.execute(
          `
          const label = document.querySelector(arguments[0]);
          const text = label.getBoundingClientRect();
          const preview = label.parentElement.getBoundingClientRect();
          return text.width > 0 && text.height > 0 && label.scrollWidth <= label.clientWidth &&
            text.left >= preview.left - 1 && text.right <= preview.right + 1 &&
            text.top >= preview.top - 1 && text.bottom <= preview.bottom + 1;
          `,
          [`${ACTIVITY} [data-testid=activity-label]`],
        ),
      ).toBe(true);
      await expectEmptyPreviewFits(journey);
      await expectLayout(journey, width, true);
      await pickFile(journey);
      await journey.type(FIELD, MULTILINE);
      expect(await journey.session.execute("return document.querySelector(arguments[0]).value;", [FIELD])).toBe(
        MULTILINE_VALUE,
      );
      await expectLayout(journey, width, true);
      await journey.click(REMOVE);
      await journey.gone(ATTACHMENT);
    } finally {
      writeFileSync(gate, "");
    }
    await journey.element("[data-testid=message]", "slow done composer-turn-gate");

    await journey.click("[data-testid=area-button][data-area=threads]");
    await journey.click("[data-testid=add-thread]");
    await journey.element(`${COMPOSER}[data-draft=true]`);
    await expectEmptyPreviewFits(journey);
    await expectLayout(journey, width);
    await pickFile(journey);
    await expectLayout(journey, width);
    await journey.click(REMOVE);
    await journey.gone(ATTACHMENT);
    await pickFile(journey);
    await journey.type(FIELD, MULTILINE);
    expect(await journey.session.execute("return document.querySelector(arguments[0]).value;", [FIELD])).toBe(
      MULTILINE_VALUE,
    );

    const releaseCreate = await holdRequest(journey, "threads.create");
    await journey.click(SEND);
    await journey.element("html[data-held-composer-request='threads.create']");
    await journey.element(`${COMPOSER}[data-draft=true] textarea[readonly]`);
    await journey.element(STATUS, "Starting thread…");
    await journey.screenshot("pending");
    await journey.element(ATTACHMENT);
    await journey.element(`${REMOVE}[aria-label]:disabled`);
    await journey.element(`${COMPOSER} [data-testid=attach-files]:disabled`);
    await journey.element(`${SEND}:disabled`);
    expect(await journey.session.execute("return document.querySelector(arguments[0])?.disabled;", [PICKER])).toBe(
      true,
    );
    await journey.gone(ACTIVITY);
    await expectLayout(journey, width);
    await releaseCreate();
    await journey.gone(`${COMPOSER}[data-draft=true]`);
  } finally {
    cdp.close();
  }
}

// spec: UI-2092, UI-1271, UI-1272
test(
  "320 CSS px: phone composers fit their previews, attachments, and one touch-sized action row",
  () => phoneComposers(320),
  JOURNEY_MS,
);

// spec: UI-2092, UI-1271, UI-1272
test(
  "360 CSS px: phone composers fit their previews, attachments, and one touch-sized action row",
  () => phoneComposers(360),
  JOURNEY_MS,
);

// spec: UI-2092, DMN-2093
test(
  "a zip attached on a phone is kept on the daemon's machine and named to the agent, in a new chat and an open one",
  async () => {
    const j = await start("attach-zip", { folders: ["alpha"] });
    const cdp = await phone(j, 320);
    const name = `${"a-long-archive-name-".repeat(6)}.zip`;
    const chip = `${COMPOSER} [data-testid=attached-file]`;
    const zip = [0x50, 0x4b, 0x03, 0x04, 0x00, 0xff];
    const attach = async () => {
      await j.session.execute(
        `
        const [picker, name, bytes] = arguments;
        const input = document.querySelector(picker);
        const selection = new DataTransfer();
        selection.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/zip' }));
        input.files = selection.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        `,
        [PICKER, name, zip],
      );
      await j.element(chip, name);
    };
    const uploads = join(j.dir, "data", "uploads");
    const keptAt = () => readdirSync(uploads).map((folder) => join(uploads, folder, name));
    try {
      await j.click("[data-testid=area-button][data-area=threads]");
      await j.click("[data-testid=add-thread]");
      await j.element(`${COMPOSER}[data-draft=true]`);
      await attach();
      await expectLayout(j, 320);
      await j.screenshot("attached");
      expect(
        await j.session.execute(
          `
          const chip = document.querySelector(arguments[0]);
          const remove = chip.querySelector('[data-testid=attached-file-remove]').getBoundingClientRect();
          const box = chip.closest('form').getBoundingClientRect();
          return remove.width > 0 && remove.right <= box.right && remove.left >= box.left;
          `,
          [chip],
        ),
      ).toBe(true);
      const [first = ""] = keptAt();
      expect([...readFileSync(first)]).toEqual(zip);
      await j.type(FIELD, "unpack it");
      await j.click(SEND);
      await j.element("[data-testid=message]", `Attached file: ${first}`);
      await j.gone(chip);
      await j.element(`${COMPOSER}[data-busy=false]:not([data-draft=true])`);
      await attach();
      const second = keptAt().find((path) => path !== first) ?? "";
      await j.click(SEND);
      await j.element("[data-testid=message]", `Attached file: ${second}`);
    } finally {
      cdp.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-1732, UI-1733, UI-1738, UI-1739, UI-1740
test(
  "a narrow phone can start, inspect and reopen a managed thread",
  async () => {
    const j = await start("swarm", { folders: ["alpha"] });
    const cdp = await phone(j, 320);
    const panel = ".omfp-swarm";
    const fits = async (target = panel) => {
      expect(
        await j.session.execute(
          `
    const dialog = document.querySelector(arguments[0]);
    return [document.documentElement.scrollWidth <= innerWidth, dialog.scrollWidth <= dialog.clientWidth + 1,
      [...dialog.querySelectorAll("button,input,textarea")].every(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth;
      })];`,
          [target],
        ),
      ).toEqual([true, true, true]);
    };
    try {
      await j.call("threads.create", { workspace: { id: await j.workspaceId("alpha") }, prompt: "hello" });
      await j.click("[data-testid=area-button][data-area=threads]");
      await j.click("[data-testid=add-thread]");
      await j.type(FIELD, "Collect the observations");
      await j.click("[data-testid=area-action][data-action=commands]");
      await j.click("[data-testid=commands-row][data-command='swarm.open']");
      await j.element(panel, "Start a swarm");
      await j.click(".omfp-swarm label", "Full YOLO");
      await j.click(".omfp-swarm label", "Pi · local daemon");
      await j.element(panel, "Coordinator");
      await j.click(".omfp-swarm label", "Set a shared allowance");
      await j.type("[data-testid=swarm-allowance]", "3");
      await j.screenshot("settings");
      await fits();
      await j.click(".omfp-swarm button", "Start swarm");
      await j.element(panel, "Done");
      await j.element(panel, "1 of 3 turns");
      await j.screenshot("activity");
      await fits();
      await j.click(".omfp-swarm button", "Show report");
      await j.element(panel, "Copy report");
      await j.screenshot("report");
      await fits();
      await j.click(".omfp-swarm button", "Hide report");
      await j.click(".omfp-swarm button", "Open thread");
      await j.gone(panel);
      await j.element("[data-testid=message]", "you said Collect the observations");
      await j.gone(FIELD);
      await j.click("[data-testid=swarm-open]");
      await j.element(panel, "Done");
      await j.keys(Keys.escape);
      await j.gone(panel);
      await j.click("[data-testid=header-more]");
      await j.click("[data-testid=handoff-open]");
      await j.click("[data-testid=handoff-target] button");
      await j.click("[role=option]", "Pi · Supervised");
      await j.type(".omfp-handoff textarea", "Check one result");
      await j.screenshot("handoff");
      await fits(".omfp-handoff");
      await j.click("[data-testid=handoff-send]");
      await j.gone(".omfp-handoff");
      await j.element("[data-testid=message]", "Check one result");
      await j.click("[data-testid=header-more]");
      await j.click("[data-testid=fork-lineage]", "Handed off from");
      await j.element("[data-testid=message]", "you said Collect the observations");
    } finally {
      cdp.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-1271, UI-1762
test(
  "a short phone can send with the longest account, profile and node labels",
  async () => {
    const j = await start("phone-labels", { folders: ["atlas"], model: { native: "atlas" } });
    const dir = mkdtempSync(join(j.dir, "profiles-"));
    const profiles = installProfiles(dir, join(j.home, "atlas"));
    const id = "P".repeat(63),
      account = "A".repeat(63),
      node = "N".repeat(63);
    profiles.write([{ ...profiles.claude, id, account }], node);
    copyFileSync(join(dir, "harnesses.json"), join(j.dir, "config", "harnesses.json"));
    const workspaceId = await j.workspaceId("atlas");
    const {
      profiles: [work],
    } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
    if (!work) throw new Error("The daemon did not offer the long profile for this workspace.");
    const thread = await j.call<ThreadSummary>("harnesses.create", {
      workspaceId,
      offer: work.offer,
      access: "full",
      prompt: "Start here",
    });
    await j.click(`[data-thread-id="${thread.id}"][data-testid=thread-row]`);
    await j.element("[data-testid=message]", "started");
    // Match the space left above a software keyboard.
    const screen = await phone(j, 320, { mobile: true, height: 320 });
    try {
      const recipient = "[data-testid=composer-account]";
      await j.element(recipient, node);
      expect(await j.texts(recipient)).toEqual([`${id} · Claude Code ${account} on ${node} Full YOLO`]);
      // Scrolling to the end of the names must leave access visible and the actions usable.
      expect(
        await j.session.execute(
          `
          const box = document.querySelector(arguments[0]), names = box.firstElementChild;
          names.scrollTop=names.scrollHeight;
          const access=box.querySelector("[data-testid=phone-access][data-access=full]").getBoundingClientRect();
          return [innerHeight, names.scrollTop>0 && names.scrollTop + names.clientHeight >= names.scrollHeight - 1,
            access.top>=0 && access.bottom<=innerHeight && access.right<=innerWidth];
      `,
          [recipient],
        ),
      ).toEqual([320, true, true]);
      await j.type(FIELD, "Follow up");
      await expectLayout(j, 320);
      await screen.tap(SEND);
      await j.element("[data-testid=message]", "Follow up");
      await j.until("an answer to the follow-up", "document.querySelectorAll('[data-testid=message]').length===4");
    } finally {
      screen.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-1745, UI-1751, UI-1754, UI-1762, UI-1783
test(
  "320 CSS px: read the account, node, tools and access before sending",
  async () => {
    const j = await start("phone-accounts", { folders: ["alpha"], model: { native: "alpha" } });
    const cdp = await phone(j, 320);
    const fits = async (selector: string) => {
      const clipped = await j.session.execute(
        `const elements = [...document.querySelectorAll(arguments[0])];
         if (!elements.length) return ["no matching element"];
         return elements.filter(el => {
          const box = el.getBoundingClientRect();
          return !box.width || box.left < 0 || box.right > innerWidth
            || el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
        }).map(el => el.className);`,
        [selector],
      );
      expect(clipped).toEqual([]);
    };
    try {
      await j.click("[data-testid=area-button][data-area=threads]");
      await j.click("[data-testid=add-thread]");
      await j.element("[data-testid=model-switcher]", "Select account");
      await fits(".omfp-switcher__name");
      await cdp.tap("[data-testid=model-switcher]:enabled");
      await j.element("[data-testid=model-accounts] [role=option]", "Full YOLO");
      await j.screenshot("choices");
      await cdp.tap("[data-testid=model-accounts] [role=option]", "Work · Claude Code");
      await j.element("[data-testid=model-accounts] [aria-selected=true]", "business on local");
      await j.screenshot("models");
      await closeSwitcher(j);
      await j.element("[data-testid=draft-account]", "business · local · Full YOLO");
      await j.screenshot("selected");
      await fits("[data-testid=draft-account]");
      await expectLayout(j, 320);
      await j.type(FIELD, "First message");
      await j.click(SEND);
      await j.element("[data-testid=message]", "started");
      await fits("[data-testid=composer-account]");
      await j.click("[data-testid=header-more]");
      await j.element("[data-testid=header-more-dialog]", "business · local · Full YOLO");
      await fits("[data-testid=header-more-dialog] [data-testid=harness-account]");
      await j.screenshot("thread");
      await cdp.tap("[data-testid=handoff-open]");
      await j.element("[data-testid=handoff-last]");
      await fits(".omfp-handoff__context button");
      await cdp.tap("[data-testid=handoff-last]");
      await cdp.tap("[data-testid=handoff-target] button:not([disabled])");
      await cdp.tap("[role=option]", "Home · Codex");
      expect(await j.session.execute('return document.querySelector(".omfp-handoff textarea").value')).toBe(
        "You\nFirst message\n\nAssistant\nstarted",
      );
      await j.screenshot("continue");
      await fits(".omfp-handoff .omfp-select__button, [data-testid=handoff-send]");
      await j.keys(Keys.escape);
      await j.gone(".omfp-handoff");
      await j.click("[data-testid=area-button][data-area=threads]");
      await j.click("[data-testid=add-thread]");
      await j.type(FIELD, "Check the result");
      await j.click("[data-testid=area-action][data-action=commands]");
      await j.click("[data-testid=commands-row][data-command='swarm.open']");
      await j.click(".omfp-swarm label", "Full YOLO");
      await j.click(".omfp-swarm label", "Work · Claude Code");
      await j.click(".omfp-swarm label", "Home · Codex");
      await j.click(".omfp-swarm button", "Add task");
      await j.type(".omfp-swarm__task textarea", "Run the checks");
      await j.click(".omfp-swarm__task .omfp-select button");
      await j.click("[role=option]", "Home · Codex");
      await j.gone("[role=option]");
      await j.element(".omfp-swarm__task .omfp-select__value", "Home · Codex · personal · local · Full YOLO");
      await j.screenshot("pins");
      await fits(".omfp-swarm :is(.omfp-select__value,.omfp-select__button)");
      await j.click(".omfp-swarm button", "Start swarm");
      await j.element(".omfp-swarm", "2 of 2 tasks complete");
      await j.screenshot("tasks");
      await fits(".omfp-swarm__recent button");
      await j.click(".omfp-swarm__recent button", "personal");
      await j.element(".omfp-swarm__task", "Home · Codex · personal · local");
    } finally {
      cdp.close();
    }
  },
  JOURNEY_MS,
);
