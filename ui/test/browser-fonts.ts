/** Give the test file's Chromium processes the same dev-shell fonts as WebDriver (TST-075).
 * A purged Linux runner has no fonts, which crashes the renderer even on a loopback form.
 */
import { afterAll, beforeAll } from "bun:test";

export function withBrowserFonts(): void {
  const fonts = process.env.OMFP_E2E_FONTCONFIG_FILE;
  if (fonts === undefined) return;
  const saved = process.env.FONTCONFIG_FILE;
  beforeAll(() => {
    process.env.FONTCONFIG_FILE = fonts;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.FONTCONFIG_FILE;
    else process.env.FONTCONFIG_FILE = saved;
  });
}
