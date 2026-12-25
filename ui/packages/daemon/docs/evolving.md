# Changing omfp itself

Use this when the user wants omfp's own windows or daemon to change. For a new panel, command, key or tool, an init file
or a widget is enough and needs no update (omfp://docs/init, omfp://docs/widgets).

1. Work in a checkout of omfp. Its code is under `ui/packages`: `app` and `kit` are the windows, `daemon` the daemon,
   `protocol`, `client` and `core` what they share. `AGENTS.md` there has the project's rules.
2. Make the change. Commit it, so that it also survives the next full install.
3. Run `omfp evolve` in the checkout. It checks the types, builds the windows, starts the new daemon once on empty data,
   and hands the result to the running omfp. Nothing changes when a step fails; its message says what to fix.

What happens then:

- Only windows changed: every open window offers to reload, and hidden ones reload by themselves. Phones too.
- The daemon changed: it restarts once nothing is running, your own turn included. So finish your turn: the update
  starts after it. The user can press Restart now, which cuts what runs.
- The new version does not start, or crashes in its first minute: the version before runs again. `omfp evolve --list`
  says why.

`omfp evolve --undo` goes back to the version before. `omfp evolve --check` tries a change without applying it.

It refuses changed dependencies and changed storage of existing data (`package.json`, a new migration of an existing
feature). Those need a full install; tell the user so. The next full install replaces every release, so a change that is
not in the installed source is gone then.
