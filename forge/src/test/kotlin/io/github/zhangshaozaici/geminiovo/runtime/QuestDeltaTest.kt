package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonObject
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestDeltaTest {
    @Test
    fun `lost visibility replaces the page without disclosing removed ids and preserves only current events`() {
        val store = ObservationStore()
        val cursor = EventCursor()
        val scope = ObservationStore.DeltaScopeIdentity("a", "w", "d", "quests", "nodes", "o", "c", 1, "v")
        fun read(tick: Long, after: Long, base: String? = null, hidden: Boolean = false) =
            ServerRuntime.observeWithEvents(cursor, JsonObject().apply { addProperty("after", after) }) {
                val nodes = List(8) { mapOf("quest_id" to "node-$it", "title" to "Task $it") }
                val page = mapOf("status" to "ready", "truncated" to true, "nodes" to nodes.drop(if (hidden) 1 else 0))
                store.encodeIncrementalResponse(scope, tick, base, true,
                    mapOf("ok" to true, "observed_at_tick" to tick, "quests" to page))
            }
        cursor.publish("owner_chat", 1, mapOf("text" to "before"))
        val first = read(1, 0)
        cursor.publish("owner_chat", 2, mapOf("text" to "stop"))
        val same = read(2, 1, first["snapshot_id"] as String)
        assertEquals("unchanged", same["mode"])
        assertEquals(2L, same["cursor"])
        assertTrue(same["events"].toString().contains("stop"))
        assertFalse(same.toString().contains("before"))
        val restricted = read(3, 2, same["snapshot_id"] as String, hidden = true)
        assertFalse(restricted.toString().contains("node-0"))
        assertEquals("full", restricted["mode"])
        assertEquals(emptyList<Any>(), restricted["events"])
        val missing = read(4, 100, "lost", hidden = true)
        assertEquals("full", missing["mode"])
        assertEquals(true, missing["resync_required"])
        assertEquals(2L, missing["cursor"])
        assertEquals(restricted["quests"], missing["quests"])
    }

    @Test
    fun `one progress change sends only that visible row and round trips on a paged read`() {
        val store = ObservationStore()
        for ((listKey, idKey) in listOf("chapters" to "id", "nodes" to "quest_id")) {
            val scope = ObservationStore.DeltaScopeIdentity("server", "world", "overworld", "quests",
                listKey, "owner", "companion", store.currentVersion(), "active")
            fun page(tick: Long, completed: Boolean) = mapOf(
                "ok" to true, "observed_at_tick" to tick, "snapshot_version" to store.currentVersion(),
                "quests" to mapOf("status" to "ready", "truncated" to true, "next_offset" to 8,
                    listKey to List(8) { i -> mapOf(idKey to "entry-$i", "title" to "Lesson $i",
                        "completed" to (i == 3 && completed)) }))
            val first = store.encodeIncrementalResponse(scope, 1, null, true, page(1, false))
            assertEquals("full", first["mode"])
            val unchanged = store.encodeIncrementalResponse(scope, 2, first["snapshot_id"] as String, true, page(2, false))
            assertEquals("unchanged", unchanged["mode"])
            val held = ObservationStore.applyIncrementalResponse(first, unchanged) +
                mapOf("snapshot_id" to unchanged["snapshot_id"])
            val delta = store.encodeIncrementalResponse(scope, 3, unchanged["snapshot_id"] as String, true, page(3, true))
            assertEquals("delta", delta["mode"])
            assertTrue(Gson().toJson(delta).contains("Lesson 3"))
            assertFalse(Gson().toJson(delta).contains("Lesson 4"))
            assertEquals(page(3, true), ObservationStore.applyIncrementalResponse(held, delta))
            assertThrows(IllegalArgumentException::class.java) { ObservationStore.applyIncrementalResponse(first, delta) }
        }
    }
}
