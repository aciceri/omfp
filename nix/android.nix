# The shells that build the Android app (android/): a JDK, Gradle and Google's Android SDK, kept out of the regular
# shell as the models' toolchain is. The SDK comes under Google's own licence (https://developer.android.com/studio/terms),
# which entering one of these shells accepts; nothing else of omfp needs it.
#
# `android` builds and checks the app; `android-emulator` adds the emulator and one system image, for `just emulator`
# in android/.
{ inputs, ... }:
{
  perSystem =
    { system, ... }:
    let
      pkgs = import inputs.nixpkgs {
        inherit system;
        config = {
          allowUnfree = true;
          android_sdk.accept_license = true;
        };
      };
      # What android/gradle/libs.versions.toml compiles against, and the build tools its Android Gradle plugin asks
      # for.
      platform = "37.0";
      buildTools = "36.0.0";
      # The Android that the emulator runs: the one the app says it was tried on (`targetSdk`).
      image = "36";
      abi = if pkgs.stdenv.hostPlatform.isAarch64 then "arm64-v8a" else "x86_64";
      jdk = pkgs.jdk21_headless;

      shell =
        emulator:
        let
          sdk =
            (pkgs.androidenv.composeAndroidPackages {
              platformVersions = [ platform ] ++ pkgs.lib.optional emulator image;
              buildToolsVersions = [ buildTools ];
              includeEmulator = emulator;
              includeSystemImages = emulator;
              systemImageTypes = [ "google_apis" ];
              abiVersions = [ abi ];
              includeNDK = false;
              includeCmake = false;
            }).androidsdk;
          root = "${sdk}/libexec/android-sdk";
        in
        pkgs.mkShell {
          packages = [
            jdk
            pkgs.gradle_9
            pkgs.just
            pkgs.curl
            pkgs.jq
            sdk
          ];

          env = {
            ANDROID_HOME = root;
            JAVA_HOME = jdk.home;
            # The plugin would fetch an `aapt2` built for other Linux systems, which NixOS cannot run.
            GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${root}/build-tools/${buildTools}/aapt2";
          }
          // pkgs.lib.optionalAttrs emulator {
            OMFP_ANDROID_IMAGE = "system-images;android-${image};google_apis;${abi}";
          };
        };
    in
    {
      devShells = {
        android = shell false;
        android-emulator = shell true;
      };
    };
}
