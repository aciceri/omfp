// The Android app: `core` holds the rules and runs on any JVM, `app` is the Android shell around them.
pluginManagement {
    repositories {
        google()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "omfp"
include(":core", ":app")
