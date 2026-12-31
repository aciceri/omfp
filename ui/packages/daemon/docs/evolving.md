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

## Where the installation names a trunk

`installation.json` in the config folder may name the branch this installation belongs to:
`{ "version": 1, "trunk": { "url": "https://example.com/omfp.git", "ref": "main" } }`. The daemon then keeps itself on
that branch. It looks at the branch every five minutes and takes its head by itself, on every machine that follows it.

So with a trunk, the way to change omfp is to land the change:

1. Make the change in a checkout and commit it. Run the project's checks.
2. Push the commit to the trunk's branch. Do not run `omfp evolve`: the daemon makes the release itself.
3. `omfp call releases.follow` makes the daemon look now. `omfp evolve --list` says which head it is on and, when a
   head makes no release here, why. "Other dependencies" means a full install is due: tell the user.

`omfp evolve` refuses a checkout that is not clean or whose commit the trunk does not contain, and says what it found.
`omfp evolve --unlanded` makes the release all the same, as a trial: the daemon goes back to the trunk when the trunk
moves, or after the hours `trialHours` allows (four unless the file says otherwise). Try a change for longer on a
daemon of its own, started with another `--data` and `--config`.

A full install no longer needs a restart by hand: a daemon run as a service notices the newly installed version and
moves to it once nothing is running.
