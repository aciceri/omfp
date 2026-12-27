// The Android shell around `core`: one activity per window, the web views and the sign-in window.
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
}

// The sign-in services whose passkeys the app's pages may use (gradle.properties, README.md).
val passkeyServices: List<String> =
    providers.gradleProperty("omfp.passkeyServices").orElse("").get()
        .split(',').map(String::trim).filter(String::isNotEmpty)
val hostName = Regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
passkeyServices.filterNot(hostName::matches).let { wrong ->
    require(wrong.isEmpty()) {
        "omfp.passkeyServices names the hosts of sign-in services, such as login.example.com, separated by commas, " +
            "because Android asks each of them whether it knows this app. These are no host names: $wrong"
    }
}

// The key that signs a release, named in the environment so that none is kept here (README.md).
val keystore: String? = providers.environmentVariable("OMFP_ANDROID_KEYSTORE").orNull

android {
    namespace = "tech.okashi.omfp"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "tech.okashi.omfp"
        minSdk = libs.versions.minSdk.get().toInt()
        targetSdk = libs.versions.targetSdk.get().toInt()
        versionCode = providers.gradleProperty("omfp.build").orElse("1").get().toInt()
        versionName = "0.1.0"
        // Android reads the statements from a string resource, in which a quote has to be escaped.
        resValue(
            "string",
            "asset_statements",
            passkeyServices.joinToString(",", "[", "]") { """{\"include\":\"https://$it/.well-known/assetlinks.json\"}""" },
        )
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storePassword = providers.environmentVariable("OMFP_ANDROID_KEYSTORE_PASSWORD").orNull
                keyAlias = providers.environmentVariable("OMFP_ANDROID_KEY_ALIAS").orElse("omfp").get()
                keyPassword = providers.environmentVariable("OMFP_ANDROID_KEY_PASSWORD").orNull
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        resValues = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        warningsAsErrors = true
        abortOnError = true
        // `targetSdk` names the Android the app was tried on, which is not always the newest there is; and the app
        // calls Android as it is, without the Kotlin shorthands of a further library.
        disable += listOf("OldTargetApi", "UseKtx")
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
        allWarningsAsErrors = true
    }
}

dependencies {
    implementation(project(":core"))
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.core)
}
