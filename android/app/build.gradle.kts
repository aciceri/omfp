// The Android shell around `core`: one activity per window, the web views and the sign-in window.
import com.android.build.api.artifact.SingleArtifact
import com.android.build.api.variant.BuiltArtifactsLoader
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.io.ByteArrayOutputStream
import java.util.Properties
import java.util.zip.ZipFile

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

// One view of a workspace as an app of its own (README.md, "A view as an app"): `-Pomfp.view=<file>` names its
// description, from android/ or by its whole path. The file's name is the app's among those of this one, so two
// descriptions in a folder never make the same app.
val view: RegularFile? = providers.gradleProperty("omfp.view").orNull?.let(rootProject.layout.projectDirectory::file)
val viewName: String? = view?.asFile?.name?.removeSuffix(".properties")
require(
    view == null || (view.asFile.name.endsWith(".properties") && Regex("^[a-z][a-z0-9_]{0,39}$").matches(viewName!!)),
) {
    "omfp.view names the description of a view's app, a file such as review.properties. Its name before " +
        "`.properties` becomes the last part of the app's name for Android, which takes a small letter followed by " +
        "small letters, digits and `_`, 40 at most. This file is named otherwise: ${view?.asFile?.name}"
}

// What the description says is `core`'s to read, for this build (the task `viewDescription`) and again in the app.
// Here only what Android itself must be told is taken from it, as it stands; a description that `core` refuses stops
// the build before any of this is used.
val described = Properties().apply {
    // UTF-8, as `core` reads it.
    view?.let { providers.fileContents(it).asBytes.orNull }?.let { bytes ->
        runCatching { load(bytes.toString(Charsets.UTF_8).reader()) }
    }
}

/** [text] as a string resource holds it: between quotes Android keeps every space and apostrophe as it is. */
fun resourceText(text: String): String = "\"" + text.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

/** Asks `core` whether the description names an app and has it written where the app reads it (`ViewAppFile`). */
abstract class ViewDescription : JavaExec() {
    @get:OutputDirectory
    abstract val folder: DirectoryProperty
}

/**
 * Writes what the app's icon offers when it is touched and held, from src/main/shortcuts.xml. Android reads the
 * app's own name there only where it is spelled out, so each build gets the file with its own name in it.
 */
abstract class IconShortcuts : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val pattern: RegularFileProperty

    /** What stands for each `${word}` of the pattern. */
    @get:Input
    abstract val words: MapProperty<String, String>

    @get:OutputDirectory
    abstract val folder: DirectoryProperty

    @TaskAction
    fun write() {
        val text = words.get().entries.fold(pattern.get().asFile.readText()) { text, (word, value) ->
            text.replace("\${$word}", value)
        }
        check("\${" !in text) {
            "${pattern.get().asFile} still holds a `\${…}` that this build has no word for, so Android could not " +
                "read the shortcuts of the app's icon. The build knows: ${words.get().keys}"
        }
        folder.get().asFile.resolve("xml").apply { mkdirs() }.resolve("shortcuts.xml").writeText(text)
    }
}

/**
 * Hands the app of a view over under its own name, once the built file says what its description says. Android knows
 * an app by its name and shows its title, and the description inside is what makes it open its view: nothing later
 * would notice if one of the three came out otherwise.
 */
abstract class ViewApk : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val built: DirectoryProperty

    @get:Internal
    abstract val loader: Property<BuiltArtifactsLoader>

    /** The description the app was built from. */
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NONE)
    abstract val source: RegularFileProperty

    @get:Input
    abstract val application: Property<String>

    @get:Input
    abstract val title: Property<String>

    /** Where `apkanalyzer` is, which reads a built app as Android will. */
    @get:Internal
    abstract val sdk: DirectoryProperty

    @get:OutputFile
    abstract val apk: RegularFileProperty

    @get:Inject
    abstract val runner: ExecOperations

    @TaskAction
    fun handOver() {
        val made = checkNotNull(loader.get().load(built.get())) {
            "The build left no app in ${built.get().asFile}, so there is none to hand over."
        }
        val file = File(made.elements.single().outputFile)
        val analyzer = sdk.get().asFile.resolve("cmdline-tools").listFiles().orEmpty()
            .map { it.resolve("bin/apkanalyzer") }.firstOrNull(File::canExecute)
        checkNotNull(analyzer) {
            "The Android SDK in ${sdk.get().asFile} has no cmdline-tools with apkanalyzer, which reads a built app as " +
                "Android will. Without it $file cannot be checked against its description, so it was not handed " +
                "over. The flake's Android shell has it (README.md)."
        }
        fun said(vararg question: String): String {
            val answer = ByteArrayOutputStream()
            val complaint = ByteArrayOutputStream()
            val ended = runner.exec {
                commandLine(analyzer.path, *question, file.path)
                // It answers in UTF-8 whatever the machine's own language is: a title is not always Latin.
                environment("JAVA_TOOL_OPTIONS", "-Dstdout.encoding=UTF-8")
                standardOutput = answer
                errorOutput = complaint
                isIgnoreExitValue = true
            }
            check(ended.exitValue == 0) {
                "apkanalyzer could not answer `${question.joinToString(" ")}` about $file, so the app cannot be " +
                    "checked against its description and was not handed over. It said: " +
                    complaint.toString(Charsets.UTF_8).trim()
            }
            return answer.toString(Charsets.UTF_8).removeSuffix("\n").removeSuffix("\r")
        }

        val named = said("manifest", "application-id")
        val shown = said("resources", "value", "--config", "default", "--type", "string", "--name", "app_name")
        val inside = ZipFile(file).use { zip ->
            zip.getEntry("assets/view.properties")?.let { zip.getInputStream(it).readBytes() }
        }
        val wrong = listOfNotNull(
            "Android would know it as `$named`, not as `${application.get()}`".takeIf { named != application.get() },
            "it would stand under its icon as `$shown`, not as `${title.get()}`".takeIf { shown != title.get() },
            "it holds no description of its view, so it would open omfp itself".takeIf { inside == null },
            "the description it holds is not the one it was built from, byte for byte"
                .takeIf { inside != null && !inside.contentEquals(source.get().asFile.readBytes()) },
        )
        check(wrong.isEmpty()) {
            "$file was built from ${source.get().asFile}, but does not say what that says: " +
                wrong.joinToString("; ") + ". It was not handed over. This is a fault of the build " +
                "(app/build.gradle.kts), not of the description."
        }
        file.copyTo(apk.get().asFile, overwrite = true)
    }
}

// `core` as a program of this build, with what it runs on.
val viewTool: Configuration = configurations.create("viewTool") {
    isCanBeConsumed = false
}

android {
    namespace = "tech.okashi.omfp"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "tech.okashi.omfp" + (viewName?.let { ".view.$it" } ?: "")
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
        // What a view's app says of itself where omfp says its own: its name and the colour behind its icon.
        resValue("string", "app_name", resourceText(if (view == null) "OMFP" else described.getProperty("title") ?: ""))
        resValue("color", "icon_background", described.getProperty("colour") ?: "#12141A")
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
        // What the build writes is the app's too: the icon's shortcuts are among it, and what they use is used.
        checkGeneratedSources = true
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

androidComponents {
    onVariants { variant ->
        val named = variant.name.replaceFirstChar(Char::uppercase)
        val shortcuts = tasks.register<IconShortcuts>("icon${named}Shortcuts") {
            pattern = layout.projectDirectory.file("src/main/shortcuts.xml")
            words.put("applicationId", variant.applicationId)
            // An app that was built for one server has no address to change.
            words.put("asksAddress", (described.getProperty("server") == null).toString())
        }
        variant.sources.res?.addGeneratedSourceDirectory(shortcuts, IconShortcuts::folder)

        val file = view ?: return@onVariants
        val written = tasks.register<ViewDescription>("view${named}Description") {
            description = "Checks the description of the view's app and puts it into the app."
            classpath = viewTool
            mainClass = "tech.okashi.omfp.core.ViewAppFile"
            // What it says about a description is UTF-8 whatever the machine's own language is.
            jvmArgs("-Dstdout.encoding=UTF-8", "-Dstderr.encoding=UTF-8")
            // A file that is not there is no input; `core` says that it is missing.
            inputs.files(file).withPathSensitivity(PathSensitivity.NONE)
            args(file.asFile.path)
            argumentProviders.add { listOf(folder.get().asFile.path) }
        }
        variant.sources.assets?.addGeneratedSourceDirectory(written, ViewDescription::folder)
        // First of all: what is wrong with a description is said before anything is built from it.
        tasks.matching { it.name == "pre${named}Build" }.configureEach { dependsOn(written) }

        tasks.register<ViewApk>("view${named}Apk") {
            description = "Checks the built app of the view against its description and hands it over."
            built = variant.artifacts.get(SingleArtifact.APK)
            loader = variant.artifacts.getBuiltArtifactsLoader()
            source = file
            application = variant.applicationId
            title = described.getProperty("title") ?: ""
            sdk = androidComponents.sdkComponents.sdkDirectory
            // A release that no key signed says so in its name, as Android's own build does.
            val unsigned = if (variant.buildType == "release" && keystore == null) "-unsigned" else ""
            apk = rootProject.layout.buildDirectory.file("views/${variant.name}/omfp-view-$viewName$unsigned.apk")
        }
    }
}

dependencies {
    viewTool(project(":core"))
    implementation(project(":core"))
    implementation(libs.androidx.webkit)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.activity)
    implementation(libs.androidx.core)
}
