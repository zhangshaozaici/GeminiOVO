package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import net.minecraft.network.chat.Component
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestBookTest {
    // Synthetic FTB side of the boundary. Only existing, visible objects can be read.
    class Team {
        fun isCompleted(node: Node) = node.done
        fun isStarted(node: Node) = node.started
    }
    class Node(val done: Boolean = false, val started: Boolean = false, val hidden: Boolean = false) {
        fun isVisible(team: Team) = !hidden || team.isCompleted(this)
        fun isValid() = true
    }
    class Chapter(val codeString: String, val rawTitle: String, val quests: List<Node>) {
        fun getTitle() = Component.literal(rawTitle)
    }
    class File(val chapters: List<Chapter>) {
        fun getVisibleChapters(team: Team) = chapters.filter { c -> c.quests.any { it.isVisible(team) } }
    }

    @Test
    fun `missing mod is silent and incompatible API cannot report an empty book`() {
        val absent = QuestBook.detect { false }
        assertFalse(absent.available())
        assertTrue(absent.observe(null, JsonObject()).isEmpty())
        val unsupported = QuestBook.detect { true } // optional classes absent in the regular Forge suite
        assertFalse(unsupported.available())
        assertEquals(mapOf("status" to "unsupported"), unsupported.observe(null, JsonObject()))
    }

    @Test
    fun `an interrupted load returns no stale rows and a subsequent visible empty book is ready`() {
        var loading = false
        var file: File? = File(listOf(Chapter("000000000000A000", "Old", listOf(Node(done = true)))))
        val book = QuestBook { player ->
            if (loading) throw java.lang.reflect.InvocationTargetException(IllegalStateException("loading"))
            file?.let { FtbView(it, Team(), player) }
        }
        assertEquals("ready", book.observe(null, JsonObject())["status"])
        loading = true
        assertEquals(mapOf("status" to "not_ready"), book.observe(null, JsonObject()))
        loading = false
        file = null
        assertEquals(mapOf("status" to "not_ready"), book.observe(null, JsonObject()))
        file = File(listOf(Chapter("000000000000B000", "Invisible", listOf(Node(hidden = true)))))
        val empty = book.observe(null, JsonObject())
        assertEquals("ready", empty["status"])
        assertEquals(emptyList<Any>(), empty["chapters"])
        assertEquals(false, empty["truncated"])
    }

    @Test
    fun `chapter titles preserve untranslated keys without following embedded quest links`() {
        val file = File(listOf(
            Chapter("000000000000A000", "{fixture.missing.title}", listOf(Node())),
            Chapter("000000000000B000", "See {quest:000000000000C100}", listOf(Node())),
            Chapter("000000000000D000", "&aFieldwork&r", listOf(Node())),
            Chapter("000000000000E000", "A".repeat(170), listOf(Node()))
        ))
        val result = QuestBook { FtbView(file, Team(), it) }.observe(null, JsonObject())
        val rows = (result["chapters"] as List<*>).map { it as Map<*, *> }
        assertEquals("fixture.missing.title", rows[0]["title"])
        assertEquals("untranslated", rows[0]["title_status"])
        assertFalse(result.toString().contains("000000000000C100"))
        assertEquals("Fieldwork", rows[2]["title"])
        assertEquals(160, (rows[3]["title"] as String).length)
        assertEquals("truncated", rows[3]["title_status"])
    }

    @Test
    fun `large chapter progress and long result pages identify partial counts`() {
        val large = Chapter("0000000000000010", "Extensive", List(300) { Node(done = true) })
        val file = File(listOf(large) + List(20) { Chapter("000000000000000$it", "Later", listOf(Node())) })
        val result = QuestBook { FtbView(file, Team(), it) }
            .observe(null, JsonParser.parseString("""{"limit":1000000}""").asJsonObject)
        val rows = result["chapters"] as List<*>
        assertEquals(16, rows.size)
        val first = rows.first() as Map<*, *>
        assertEquals(true, first["truncated"])
        assertEquals(256, first["completed"])
        assertEquals(16, result["next_offset"])
        assertEquals(true, result["truncated"])
    }

    @Test
    fun `chapter pages contain only visible progress and use visible offsets`() {
        val hidden = Node(hidden = true)
        val file = File(listOf(
            Chapter("000000000000C000", "Secret", listOf(hidden)),
            Chapter("000000000000A000", "Fieldwork",
                listOf(Node(done = true, started = true), hidden, Node(started = true), Node())),
            Chapter("000000000000B000", "Next", listOf(Node()))
        ))
        val book = QuestBook { FtbView(file, Team(), it) }
        val first = book.observe(null, JsonParser.parseString("""{"limit":1}""").asJsonObject)
        assertEquals("ready", first["status"])
        val chapter = (first["chapters"] as List<*>).single() as Map<*, *>
        assertEquals("000000000000A000", chapter["id"])
        assertEquals("Fieldwork", chapter["title"])
        assertEquals(1, chapter["completed"])
        assertEquals(1, chapter["in_progress"])
        assertEquals(1, chapter["not_started"])
        assertEquals(true, first["truncated"])
        assertEquals(1, first["next_offset"])
        val second = book.observe(null, JsonParser.parseString("""{"offset":1}""").asJsonObject)
        assertEquals("000000000000B000", ((second["chapters"] as List<*>).single() as Map<*, *>)["id"])
        assertEquals(false, second["truncated"])
        assertFalse(second.containsKey("next_offset"))
    }
}
