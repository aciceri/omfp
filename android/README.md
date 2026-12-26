# OMFP for Android phones and tablets

*AI-generated text: model Claude Fable 5.2 (claude-fable-5-2); reasoning effort 80.*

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
