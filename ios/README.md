# OMFP for iPhone and iPad

*AI-generated text: model Claude Opus 5.6 (claude-opus-5-6); reasoning effort unavailable (not exposed by the harness).*

A small app that asks for the address of your omfp and shows it. It knows no server: who may enter is the server's to
say, and omfp then asks for its own token as in any browser.

## On an iPad

*AI-assisted update (this section): model Claude Opus 5.6 (claude-opus-5-6); reasoning effort unavailable (not exposed
by the harness).*

- **Windows.** Open as many as you like. **Open in a new window** in a chat's menu, or `:openwindow`, puts that chat
  beside the one you are in, and ⌘N opens another window on the same chat. Each window carries its chat's name and
  comes back to its own chat, also after iPadOS has ended the app.
- **A hardware keyboard.** While you type on one, Enter sends, as on a desktop, and ⌥Enter makes a new line. On the
  on-screen keyboard Return makes a new line. ⌘R reloads the page. The system's floating bar of field arrows and
  microphone stays away, as it would take a strip off the page.
- **Window controls.** In a window that does not fill the screen, the page starts below the system's three buttons.

The page and the app tell each other what neither can see alone: the app sets `window.omfpIos`, the page posts its
place to `omfpPlace` (`ui/packages/app/src/sdk/ios-app.ts`, UI-2110 and UI-2112 in `docs/specs/04-ui.md`). An older
server ignores the first and never sends the second, so its windows then all open on the last chat.

## Signing in

If something in front of omfp sends people elsewhere to sign in, the app opens that page in the system's sign-in window
(`ASWebAuthenticationSession`), where passkeys work for any site. That window keeps its own cookies, so whatever began
the sign-in in the app must also finish it there. The server therefore ends a sign-in that it did not begin in this
browser by redirecting to

```text
omfp:///path?query
```

and the app opens `/path?query` on the server's own origin. For a sign-in that uses PKCE, the answer is useless to
anyone else: the verifier never leaves the app's cookies. With Caddy, for a callback at `/callback` whose state is in a
cookie named `state`:

```caddyfile
@app {
    path /callback
    not header Cookie *state=*
}
redir @app omfp://{uri} 303
```

## Build

```sh
just test       # the address, sign-in and window rules
just simulator  # a debug build for the simulator
just archive 2  # a release archive with build number 2
```

`just archive` and `just upload` take your Apple team ID from `OMFP_IOS_TEAM`. To publish under your own name, also
change the bundle ID in `project.yml`.

`just upload` signs and sends the archive to App Store Connect. The app's record must exist there first, and three
variables name an App Store Connect API key: `ASC_KEY_PATH`, `ASC_KEY_ID` and `ASC_ISSUER`.
