package tech.okashi.omfp.core

import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import kotlin.system.exitProcess

/**
 * What the build asks before it packages a view's app (`app/build.gradle.kts`, the task `viewDescription`): reads
 * the description as the app itself will, and only then writes it where the app finds it. One that names no app is
 * explained to whoever wrote it, and none is left for the build to package.
 */
object ViewAppFile {
    /** Under this name the app finds its description among its own files. */
    const val NAME = "view.properties"

    /** A description in any encoding is shorter than this; a longer file is not read at all. */
    private const val MAX_BYTES = ViewApp.MAX_DESCRIPTION_CHARS * 4L

    /** Why a file gave no description to read, in words for whoever named it. */
    private class Unread(val why: String) : Exception(why)

    private fun text(description: File): String {
        if (!description.isFile) throw Unread("is no file")
        if (description.length() > MAX_BYTES) {
            throw Unread("holds ${description.length()} bytes, more than the $MAX_BYTES that are read")
        }
        val bytes = try {
            description.readBytes()
        } catch (failure: IOException) {
            throw Unread("cannot be read (${failure.message ?: failure.javaClass.simpleName})")
        }
        val utf8 = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            utf8.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: CharacterCodingException) {
            throw Unread("is not UTF-8 text, which is how the app reads it")
        }
    }

    /**
     * `<description> <folder>`: writes the description into the folder as [NAME], byte for byte, once it reads as an
     * app. Answers 0 then, 1 when it does not or cannot be read or written, 2 when called otherwise.
     */
    fun run(arguments: List<String>, out: Appendable, err: Appendable): Int {
        if (arguments.size != 2) {
            err.appendLine("usage: <description> <folder>: checks the description of a view's app and writes it into the folder as $NAME")
            return 2
        }
        val description = File(arguments[0])
        val folder = File(arguments[1])
        val written = File(folder, NAME)
        fun stop(why: String): Int {
            // Whatever an earlier build wrote there is not what this one asked for.
            written.delete()
            err.appendLine(why)
            return 1
        }
        val text = try {
            text(description)
        } catch (unread: Unread) {
            return stop(
                "$description ${unread.why}, so the app it describes cannot be built. A description is a properties " +
                    "file with the lines workspace, view and title (android/README.md).",
            )
        }
        val app = when (val read = ViewApp.read(text)) {
            is ViewApp.Read.App -> read.app
            is ViewApp.Read.Refused -> return stop("$description describes no app. ${read.refusal.explanation}")
        }
        try {
            if (!folder.isDirectory && !folder.mkdirs()) throw IOException("the folder cannot be made")
            written.writeBytes(text.toByteArray(Charsets.UTF_8))
        } catch (failure: IOException) {
            return stop(
                "$description describes an app, but $written cannot be written " +
                    "(${failure.message ?: failure.javaClass.simpleName}), so the app was not built.",
            )
        }
        val where = app.server?.let { "on ${it.webOrigin}" } ?: "on the server it asks its person for"
        out.appendLine("$description: the app \"${app.title}\" opens ${app.path} $where.")
        return 0
    }

    @JvmStatic
    fun main(arguments: Array<String>) {
        exitProcess(run(arguments.toList(), System.out, System.err))
    }
}
