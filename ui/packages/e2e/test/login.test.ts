// The first run's login (UI-500, DMN-1714): a daemon with no model shows the welcome; logging in to a fake OAuth
// provider through the login picker (the code pasted in the window) makes a model usable and the welcome goes.

import { afterAll, afterEach, beforeAll, test } from "bun:test";
import { fauxProvider, type OAuthAuth, type Provider } from "@earendil-works/pi-ai";
import { extraProviders } from "../../daemon/src/pi/models.ts";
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

test(
  "the welcome's login runs a provider's flow in the window and goes once a model is usable",
  async () => {
    const journey = await start("login", { folders: ["alpha"], model: false });
    await journey.click("[data-testid=welcome] [data-testid=welcome-login]");
    await journey.click("[data-testid=login-picker] [data-testid=login-provider]", "Fake (OAuth)");
    await journey.type("[data-testid=login-input]", "42", { enter: true });
    await journey.gone("[data-testid=welcome]");
    await journey.screenshot("logged-in");
  },
  JOURNEY_MS,
);
