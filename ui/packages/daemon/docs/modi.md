# Modi

A modus is a way of working, such as DevOps or FinOps: its own views (dashboards) and keys over whatever workspace the
window shows. It is no wall: the threads, files, agents and data are the same in every modus, so one session can serve
two of them. Each window is in its own modus, so the user's phone and computer can differ.

Declare them in the **user's** init file (`~/.config/omfp/init.ts`), or in a plugin it loads:

```ts
ctx.widgets.define("spend", "./widgets/spend.tsx");   // a widget of the user's, usable in every workspace
ctx.modi.define("finops", {
  title: "FinOps",
  description: "Costs, usage and what runs on a schedule",
  views: {
    overview: { title: "Overview", layout: ["row", { sizes: [2, 1] }, ["tabs", { id: "main" }, "omfp:chat"], "omfp:spend"] },
    schedule: { title: "Schedule", layout: "omfp:jobs" },
  },
  keys: [{ keys: "g s", command: "view.switch", args: ["finops:schedule"] }],
});
```

- `views` are written as `ctx.views.define` takes them (omfp://docs/views). The first is where the modus opens. They
  come before the workspace's own views, with the id `<modus>:<view>`.
- Views without `omfp:chat` are fine: the workspace's views stay one step away in the view list.
- Run `:reload-init all` after an edit. A mistake fails the init file and says what is wrong.
- Views changed live (`views.set`, `views.mount`) belong to a workspace. To change a modus, edit its declaration.

The user switches in the command palette ("Modus: FinOps"), with `:modus-finops`, or by a key bound to `modus.finops`.
`modus.general` leaves the modus. `omfp desktop --modus finops` opens a window in one: a small script around it makes
a command of its own, such as `omfp-finops`.

You switch a window with `windows.run { command: "modus.finops", windowId? }`; `windows.list` names the `modus` of each.
A job does the same with `ctx.call("windows.run", { command: "modus.finops" })`. Switch the user's window only when
asked to.
