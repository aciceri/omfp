import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { indexHtml } from "../index-html.ts";
import { Site } from "../src/site.tsx";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.colorScheme;
});

describe("project website", () => {
  test("the color-scheme control switches the complete page between dark and light", () => {
    render(<Site />);

    const toggle = screen.getByRole("button", { name: "Switch color scheme" });
    expect(document.documentElement.dataset.colorScheme).toBe("dark");

    fireEvent.click(toggle);
    expect(document.documentElement.dataset.colorScheme).toBe("light");

    fireEvent.click(toggle);
    expect(document.documentElement.dataset.colorScheme).toBe("dark");
  });

  test("the hero links to installation and the demo before the showcase", () => {
    render(<Site />);

    const main = screen.getByRole("main");
    const hero = screen.getByRole("region", { name: "A workspace your agents can reshape." });
    const install = within(hero).getByRole("link", { name: "Install omfp" });
    const demo = within(hero).getByRole("link", { name: "Watch the demo" });
    expect(main.firstElementChild === hero).toBe(true);
    expect(hero.nextElementSibling?.id).toBe("showcase");
    expect(install.getAttribute("href")).toBe("./docs/humans/install/");
    expect(demo.getAttribute("href")).toBe("https://github.com/aciceri/omfp/blob/master/README.md#demo");
  });

  test("the showcase starts with the pull request review and can step through its views", () => {
    render(<Site />);

    const stage = screen.getByTestId("showcase-stage");
    expect(stage.dataset.slide).toBe("0");
    expect(screen.getByRole("heading", { name: "Review a pull request" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Next workspace" }));
    expect(stage.dataset.slide).toBe("1");
    expect(screen.getByRole("heading", { name: "Fix an issue" })).toBeDefined();
  });

  test("the generated page loads Cloudflare Web Analytics without blocking rendering", () => {
    const generated = new DOMParser().parseFromString(indexHtml({ script: "site.js", styles: [] }), "text/html");

    const beacon = generated.querySelector<HTMLScriptElement>(
      'script[src="https://static.cloudflareinsights.com/beacon.min.js"]',
    );
    expect(beacon?.type).toBe("module");
    expect(beacon?.dataset.cfBeacon).toBe('{"token":"858ce277aa6745cbad85e070f37125ae"}');
  });
});
