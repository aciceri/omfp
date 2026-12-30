package tech.okashi.omfp.core

import java.io.File
import kotlin.io.path.createTempDirectory
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** What the build asks before it packages a view's app: only a description the app can read gets into it. */
class ViewAppFileTest {
    private val scratch: File = createTempDirectory("omfp-view-app").toFile()
    private val folder = File(scratch, "assets")
    private val written = File(folder, ViewAppFile.NAME)

    @AfterTest fun tidy() {
        scratch.deleteRecursively()
    }

    private class Run(val code: Int, val out: String, val err: String)

    private fun run(vararg arguments: String): Run {
        val out = StringBuilder()
        val err = StringBuilder()
        return Run(ViewAppFile.run(arguments.toList(), out, err), out.toString(), err.toString())
    }

    private fun description(text: String, name: String = "review.properties"): File =
        File(scratch, name).also { it.writeBytes(text.toByteArray(Charsets.UTF_8)) }

    @Test fun writesADescriptionTheAppReadsExactlyAsItWasGiven() {
        val text = "# Обзор\nworkspace = shop\nview = review\ntitle = Обзор ✓\nmode = standalone\nserver = omfp.example\n"
        val file = description(text)
        val run = run(file.path, folder.path)
        assertEquals(0, run.code, run.err)
        assertEquals("", run.err)
        assertContentEquals(file.readBytes(), written.readBytes())
        assertEquals(listOf(ViewAppFile.NAME), folder.list()?.toList())
        val app = viewApp(written.readText(Charsets.UTF_8))
        assertTrue(app.path in run.out && "Обзор ✓" in run.out && "https://omfp.example" in run.out, run.out)
    }

    @Test fun saysWhereAnAppWithoutAServerStarts() {
        val run = run(description("workspace = shop\nview = review\ntitle = Review\n").path, folder.path)
        assertEquals(0, run.code, run.err)
        assertTrue("/app/shop/review?name=Review" in run.out && "asks" in run.out, run.out)
    }

    @Test fun aDescriptionThatNamesNoAppIsExplainedAndLeavesNoneBehind() {
        assertEquals(0, run(description("workspace = shop\nview = review\ntitle = Review\n").path, folder.path).code)
        assertTrue(written.isFile)
        val refused = description("workspace = shop\nview = review\n", name = "broken.properties")
        val run = run(refused.path, folder.path)
        assertEquals(1, run.code)
        assertEquals("", run.out)
        assertTrue(refused.path in run.err && "`title`" in run.err, run.err)
        // What an earlier build wrote there is not what this one asked for.
        assertFalse(written.exists())
    }

    @Test fun whatCannotBeReadIsExplained() {
        val missing = File(scratch, "missing.properties")
        val none = run(missing.path, folder.path)
        assertEquals(1, none.code)
        assertTrue(missing.path in none.err && "no file" in none.err, none.err)

        val bytes = File(scratch, "latin1.properties").also { it.writeBytes(byteArrayOf(0x74, 0x3D, 0xE9.toByte())) }
        val garbled = run(bytes.path, folder.path)
        assertEquals(1, garbled.code)
        assertTrue("UTF-8" in garbled.err, garbled.err)

        val long = description("#" + "x".repeat(ViewApp.MAX_DESCRIPTION_CHARS * 4 + 1), name = "long.properties")
        val tooLong = run(long.path, folder.path)
        assertEquals(1, tooLong.code)
        assertTrue("more than" in tooLong.err, tooLong.err)
        assertFalse(folder.exists())
    }

    @Test fun aFolderThatCannotBeWrittenIsExplained() {
        val inTheWay = File(scratch, "in-the-way").also { it.writeText("a file where the folder should be") }
        val run = run(description("workspace = shop\nview = review\ntitle = Review\n").path, inTheWay.path)
        assertEquals(1, run.code)
        assertTrue(inTheWay.path in run.err, run.err)
    }

    @Test fun saysHowItIsCalled() {
        for (arguments in listOf(emptyList(), listOf("one"), listOf("one", "two", "three"))) {
            val run = run(*arguments.toTypedArray())
            assertEquals(2, run.code)
            assertTrue("<description>" in run.err && "<folder>" in run.err, run.err)
        }
    }
}
