/** L1: what a window opens on, from its address bar (`omfp desktop --thread/--workspace/--view/--prompt`). */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { viewAppMode, viewAppPath } from "../../index-html.ts";
import { appPath, appRoute, findWorkspace, takeLaunch } from "../../src/vm/launch.ts";
import { workspace } from "../support/fixtures.ts";

function pages() {
  const replaced: string[] = [];
  const page = (hash: string) => ({
    location: { hash, pathname: "/", search: "?x=1" },
    history: {
      replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => replaced.push(String(url)),
    },
  });
  return { replaced, page };
}

describe("launch", () => {
  // spec: UI-218
  test("`thread=<id>` selects a thread once: it is read and removed from the address bar", () => {
    const { replaced, page } = pages();
    expect(takeLaunch(page("#local=1&thread=t1"))).toEqual({ thread: "t1" });
    expect(replaced).toEqual(["/?x=1#local=1"]);
    expect(takeLaunch(page("#thread=a%26b%3Dc"))).toEqual({ thread: "a&b=c" });
    expect(replaced[1]).toBe("/?x=1");
    // Nothing to take: the address stays.
    expect(takeLaunch(page("#local=1"))).toBeUndefined();
    expect(takeLaunch(page("#threads=t1"))).toBeUndefined();
    expect(replaced).toHaveLength(2);
    // Empty or malformed: removed, nothing selected.
    expect(takeLaunch(page("#thread="))).toEqual({});
    expect(takeLaunch(page("#thread=%E0%A4%A"))).toEqual({});
    expect(replaced).toHaveLength(4);
  });

  // spec: UI-214
  test("`workspace`, `view` and `prompt` are read once; the prompt keeps its spaces and lines", () => {
    const { replaced, page } = pages();
    expect(
      takeLaunch(page("#local=1&workspace=Home&view=web&prompt=S%C3%AC%2C%20due%0Arighe%20%26%20pi%C3%B9%20")),
    ).toEqual({ workspace: "Home", view: "web", prompt: "Sì, due\nrighe & più " });
    expect(replaced).toEqual(["/?x=1#local=1"]);
    expect(takeLaunch(page("#workspace=%20&view=%20web%20&prompt=%20%0A"))).toEqual({ view: "web" });
  });

  // spec: UI-214
  test("a workspace is found by id, name, name in any case when only one matches, or folder", () => {
    const home = { ...workspace("w1"), name: "Home", path: "/srv/home" };
    const other = { ...workspace("w2"), name: "home2", path: "/srv/other" };
    const all = [home, other];
    expect(findWorkspace(all, "w2")?.id).toBe("w2");
    expect(findWorkspace(all, "Home")?.id).toBe("w1");
    expect(findWorkspace(all, "home")?.id).toBe("w1");
    expect(findWorkspace(all, "/srv/other/")?.id).toBe("w2");
    expect(findWorkspace(all, "nope")).toBeUndefined();
    // An exact name wins over one differing in case; two in another case are ambiguous.
    const twins = [home, { ...workspace("w3"), name: "HOME" }];
    expect(findWorkspace(twins, "HOME")?.id).toBe("w3");
    expect(findWorkspace(twins, "home")).toBeUndefined();
  });
});

describe("a view's app", () => {
  // spec: UI-1008
  test("`/app/<workspace>/<view>` names a workspace and its view, its segments percent-encoded", () => {
    expect(appRoute("/app/Home/messaggi")).toEqual({ workspace: "Home", view: "messaggi" });
    expect(appRoute("/app/Home/messaggi/")).toEqual({ workspace: "Home", view: "messaggi" });
    expect(appRoute("/app/%2Fsrv%2Fhome/my%20view")).toEqual({ workspace: "/srv/home", view: "my view" });
    // Anything else is no app: the window opens as usual.
    for (const path of ["/", "/app", "/app/Home", "/app/Home/", "/app//v", "/app/Home/v/x", "/app/%E0/v", "/kit"]) {
      expect(appRoute(path)).toBeUndefined();
    }
  });

  // spec: UI-1010
  test("the path of a view's app reads back as its route, the title as the app's name", () => {
    const path = appPath({ workspace: "w 1/a", view: "chat & co" }, "Chat & co");
    expect(path).toBe("/app/w%201%2Fa/chat%20%26%20co?name=Chat+%26+co");
    const url = new URL(path, "https://omfp.example");
    expect([appRoute(url.pathname), url.searchParams.get("name")]).toEqual([
      { workspace: "w 1/a", view: "chat & co" },
      "Chat & co",
    ]);
  });

  // spec: UI-1021
  test("`?full=1` makes a full app, and its path reads back as one", () => {
    expect(appRoute("/app/Home/web", "?standalone=1&full=1")).toEqual({
      workspace: "Home",
      view: "web",
      standalone: true,
    });
    expect(appPath({ workspace: "w1", view: "web", standalone: true }, "Web")).toBe(
      "/app/w1/web?name=Web&standalone=1",
    );
    expect(appRoute("/app/Home/web", "?name=Web&full=1")).toEqual({ workspace: "Home", view: "web", full: true });
    // Any other value, or none, is the view's plain app.
    for (const search of ["", "?full=0", "?full", "?name=full"]) {
      expect(appRoute("/app/Home/web", search)).toEqual({ workspace: "Home", view: "web" });
    }
    const path = appPath({ workspace: "w1", view: "web", full: true }, "Web");
    expect(path).toBe("/app/w1/web?name=Web&full=1");
    const url = new URL(path, "https://omfp.example");
    expect(appRoute(url.pathname, url.search)).toEqual({ workspace: "w1", view: "web", full: true });
  });

  // spec: UI-1008, UI-1021, UI-1703
  test("the address an Android app of a view opens reads as the view it was built for", () => {
    // The cases of the Android app's own tests (`android/core`, `ViewAppTest`): what it builds, this page must read.
    const cases: {
      workspace: string;
      view: string;
      title: string;
      mode: "plain" | "full" | "standalone";
      path: string;
    }[] = JSON.parse(
      readFileSync(
        new URL(
          "../../../../../android/core/src/test/resources/tech/okashi/omfp/core/view-app-addresses.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(cases.length).toBeGreaterThanOrEqual(7);
    for (const { workspace, view, title, mode, path } of cases) {
      const url = new URL(path, "https://omfp.example");
      // A browser leaves it as written: nothing in it is a step between folders, or a fragment.
      expect(`${url.pathname}${url.search}${url.hash}`).toBe(path);
      expect(appRoute(url.pathname, url.search)).toEqual(
        mode === "plain" ? { workspace, view } : { workspace, view, [mode]: true },
      );
      expect(url.searchParams.get("name")).toBe(title);
      // The daemon serves omfp's page there, and names the app's manifest after the view.
      expect(viewAppPath(url.pathname)).toEqual({ path: url.pathname, view, manifest: false });
      expect(viewAppMode(url.searchParams)).toBe(mode);
    }
  });
});
