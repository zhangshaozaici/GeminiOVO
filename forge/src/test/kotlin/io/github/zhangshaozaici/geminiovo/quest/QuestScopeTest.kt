package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class QuestScopeTest {
    class Section(val codeString: String) {
        val rawTitle = "Section"
        val quests = List(256) { Task() }
    }

    class Task(var done: Boolean = false) {
        fun isValid() = true
        fun isVisible(team: Progress) = team.canRead
    }

    class Progress {
        val canRead = true
        var checks = 0
        fun isCompleted(node: Task): Boolean { checks++; return node.done }
        fun isStarted(node: Task) = node.done
    }

    class LargeBook {
        val chapters = List(128) { Section((it + 1).toString(16).padStart(16, '0')) }
        fun getVisibleChapters(team: Progress) = if (team.canRead) chapters else emptyList()
    }

    @Test
    fun `one page rechecks its own progress on a 32768 node graph and detects a reset`() {
        val file = LargeBook()
        val team = Progress()
        val book = QuestBook { FtbView(file, team, it) }
        val query = JsonObject().apply { addProperty("offset", 50); addProperty("limit", 1) }
        fun read() = book.read(null, query).payload().also { assertEquals(true, it["truncated"]) }
        assertEquals(0, team.checks)
        val initial = read()
        assertEquals(256, team.checks)
        file.chapters.last().quests.first().done = true
        assertEquals(initial, read())
        assertEquals(512, team.checks)
        val target = file.chapters[50].quests.last()
        target.done = true
        assertNotEquals(initial, read())
        target.done = false
        assertEquals(initial, read())
        assertEquals(1024, team.checks)
    }

    @Test
    fun `in place reload changes of role and a new viewer never reuse the original authority`() {
        val file = QuestBookTest.File(emptyList())
        val team = QuestBookTest.Team()
        val teamId = UUID.randomUUID()
        var viewer = UUID.randomUUID()
        var rank = "member"
        var definition = Any()
        val book = QuestBook { FtbView(file, team, it, viewer, definition,
            FtbView.Access(teamId, rank, 0, false, false, "overworld")) }
        fun epoch() = book.read(null, JsonObject()).also {
            assertEquals("ready", it.payload()["status"])
            assertFalse(it.payload().toString().contains(teamId.toString()))
            assertFalse(it.payload().toString().contains(viewer.toString()))
        }.accessVersion()
        val epochs = mutableListOf(epoch())
        assertEquals(epochs.first(), epoch())
        definition = Any()
        epochs += epoch()
        rank = "officer"
        epochs += epoch()
        viewer = UUID.randomUUID()
        epochs += epoch()
        book.invalidate()
        epochs += epoch()
        assertEquals(5, epochs.toSet().size)
    }

    class UnreliableChapter {
        val codeString = "000000000000A000"
        var fail = false
        val rawTitle: String get() = if (fail) error("unreadable title") else "Page"
        val quests = listOf(QuestBookTest.Node())
    }

    class Book(val chapter: UnreliableChapter) {
        fun getVisibleChapters(team: QuestBookTest.Team) =
            if (chapter.quests.any { it.isVisible(team) }) listOf(chapter) else emptyList()
    }

    @Test
    fun `a failed chapter read cannot revoke the current actor's eligibility for unrelated work`() {
        val chapter = UnreliableChapter()
        val file = Book(chapter)
        val team = QuestBookTest.Team()
        val book = QuestBook { FtbView(file, team, it) }
        val initial = book.read(null, JsonObject())
        assertEquals("ready", initial.payload()["status"])
        chapter.fail = true
        assertEquals(mapOf("status" to "not_ready"), book.read(null, JsonObject()).payload())
        chapter.fail = false
        assertEquals(initial.accessVersion(), book.read(null, JsonObject()).accessVersion())
    }

    @Test
    fun `switching which node is visible invalidates a chapter baseline even when counts and authority match`() {
        val nodes = mutableListOf(QuestBookTest.Node(), QuestBookTest.Node(hidden = true))
        val file = QuestBookTest.File(listOf(QuestBookTest.Chapter("000000000000A000", "Page", nodes)))
        val team = QuestBookTest.Team()
        val book = QuestBook { FtbView(file, team, it) }
        val before = book.read(null, JsonObject())
        nodes.reverse()
        val swapped = book.read(null, JsonObject())
        assertEquals(before.payload(), swapped.payload())
        assertEquals(before.accessVersion(), swapped.accessVersion())
        assertNotEquals(before.deltaEpoch(), swapped.deltaEpoch())
        nodes[1] = QuestBookTest.Node(done = true)
        val progress = book.read(null, JsonObject())
        assertEquals(swapped.deltaEpoch(), progress.deltaEpoch())
        assertNotEquals(swapped.payload(), progress.payload())
    }

    @Test
    fun `identical counts do not survive team changes definition replacement or an unreadable interval`() {
        val store = ObservationStore()
        fun definition() = QuestBookTest.File(listOf(QuestBookTest.Chapter("000000000000A000", "Visible",
            listOf(QuestBookTest.Node()))))
        val solo = QuestBookTest.Team()
        var team = solo
        var file = definition()
        var online = true
        val book = QuestBook { if (online) FtbView(file, team, it) else null }
        var tick = 0L
        fun observe(base: String? = null): Map<String, Any> {
            val read = book.read(null, JsonObject())
            val identity = ObservationStore.DeltaScopeIdentity("server", "world", "overworld", "quests", "chapters",
                "owner", "companion", store.currentVersion(), read.deltaEpoch())
            val fresh = mapOf("ok" to true, "observed_at_tick" to ++tick, "quests" to read.payload())
            return store.encodeIncrementalResponse(identity, tick, base, true, fresh)
        }
        val first = observe()
        val old = first["snapshot_id"] as String
        assertEquals("unchanged", observe(old)["mode"])
        team = QuestBookTest.Team()
        val party = observe(old)
        assertEquals("full", party["mode"])
        assertEquals(first["quests"], party["quests"])
        team = solo
        val returned = observe(old)
        assertEquals("full", returned["mode"])
        file = definition()
        val reloaded = observe(returned["snapshot_id"] as String)
        assertEquals("full", reloaded["mode"])
        online = false
        val unavailable = observe(reloaded["snapshot_id"] as String)
        assertEquals(mapOf("status" to "not_ready"), unavailable["quests"])
        online = true
        assertEquals("full", observe(reloaded["snapshot_id"] as String)["mode"])
    }
}
