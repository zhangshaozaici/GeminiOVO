package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestScopeTest {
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
