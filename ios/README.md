# OMFP for iPhone and iPad

*AI-generated text: model Claude Opus 5.6 (claude-opus-5-6); reasoning effort unavailable (not exposed by the harness).*

A small app that asks for the address of your omfp and shows it. It knows no server: who may enter is the server's to
say, and omfp then asks for its own token as in any browser.

## Keep two servers open

*AI-assisted update to server switching and its test instructions by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

Connect to the machine you want to keep available first. If you already use OMFP on your phone, that server and its
sign-in stay in place when you upgrade. In **Threads**, tap the globe beside the server name, or run **Switch server**
in the command palette (`:servers`). Choose **Add Server**, enter the second address, tap **Connect** and sign in.
Open the same picker and tap either address to switch. Each server keeps its own page, chat, sign-in and unsent draft.

Tap the page once with two fingers or press ⇧⌘S to open the picker even on older servers. If the system sign-in
sheet is open, close it first. While connecting or after an error you can switch directly to the other server.
A green dot means the page reports a connected socket. An older server that does not report its status shows a
server icon. iOS can suspend the app or reclaim a page under memory pressure. When you return, the app asks the page to
check its connection or reopens the chat if the page was reclaimed. A draft held only in memory can be lost then.

Use **Reload** in the picker to retry only the selected server. **Remove Server** closes it in all windows after confirmation
and frees that spot. Sign out before removing it if you want to end the sign-in. Removing an address keeps its WebKit
data and leaves the chats on the server. An iPad can show a different server in each window.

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

*AI-assisted update to sign-in recovery by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

The first attempt uses a private system window. If it gets stuck, close the passkey prompt and the sign-in window.
Choose **Use browser sign-in** for the listed site, then tap **Sign in** on the server page again. iOS will ask
whether to let that site use your browser login. This choice applies once and clears when you switch servers.
**Try again privately** starts over in a separate window. OMFP may still ask for the selected server's own token.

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

## Passkeys in embedded pages

*AI-assisted update (this section and the signing notes under Build): model Claude Fable 5.2 (claude-fable-5-2);
reasoning effort 80.*

iOS gives a page inside an app a passkey only of a sign-in service that names that app. Every other site is refused at
once, without a prompt, and its page then usually says that the passkey window was closed. Only a web browser that
Apple has approved as one is spared this, and this app is not one.

`project.yml` lists the services this app asks for (`com.apple.developer.associated-domains`), each by the host that
its passkeys are made for. Each of them must answer `https://<that host>/.well-known/apple-app-site-association` with
the team and the bundle identifier of this app, as JSON, to anybody and without a redirect:

```json
{ "webcredentials": { "apps": ["TEAMID.tech.okashi.omfp"] } }
```

iOS does not ask the service for that file. It asks Apple's servers, when the app is installed and about once a week
after that, and Apple's servers read the file from the service within a day. So publish the file a day before
installing the build; otherwise the passkeys wait until iOS asks again, or until the app is installed anew. What
Apple's servers hold for a host shows at `https://app-site-association.cdn-apple.com/a/v1/<that host>`. On any other
site, sign in another way there, or open the page in Safari.

## Build

```sh
just test       # the address, sign-in and window rules
just simulator  # a debug build for the simulator
just archive 2  # a release archive with build number 2
```

For the switching test, run `just project`, choose an iPhone simulator in Xcode and run the OMFP scheme's tests.
The test uses a separate app identifier and serves two pages on random loopback ports.

`just archive` and `just upload` take your Apple team ID from `OMFP_IOS_TEAM`. To publish under your own name, also
change the bundle ID in `project.yml`, and the sign-in services it lists.

`just upload` signs and sends the archive to App Store Connect. The app's record must exist there first. Three
variables name an App Store Connect API key, for the archive too: `ASC_KEY_PATH`, `ASC_KEY_ID` and `ASC_ISSUER`.

The archive is signed for development, for which the team needs one registered device. An App Store build is given
what the archive's signature holds and nothing of `project.yml`, so an unsigned archive would lose the sign-in services
above without a word. `just upload` therefore sends nothing while the two disagree.
