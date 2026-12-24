package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class DecisionFeedbackTest {
    @Test fun `applying unchanged and delta replaces event metadata even when the world did not change`() {
        val before = mapOf<String,Any>("mode" to "full", "snapshot_id" to "a", "cursor" to 1,
            "events" to listOf("old"), "resync_required" to true, "earliest_seq" to 1, "food" to 20)
        for (mode in listOf("unchanged","delta")) {
            val fresh = mapOf("mode" to mode,"base_id" to "a","snapshot_id" to "b","cursor" to 2,"events" to listOf("stop"))
            val merged = ObservationStore.applyIncrementalResponse(before,fresh)
            assertEquals(mapOf("cursor" to 2, "events" to listOf("stop"), "food" to 20),merged)
            val plain = ObservationStore.applyIncrementalResponse(merged,mapOf("mode" to mode))
            assertEquals(mapOf("food" to 20),plain)
        }
    }

    @Test fun `observing again can share the baseline but not a previous readers events`() {
        val cursor = EventCursor()
        val snapshot = mapOf<String,Any>("mode" to "unchanged", "snapshot_id" to "s1")
        fun read(after: String) = ServerRuntime.observeWithEvents(cursor,
            JsonParser.parseString("""{"after":$after}""").asJsonObject) { snapshot }
        cursor.publish("owner_chat",3,mapOf("text" to "stop"))
        val first = read("0")
        assertEquals(1L, first["cursor"])
        assertEquals(1,(first["events"] as List<*>).size)
        assertEquals(emptyList<Any>(),read("1")["events"])
        assertEquals("unchanged",first["mode"])
        assertFalse("events" in snapshot)
        assertEquals(true,read("7")["resync_required"])
        assertEquals("INVALID_PARAMS",read("0.5")["error_code"])
    }

    private fun args(extra: String) = JsonParser.parseString(
        """{"compact":true,"after":0,"wait_mode":"attention","wait_s":1,"job_id":"j","brief_state":true,$extra}"""
    ).asJsonObject

    @Test fun `both waits answer stock questions without an inventory round trip or counting offhand`() {
        val cursor = EventCursor()
        val state = mapOf<String,Any>("inventory_counts" to mapOf("test:a" to 12, "test:b" to 9),
            "main_counts" to mapOf("test:a" to 5, "test:b" to 9), "free_slots" to 0)
        val job = mapOf<String,Any>("ok" to true,"status" to "completed","job_id" to "j")
        cursor.publish("owner_chat", 8, mapOf("text" to "stop"))
        val input = args(""""watch_items":["test:a","test:missing"]""")
        val results = listOf(
            ServerRuntime.dispatchPlanSubmit(cursor,input,false,{job},{state},{job}),
            ServerRuntime.dispatchGetEvents(cursor,input,{error("unneeded")},{state},{job})
        )
        results.forEach {
            val brief = it["brief_state"] as Map<*,*>
            assertEquals(mapOf("test:a" to 5, "test:missing" to 0),brief["inventory_counts"])
            assertEquals(0,brief["free_slots"])
            assertFalse("main_counts" in brief)
            assertEquals(1,(it["events"] as List<*>).size)
        }
    }

    @Test fun `invalid watch cannot be accepted by an immediate or split submission`() {
        for (bad in listOf("null","[]","1","[1]","[\"item\"]","[\"test:x\",\"test:x\"]",
            (1..17).joinToString(",", "[", "]") { "\"test:x$it\"" })) {
            val input = args(""""watch_items":$bad""").apply { addProperty("wait_s",0) }
            val cursor = EventCursor()
            val submit = ServerRuntime.dispatchPlanSubmit(cursor,input,false,{error("already admitted $bad")},{emptyMap()},{null})
            assertEquals("INVALID_PARAMS",submit["error_code"])
            val poll = ServerRuntime.dispatchGetEvents(cursor,input,{emptyMap()},{emptyMap()},{null})
            assertEquals("INVALID_PARAMS",poll["error_code"])
        }
    }
}
