// The first run's login (UI-500, DMN-1714): a daemon with no model shows the welcome; logging in to a fake OAuth
// provider through the login picker (the code pasted in the window) makes a model usable and the welcome goes.
// On phones the account picker stays put as Pi model discovery completes (UI-1766).

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { fauxProvider, type OAuthAuth, type Provider } from "@earendil-works/pi-ai";
import { extraProviders } from "../../daemon/src/pi/models.ts";
import type { Journey } from "../src/journey.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const oauth: OAuthAuth = {
  name: "Fake (OAuth)",
  async login(interaction) {
    interaction.notify({ type: "progress", message: "Waiting for the code" });
    const code = await interaction.prompt({ type: "manual_code", message: "Paste the code", placeholder: "code" });
    return { type: "oauth", access: `access-${code}`, refresh: "refresh", expires: Date.now() + 3_600_000 };
  },
  async refresh(credential) {
    return credential;
  },
  async toAuth(credential) {
    return { apiKey: credential.access };
  },
};

const faux = fauxProvider({ provider: "fake-oauth", models: [{ id: "fake-1", name: "Fake 1" }] });
/** Its model is usable only after a login. */
const fake: Provider = Object.assign(Object.create(faux.provider) as Provider, { auth: { oauth } });

beforeAll(() => {
  extraProviders.add(fake);
});

afterAll(() => {
  extraProviders.delete(fake);
});

/** Check the final layout at the user's font size, before scrolling to another row. */
async function checkPicker(journey: Journey) {
  await journey.element("[data-testid=login-provider]", "Fake (OAuth)");
  const visible = await journey.session.executeAsync(`
    const done = arguments[arguments.length - 1];
    const dialog = document.querySelector("[data-testid=login-picker]");
    const heading = dialog.querySelector(".omfp-dialog__title");
    const scope = dialog.querySelector(".omfp-login__scope");
    const list = dialog.querySelector("[data-testid=login-providers]");
    const cancel = dialog.querySelector("[data-testid=login-picker-cancel]");
    const opening = [dialog, dialog.closest(".omfp-modal-overlay")].flatMap(el => el.getAnimations());
    Promise.allSettled([document.fonts.ready, ...opening.map(a => a.finished)]).then(() => requestAnimationFrame(() => {
      const fits = el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 &&
          r.bottom <= innerHeight && r.right <= innerWidth;
      };
      done([heading.textContent, scope.textContent.includes("agy acp"), list.contains(document.activeElement),
        [heading, scope, list, cancel].every(fits),
        list.clientHeight >= list.querySelector("[data-testid=login-provider]").offsetHeight]);
    }));
  `);
  expect(visible).toEqual(["Log in to a Pi provider", true, true, true, true]);
}

// spec: UI-382, UI-1764, UI-1765
test(
  "a short phone shows the Pi sign-in scope, a provider row and Cancel together",
  async () => {
    const journey = await start("phone-login", { folders: ["alpha"], model: false });
    const screen = await phone(journey, 320, { mobile: true, height: 320 });
    try {
      await journey.element("[data-testid=welcome-why]", "without a Pi login");
      await screen.tap("[data-testid=welcome-login]");
      await checkPicker(journey);
      await screen.tap("[data-testid=login-picker-cancel]");
      await journey.gone("[data-testid=login-picker]");
    } finally {
      screen.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-1763, UI-1766
test(
  "Pi model discovery does not move the account picker under a finger",
  async () => {
    const j = await start("phone-draft-login", { folders: ["atlas"], model: false });
    const screen = await phone(j, 320, { mobile: true, height: 640 });
    try {
      await j.click("[data-testid=area-button][data-area=threads]");
      // Capture the first layout in the browser. A WebDriver round trip can miss the pending state.
      const picker = "[data-testid=model-switcher]";
      await j.session.execute(
        `
        const selector = arguments[0];
        const observer = new MutationObserver(() => {
          const button = document.querySelector(selector);
          if (!button) return;
          observer.disconnect();
          const {x, y, width, height} = button.getBoundingClientRect();
          window.firstPickerPoint = [x + width / 2, y + height / 2];
        });
        observer.observe(document.body, {subtree:true, childList:true});
      `,
        [picker],
      );
      await j.click("[data-testid=add-thread]");
      await j.element("[data-testid=models-login]", "Pi login");
      expect(
        await j.session.execute(
          `
        const button = document.querySelector(arguments[0]);
        return button.contains(document.elementFromPoint(...window.firstPickerPoint));
      `,
          [picker],
        ),
      ).toBe(true);
      await screen.tap(picker);
      await j.element("[data-testid=model-accounts] [role=option]", "Provider logins in omfp");
      expect(await j.texts("[data-testid=login-picker]")).toEqual([]);
    } finally {
      screen.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-500, UI-501, UI-1764
test(
  "the welcome's login runs a provider's flow in the window and goes once a model is usable",
  async () => {
    const journey = await start("login", { folders: ["alpha"], model: false });
    await journey.click("[data-testid=welcome] [data-testid=welcome-login]");
    await checkPicker(journey);
    await journey.click("[data-testid=login-picker] [data-testid=login-provider]", "Fake (OAuth)");
    await journey.type("[data-testid=login-input]", "42", { enter: true });
    await journey.gone("[data-testid=welcome]");
    await journey.screenshot("logged-in");
  },
  JOURNEY_MS,
);
