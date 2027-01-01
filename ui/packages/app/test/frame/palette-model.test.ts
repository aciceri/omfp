/** UI-1775, UI-1777. Ranking and narrowing the actual command, thread and view menu. */
import { expect, test } from "bun:test";
import { grouped } from "../../src/frame/commands-sheet.ts";
import { buildChoices, filterChoices, parsePaletteQuery } from "../../src/frame/palette-model.ts";
import { CommandRegistry } from "../../src/sdk/commands.ts";
import { thread, workspace } from "../support/fixtures.ts";

function choices() {
  const registry = new CommandRegistry();
  for (const [id, title, aliases] of [
    ["thread.access", "Access and account", ["access"]],
    ["thread.new", "New thread", ["new"]],
    ["window.theme", "Choose theme (:theme <name>)", ["theme"]],
    ["swarm.open", "Open swarms and recent runs", ["swarm"]],
    ["window.drawer", "Review appearance", []],
    ["thread.next", "Next thread", []],
  ] as const)
    registry.register({ id, title, aliases, run: () => {} });
  registry.register({ id: "unavailable", title: "Unreachable", enabled: () => false, run: () => {} });
  registry.register({
    id: "window.drawer",
    title: "Review details",
    description: "Inspect a graph",
    scope: "details",
    run: () => {},
  });
  registry.register({ id: "private", title: "Not present", scope: "other", run: () => {} });
  registry.installPalette([
    {
      id: "dim",
      title: "Night shift",
      pinned: true,
      keywords: ["evening"],
      command: "window.theme",
      args: ["Catppuccin dark"],
    },
  ]);
  return buildChoices({
    commands: registry.list(),
    scopes: ["details"],
    bindings: [{ command: "thread.new", mode: "normal", keys: "Ctrl-Shift-n" }],
    threads: [thread("a", "New work", "w"), thread("b", "Résumé", "w"), thread("c", "Archive", "w", { archivedAt: 1 })],
    workspaces: new Map([["w", { ...workspace("w"), name: "Maple" }]]),
    views: [{ id: "work", title: "Development" }],
    recent: ["thread.new"],
    phone: false,
  });
}

// spec: UI-1775
test("search prioritizes canonical names, supports phrases, scopes, keys, topics, diacritics and modal filters", () => {
  const items = choices();
  const find = (text: string) => filterChoices(items, parsePaletteQuery(text, "all"), new Map()).map((x) => x.id);
  expect(find("").slice(0, 2)).toEqual(["quick.dim", "thread.new"]);
  expect(find("access")[0]).toBe("thread.access");
  expect(find("full yolo")[0]).toBe("thread.access");
  expect(find("yolo swarm")[0]).toBe("swarm.open");
  expect(find("ctrl shift n")[0]).toBe("thread.new");
  expect(find("Ctrl+Shift+N")[0]).toBe("thread.new");
  expect(find("nwt hrd")).toContain("thread.new");
  expect(find('inspect "a graph"')).toEqual(["window.drawer"]);
  expect(find("unreachable")).toEqual([]);
  expect(find("not present")).toEqual([]);
  expect(find("appearance")).not.toContain("window.drawer");
  expect(find("colour scheme")[0]).toBe("window.theme");
  expect(items.find((i) => i.id === "window.theme")?.title).toBe("Change colour scheme or theme");
  expect(find("evening")).toEqual(["quick.dim"]);
  expect(items.find((c) => c.id === "quick.dim")?.detail).toContain('window.theme "Catppuccin dark"');
  expect(find("new")[0]).toBe("thread.new");
  expect(find("new")).toContain("a");
  expect(find(">new")).not.toContain("a");
  expect(find("@maple resume")).toEqual(["b"]);
  expect(find("#dev")).toEqual([]);
  expect(find(":theme")[0]).toBe("window.theme");
  expect(find('"new thread"')).toEqual(["thread.new"]);
  expect(find('"nw th"')).toEqual([]);
  expect(find("@archive")).toEqual([]);
  expect(find("dev")).toContain("work");
  expect(filterChoices(items, parsePaletteQuery("", "archive"), new Map()).map((c) => c.id)).toEqual(["c"]);
});

// spec: UI-2081
test("only a search that starts with # finds threads by tag, archived ones included", () => {
  const threads = [
    thread("a", "Cart", "w", { tags: ["favourite", "work"] }),
    thread("b", "Budget", "w", { tags: ["favourite"] }),
    thread("c", "Old plan", "w", { tags: ["work"], archivedAt: 1 }),
    thread("d", "Favourite recipes", "w"),
  ];
  const items = buildChoices({
    commands: [],
    scopes: [],
    bindings: [],
    threads,
    workspaces: new Map([["w", { ...workspace("w"), name: "Maple" }]]),
    views: [{ id: "favourite", title: "Favourite view" }],
    recent: [],
    phone: false,
  });
  const search = (text: string, snippets = new Map<string, string>()) =>
    filterChoices(items, parsePaletteQuery(text, "all"), snippets);
  const find = (text: string, snippets?: Map<string, string>) =>
    search(text, snippets)
      .map((item) => item.id)
      .sort();
  expect(find("favourite")).toEqual(["d", "favourite"]);
  expect(find("work")).toEqual([]);
  expect(find("@work")).toEqual([]);
  expect(find("cart #work")).toEqual([]);
  expect(find("#favourite")).toEqual(["a", "b"]);
  expect(find("#FAV")).toEqual(["a", "b"]);
  expect(find("#fav #work")).toEqual(["a"]);
  expect(find("#fav budget")).toEqual(["b"]);
  expect(find("#fav bdgt")).toEqual(["b"]);
  expect(find("#work")).toEqual(["a", "c"]);
  expect(find("#")).toEqual(["a", "b", "c"]);
  expect(find("#none")).toEqual([]);
  const similar = buildChoices({
    commands: [],
    scopes: [],
    bindings: [],
    threads: [
      thread("newer", "Fair", "w", { tags: ["workshop"], updatedAt: 2 }),
      thread("older", "Tax", "w", { tags: ["work"], updatedAt: 1 }),
    ],
    workspaces: new Map(),
    views: [],
    recent: [],
    phone: false,
  });
  const ranked = (text: string) => filterChoices(similar, parsePaletteQuery(text, "all"), new Map()).map((i) => i.id);
  expect(ranked("#work")).toEqual(["older", "newer"]);
  expect(ranked("#wor")).toEqual(["newer", "older"]);
  // The words beside the tags also search the conversations, and only those of tagged threads.
  expect(parsePaletteQuery("#fav rounding error", "all").words).toBe("rounding error");
  expect(parsePaletteQuery("#fav", "all").words).toBe("");
  const said = new Map([
    ["a", "a rounding error"],
    ["d", "a rounding error"],
  ]);
  expect(find("#fav rounding", said)).toEqual(["a"]);
  expect(search("#fav #work")[0]?.detail).toBe("Maple · #favourite #work");
  const query = parsePaletteQuery("#", "all");
  expect(grouped(filterChoices(items, query, new Map()), true, query).map((group) => group.title)).toEqual([
    "Tagged threads",
  ]);
});

// spec: UI-1787
test("quick actions prioritize swarms and access without duplicating exact pins or hiding parameterized commands", () => {
  const registry = new CommandRegistry();
  for (const id of ["thread.archive", "thread.access", "swarm.open", "window.theme"])
    registry.register({ id, title: id, run: () => {} });
  const home = (phone: boolean) => {
    const items = buildChoices({
      commands: registry.list(),
      scopes: [],
      bindings: [],
      threads: [],
      workspaces: new Map(),
      views: [],
      recent: [],
      phone,
    });
    const q = parsePaletteQuery("", "all");
    return grouped(filterChoices(items, q, new Map()), phone, q);
  };
  for (const phone of [true, false]) {
    const [first] = home(phone);
    expect(first?.key).toBe("suggested");
    expect(first?.rows.map((r) => r.id)).toEqual(["swarm.open", "thread.access", "window.theme"]);
    expect(first?.rows[1]?.title).toContain("Full YOLO");
    expect(first?.rows[1]?.title).toContain("Supervised");
  }
  registry.installPalette([
    { id: "crew", title: "Review swarms", command: "swarm.open", pinned: true },
    { id: "night", title: "Dark", command: "window.theme", args: ["dark"], pinned: true },
  ]);
  for (const phone of [true, false]) {
    const groups = home(phone);
    expect(groups[0]?.key).toBe("pinned");
    expect(groups[1]?.key).toBe("suggested");
    expect(groups[1]?.rows.map((r) => r.id)).toEqual(["thread.access", "window.theme"]);
    expect(groups.flatMap((g) => g.rows).map((r) => r.id)).toContain("swarm.open");
  }
});

// spec: UI-1775
test("the innermost matching command owns its displayed name, args and dispatch", () => {
  const registry = new CommandRegistry();
  const calls: string[] = [];
  registry.register({
    id: "item.open",
    title: "Global",
    aliases: ["open"],
    run: () => {
      calls.push("wrong");
    },
  });
  registry.register({
    id: "item.open",
    scope: "local",
    title: "Selected",
    args: () => ["item"],
    run: () => {
      calls.push("right");
    },
  });
  const scopes = ["local"];
  const items = buildChoices({
    commands: registry.list(),
    scopes,
    phone: true,
    threads: [],
    workspaces: new Map(),
    views: [],
    recent: [],
    bindings: [],
  });
  const row = items[0];
  if (row?.kind !== "command") throw new Error("Missing local command");
  expect([items.length, row.name, row.title, row.takesArgs]).toEqual([1, "item.open", "Selected", true]);
  expect(registry.run(row.name, ["item"], scopes)).toBe(true);
  expect(calls).toEqual(["right"]);
});

// spec: UI-1775, UI-1777
test("the home page stays short even with thousands of chats and @ can still find the oldest one", () => {
  const index = buildChoices({
    commands: [],
    scopes: [],
    bindings: [],
    workspaces: new Map(),
    views: [],
    recent: [],
    phone: true,
    threads: Array.from({ length: 2000 }, (_, i) => thread(String(i), `Note ${i}`, "w", { updatedAt: i })),
  });
  const find = (text: string) => filterChoices(index, parsePaletteQuery(text, "all"), new Map()).map((i) => i.id);
  expect(find("")).toEqual(["1999", "1998", "1997", "1996", "1995"]);
  expect(find("@")).toHaveLength(2000);
  expect(find('@ "Note 0"')).toEqual(["0"]);
});

// spec: UI-1775, UI-1777
test("conversation results only decorate known threads and cannot escape the current filter", () => {
  const items = choices();
  const snippets = new Map([
    ["a", "the message"],
    ["missing", "message"],
    ["c", "closed thread"],
  ]);
  const q = parsePaletteQuery('@ "the message"', "all");
  expect(q.search).toBe("the message");
  const hits = filterChoices(items, q, snippets);
  expect(hits.map((c) => [c.kind, c.id, c.detail])).toEqual([["thread", "a", "the message"]]);
  expect(filterChoices(items, parsePaletteQuery(">outside", "all"), snippets)).toEqual([]);
  expect(items.find((i) => i.id === "a")?.detail).toBe("Maple");
  expect(Object.isFrozen(items) && items.every(Object.isFrozen)).toBe(true);
  expect(parsePaletteQuery(" > ", "all").search).toBe("");
  expect(parsePaletteQuery("a".repeat(9000), "all").search.length).toBeLessThanOrEqual(256);
});
// spec: UI-2158
test("active threads stay strictly ordered by recency without archived chats crowding them out, and harness/folder metadata stays searchable", () => {
  const index = buildChoices({
    commands: [],
    scopes: [],
    bindings: [],
    workspaces: new Map([
      ["w1", { name: "Maple", folders: [{ name: "payments-api" }] }],
      ["w2", { name: "Birch", folders: [{ name: "mobile-shell" }] }],
    ]),
    views: [],
    recent: [],
    phone: false,
    threads: [
      // Ten newer archived threads must not displace the 5 recent active chats on All.
      ...Array.from({ length: 10 }, (_, i) =>
        thread(`arch-${i}`, `Archived ${i}`, "w1", { updatedAt: 10_000 + i, archivedAt: 10_000 + i }),
      ),
      thread("t-old", "Old chat", "w1", {
        updatedAt: 100,
        harness: {
          id: "Studio",
          kind: "codex",
          node: "Mac",
          account: "work-acct",
          checksLogin: false,
          access: "full",
          tools: "omfp",
        },
      }),
      thread("t-mid", "Middle chat", "w2", { updatedAt: 200 }),
      thread("t-new", "Newest chat", "w1", { updatedAt: 300 }),
      ...Array.from({ length: 6 }, (_, i) => thread(`t-extra-${i}`, `Extra ${i}`, "w1", { updatedAt: 10 + i })),
    ],
  });

  // Home shelf shows top 5 active threads newest-first, never crowded out by newer archived threads.
  const home = filterChoices(index, parsePaletteQuery("", "all"), new Map());
  expect(home.map((c) => c.id)).toEqual(["t-new", "t-mid", "t-old", "t-extra-5", "t-extra-4"]);

  // Harness kind, account, and workspace folders are searchable.
  expect(filterChoices(index, parsePaletteQuery("@codex", "all"), new Map()).map((c) => c.id)).toEqual(["t-old"]);
  expect(filterChoices(index, parsePaletteQuery("@work-acct", "all"), new Map()).map((c) => c.id)).toEqual(["t-old"]);
  expect(filterChoices(index, parsePaletteQuery("@mobile-shell", "all"), new Map()).map((c) => c.id)).toEqual([
    "t-mid",
  ]);

  // Conversation hits stay ordered strictly by updatedAt descending even past the top 5 and keep workspace + updatedAt.
  const snippets = new Map([
    ["t-extra-0", "matched needle oldest"],
    ["t-extra-3", "matched needle middle"],
    ["t-extra-5", "matched needle newest"],
  ]);
  const hits = filterChoices(index, parsePaletteQuery("@needle", "all"), snippets);
  expect(hits.map((c) => c.id)).toEqual(["t-extra-5", "t-extra-3", "t-extra-0"]);
  const first = hits[0];
  expect(first?.kind).toBe("thread");
  if (first?.kind === "thread") {
    expect([first.workspace, first.detail, first.matchedConversation, first.updatedAt]).toEqual([
      "Maple",
      "matched needle newest",
      true,
      15,
    ]);
  }
});

// spec: UI-2195
test("workspaces are searchable by name, folder and workspace keywords, ranked by latest active chat, and stay off the empty All home", () => {
  const registry = new CommandRegistry();
  registry.register({ id: "workspace.new", title: "New workspace", aliases: ["workspace"], run: () => {} });
  registry.register({ id: "overlay.history", title: "Workspace changes", aliases: ["changes"], run: () => {} });
  const items = buildChoices({
    commands: registry.list(),
    scopes: [],
    bindings: [],
    workspaces: new Map([
      ["w-empty", { name: "empty-lab", position: 1, folders: [{ name: "sandbox" }] }],
      ["w-maple", { name: "Maple", position: 2, folders: [{ name: "payments-api" }] }],
      ["w-ux", { name: "omfp-ux", position: 0, folders: [{ name: "mobile-shell" }] }],
      ["w-ro", { name: "ReadOnlyOnly", position: 3 }],
    ]),
    threads: [
      thread("t-maple-old", "Older maple chat", "w-maple", { updatedAt: 100 }),
      thread("t-maple-new", "Latest maple chat", "w-maple", { updatedAt: 400 }),
      thread("t-maple-arch", "Archived maple chat", "w-maple", { updatedAt: 900, archivedAt: 900 }),
      thread("t-maple-eph", "Silent helper", "w-maple", { updatedAt: 950, ephemeral: true }),
      thread("t-maple-ro", "Subagent worker", "w-maple", {
        updatedAt: 980,
        readOnly: true,
        parentThreadId: "t-maple-new",
      }),
      thread("t-ux-only", "Palette polish", "w-ux", { updatedAt: 250 }),
      thread("t-empty-arch", "Old archived", "w-empty", { updatedAt: 1000, archivedAt: 1000 }),
      thread("t-ro-only", "Readonly chat", "w-ro", { updatedAt: 50, readOnly: true }),
    ],
    views: [],
    recent: [],
    phone: false,
  });

  const find = (text: string, shelf: "all" | "workspaces" = "all") =>
    filterChoices(items, parsePaletteQuery(text, shelf), new Map());

  // Empty All home page does not include workspace items.
  expect(find("").some((c) => c.kind === "workspace")).toBe(false);

  // Workspaces shelf lists every workspace ordered by latest active chat recency, then position.
  const allWorkspaces = find("", "workspaces");
  expect(allWorkspaces.map((c) => [c.kind, c.id])).toEqual([
    ["workspace", "w-maple"],
    ["workspace", "w-ux"],
    ["workspace", "w-ro"],
    ["workspace", "w-empty"],
  ]);
  const maple = allWorkspaces[0];
  expect(maple?.kind).toBe("workspace");
  if (maple?.kind === "workspace") {
    expect([maple.latestThreadId, maple.latestTitle, maple.detail, maple.updatedAt]).toEqual([
      "t-maple-new",
      "Latest maple chat",
      "Workspace · Latest maple chat",
      400,
    ]);
  }
  const ro = allWorkspaces[2];
  if (ro?.kind === "workspace") {
    expect([ro.latestThreadId, ro.detail]).toEqual(["t-ro-only", "Workspace · Readonly chat"]);
  }
  const empty = allWorkspaces[3];
  if (empty?.kind === "workspace") {
    expect([empty.latestThreadId, empty.detail, empty.updatedAt]).toEqual([undefined, "Workspace · New chat", 0]);
  }

  // Searching a workspace name in All ranks the workspace above threads in that workspace.
  const mapleHits = find("maple");
  expect([mapleHits[0]?.kind, mapleHits[0]?.id]).toEqual(["workspace", "w-maple"]);
  expect(mapleHits.some((c) => c.kind === "thread" && c.id === "t-maple-new")).toBe(true);

  // Hyphenated workspace names match space-separated queries too, and empty workspaces stay findable.
  expect([find("omfp ux")[0]?.kind, find("omfp ux")[0]?.id]).toEqual(["workspace", "w-ux"]);
  expect([find("empty-lab")[0]?.kind, find("empty-lab")[0]?.id]).toEqual(["workspace", "w-empty"]);
  expect(find("sandbox").map((c) => [c.kind, c.id])).toEqual([["workspace", "w-empty"]]);

  // Workspace keywords find workspaces alongside commands without hijacking "workspace changes" or "work".
  const wsAll = find("workspace");
  expect(wsAll.some((c) => c.kind === "command" && c.id === "workspace.new")).toBe(true);
  expect(wsAll.filter((c) => c.kind === "workspace").map((c) => c.id)).toEqual(["w-maple", "w-ux", "w-ro", "w-empty"]);
  expect(find("workspaces").map((c) => [c.kind, c.id])).toEqual([
    ["workspace", "w-maple"],
    ["workspace", "w-ux"],
    ["workspace", "w-ro"],
    ["workspace", "w-empty"],
  ]);
  expect(find("workspace maple").map((c) => [c.kind, c.id])).toEqual([["workspace", "w-maple"]]);
  expect(find("ws omfp").map((c) => [c.kind, c.id])).toEqual([["workspace", "w-ux"]]);
  expect([find("workspace changes")[0]?.kind, find("workspace changes")[0]?.id]).toEqual([
    "command",
    "overlay.history",
  ]);
  expect(find("work").some((c) => c.kind === "workspace")).toBe(false);

  // Phone grouping keeps workspace recency order under the Workspaces heading.
  const q = parsePaletteQuery("", "workspaces");
  const phoneGroups = grouped(filterChoices(items, q, new Map()), true, q);
  expect(phoneGroups.map((g) => [g.title, g.rows.map((r) => r.id)])).toEqual([
    ["Workspaces", ["w-maple", "w-ux", "w-ro", "w-empty"]],
  ]);
});
