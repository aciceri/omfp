# OMFP for Android phones and tablets

*AI-generated text: model Claude Fable 5.2 (claude-fable-5-2); reasoning effort 80.*

*AI-assisted update ("A view as an app", and its recipes under "Build"): model claude-fable-5-2; reasoning effort max.*

A small app that asks for the address of your omfp and shows it, as the [iPhone and iPad app](../ios/README.md) does.
It knows no server: who may enter is the server's to say, and omfp then asks for its own token as in any browser.

The app installs on Android 10 and later. It draws pages with Android System WebView, which has to be recent enough to
let a page and its app talk to each other; an older one is named on the screen, with what to update.

## On a tablet

- **Windows.** Open as many as you like. **Open in a new window** in a chat's menu, or `:openwindow`, puts that chat
  beside the one you are in, and Ctrl+N opens another window on the same chat. Each window carries its chat's name in
  the list of recent apps and comes back to its own chat, also after Android has ended the app or the tablet was
  restarted. A phone has one window; an unfolded phone or one in split screen opens more.
- **A hardware keyboard.** While you type on one, Enter sends, as on a desktop, and Alt+Enter makes a new line. On the
  on-screen keyboard Enter makes a new line. Ctrl+R reloads the page. Both keys are in the system's list of shortcuts.
- **The system's bars.** The page ends where the status bar, the gesture bar, a camera cutout or the on-screen
  keyboard begin, and its own colour continues behind them.
- **Back.** Android's back closes what the page itself opened last, such as the sheet of commands.

To change the address, touch and hold the app's icon and choose **Change address**. Every window then asks for it.

The page and the app tell each other what neither can see alone, in the words the iOS app uses, so a server that knows
that one knows this one: the app sets `window.omfpIos` and answers `webkit.messageHandlers.omfpPlace`
(`ui/packages/app/src/sdk/ios-app.ts`, UI-2110 and UI-2112 in `docs/specs/04-ui.md`). An older server ignores the first
and never sends the second, so its windows then all open on the last chat.

## Embedded web views

On omfp's own origin the app defines `window.__omfpWebViews`, as the desktop window does, so `omfp:web`, the built-in
browser and every widget's `@omfp/kit` `WebView` draw real web views instead of sandboxed frames. Sites that refuse to
be framed, such as GitHub, Linear and Google, show normally. They support a widget's `scripts`, the `window.omfp`
channel in both directions, `insertCSS`, `find` and `stopFind`, pages kept under an `instanceKey`, windows that a page
opens (`onOpenWindow`, `popup`), a picture of the page while something of omfp lies over it, and a hardware keyboard's
`shortcuts`.

What Android does differently:

- Embedded pages keep their cookies and storage apart from omfp's own where Android System WebView has separate
  profiles (version 119 and later). On an older one they share omfp's store; no embedded page can open omfp's own
  origin either way.
- `find` ignores `matchCase`: Android searches a page without regard to case.
- A widget's script runs in the page's top frame only, for which the app wraps it. Its `var` and its functions are
  the page's as before, a `let`, `const` or `class` at its top level stays its own.
- A window taken over with `popup` keeps the scripts of the page that opened it.
- One window draws at most 32 embedded pages.

Which page is shown where, kept or closed is decided in `core`, which knows no Android and is tested without a device
(`core/src/main/kotlin/tech/okashi/omfp/core/Guests.kt`); `app` only does what was decided.

## Signing in

If something in front of omfp sends people elsewhere to sign in, the app opens that page in the browser's sign-in
window (an Auth Tab), where passkeys work for any site. That window keeps its own cookies and leaves none in the
browser, so whatever began the sign-in in the app must also finish it there. The server therefore ends a sign-in that
it did not begin in this browser by redirecting to

```text
omfp:///path?query
```

and the app opens `/path?query` on the server's own origin, exactly as the iOS app does; its
[README](../ios/README.md#signing-in) shows the rule for Caddy. A browser without a sign-in window (Chrome before 137,
and some others) shows an ordinary tab and sends the person back through Android, which any app on the device could do
as well. The app therefore takes such an answer only while a sign-in runs, and once.

## Passkeys in embedded pages

Android gives a page inside an app a passkey only of a sign-in service that names that app. Every other site is
refused, and its page then usually says that the passkey window was closed. Only a browser that Google has listed as
one is spared this, and this app is not one.

`gradle.properties` lists the services this app asks for (`omfp.passkeyServices`). Each of them must answer
`https://<its host>/.well-known/assetlinks.json` as `application/json`, without a redirect and without asking who is
there, with the name of this app and the fingerprint of the key that signed it:

```json
[{
  "relation": ["delegate_permission/common.get_login_creds"],
  "target": {
    "namespace": "android_app",
    "package_name": "tech.okashi.omfp",
    "sha256_cert_fingerprints": ["AB:CD:…"]
  }
}]
```

A build signed with another key is another app to Android: list the fingerprint of every key you install builds of,
the debug key of your machine too if you try passkeys with `just install`. `just passkeys` reads the fingerprint from
a build, asks every service and says which of them does not name it. Google's servers fetch that file for Android and
keep what they got for a while, so publish it first and install the build after it. On any other site, sign in another
way there, or open the page in a browser.

## A view as an app

A view of a workspace can be an app of its own: a second icon beside omfp's, under the view's name, that opens on
that view. It is this same app built once more, a few hundred kilobytes, so everything above holds for it too. Only
its windows start elsewhere, on the address that omfp itself gives a view's app (`:app`, `/app/<workspace>/<view>`).

Each such app is described in a file of its own, a properties file in UTF-8:

```properties
# review.properties
workspace = shop
view = review
title = Review
```

| Line | What it says |
| --- | --- |
| `workspace` | The workspace, by its name, its id or its folder. |
| `view` | The view's id, as `:view` takes it. A view of a modus is `<modus>:<view>`. |
| `title` | The app's name under its icon. |
| `mode` | What shows around the view. `plain`, also without the line: the view alone on a new chat of its workspace, as `:app` opens it. `full`: all of omfp around it, as `:app-full`. `standalone`: the view without any chat, as `:app-standalone`, which suits a dashboard. |
| `server` | The address of the omfp that the app opens, as you would type it into the app. Without the line the app asks for it once, as omfp does. With it the app asks nothing and offers no other address. |
| `colour` | The colour behind the icon, such as `#27695a`, so that the apps can be told apart. |

The first three lines are needed. A line that is none of these six, a line said twice, or a value that ends in a
space stops the build, which says what is wrong: nothing is guessed about what an app should open.

The file's name is the app's name for Android: `review.properties` makes `tech.okashi.omfp.view.review`. It takes
a small letter followed by small letters, digits and `_`. Android updates an app only under the same name and key, so
a renamed file makes another app beside the old one.

```sh
just install views/review.properties   # a debug build of that app, on the device that adb shows
just views 2                           # a signed release with build number 2 of every description in views/
just views 2 ~/my-views                # the same, of the descriptions in another folder
```

`just views` signs with the key of `just release` and leaves each app in `build/views/release/omfp-view-<name>.apk`.
The folder `views` here is not kept in git: a description names your workspaces and may name your server.

Two checks stand between a description and an app, because a wrong one is hard to see on a phone. The description is
read by the code that reads it again inside the app, so what the build takes, the app takes. And the finished file is
asked what Android will make of it: its name, its title and the description inside must be the ones asked for, or it
is not handed over.

What differs from omfp itself:

- **Android keeps every app apart.** Each app signs in for itself and is asked for the microphone for itself.
- **Passkeys in embedded pages** need each app named by the sign-in service, with the same fingerprint:
  `tech.okashi.omfp.view.review` beside `tech.okashi.omfp` in its `assetlinks.json`.
  `just passkeys build/views/release/omfp-view-review.apk` asks the services about that app.
- **A browser without a sign-in window** sends the person back through Android, which then asks which of the
  installed apps should go on. Choose the one the sign-in began in; the others open nothing.
- **The icon opens the view.** From there the links of the page lead on into the rest of omfp. A window that Android
  puts away and brings back returns to the chat it was on, and to the view when it was on none.
- **An app with a `server` line tells that address** to whoever gets the file. Keep such an app to those who may know
  it.

When the server no longer has the view, a `standalone` app says so and shows nothing in its place; a `plain` or
`full` one shows the workspace's default view, as omfp does with a view that is gone. A workspace that the server no
longer has is named in the page.

## Build

Everything runs in the flake's Android shell, which brings a JDK, Gradle and Google's Android SDK. Entering it accepts
the [SDK's licence](https://developer.android.com/studio/terms).

```sh
nix develop ..#android     # from this folder
just test                  # the address, sign-in, window and embedded-page rules
just check                 # those, and Android's lint
just debug                 # a debug build
just install               # puts it on the device or emulator that adb shows
just release 2             # a signed release with build number 2: an APK and a bundle for Google Play
just views 2               # signed releases of the apps of the views described in views/
just passkeys              # whether every sign-in service names that release
```

`just release` signs with the keystore that `OMFP_ANDROID_KEYSTORE` names, whose passwords are in
`OMFP_ANDROID_KEYSTORE_PASSWORD` and `OMFP_ANDROID_KEY_PASSWORD`; the key is called `omfp` unless `OMFP_ANDROID_KEY_ALIAS`
says otherwise. Keep that keystore: Android installs an update only over a build signed with the same key. To publish
under your own name, also change `applicationId` in `app/build.gradle.kts`.

To try the app without a device:

```sh
nix develop ..#android-emulator
just emulator && just install
adb reverse tcp:7420 tcp:7420   # the emulator's localhost:7420 is now this machine's omfp
```

Gradle checks every library it downloads against `gradle/verification-metadata.xml`. After changing a version in
`gradle/libs.versions.toml`, run `just lock` and review what changed there.
