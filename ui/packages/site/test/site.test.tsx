import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  test("the carousel of real captures leads the page and steps through its views", () => {
    const { container } = render(<Site />);

    const sections = [...container.querySelectorAll("main > section")];
    expect(sections[0]?.id).toBe("showcase");

    const stage = screen.getByTestId("showcase-stage");
    expect(stage.dataset.slide).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Next workspace" }));
    expect(stage.dataset.slide).toBe("1");
    expect(screen.getByRole("heading", { name: "A browser the agent can drive" }).tagName).toBe("H2");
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
