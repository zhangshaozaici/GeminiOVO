package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class CompactSessionTest {
    private val gson = Gson()

    @Test fun `a previous server's observation id cannot be silently recycled by the next one`() {
        fun snapshot(store: ObservationStore, instance: String, tick: Long, base: String? = null) =
            store.encodeIncrementalResponse(ObservationStore.DeltaScopeIdentity(instance,"w","d","inventory","q","o","c",1L,""),
                tick,base,true,mapOf("ok" to true,"inventory" to listOf(instance)))
        val old = snapshot(ObservationStore(),"first",1)
        val now = ObservationStore()
        snapshot(now,"second",1)
        val reply = snapshot(now,"second",2,old["snapshot_id"] as String)
        assertEquals("full",reply["mode"])
        assertEquals(listOf("second"),reply["inventory"])
    }

    @Test fun `both wait paths keep owner interrupts and delivery while dropping repeated inventory`() {
        val cursor = EventCursor(1)
        val state = mapOf<String,Any>("position" to mapOf("x" to 1), "stopped" to false,
            "inventory_counts" to (1..36).associate { "minecraft:test_item_$it" to 64 })
        val receipt = mapOf("received" to 1, "target" to 3, "remaining" to 2, "pending" to 1)
        val job = mapOf<String,Any>("job_id" to "abc", "plan_rev" to 7,"status" to "paused",
            "delivery" to receipt, "pause_reason" to "delivery_unconfirmed")
        cursor.publish("owner_chat", 8, mapOf("text" to "stop"))
        fun replies(compact: Boolean): List<Map<String,Any>> {
            val args = JsonParser.parseString("""{"wait_s":1,"after":0,"wait_mode":"attention","job_id":"abc","summary":true,"brief_state":true,"compact":$compact}""").asJsonObject
            return listOf(ServerRuntime.dispatchPlanSubmit(cursor,args,false,{job + ("ok" to true)}, {state}, {job}),
                ServerRuntime.dispatchGetEvents(cursor,args,{error("unexpected full state")},{state},{job}))
        }
        for ((full,small) in replies(false).zip(replies(true))) {
            assertEquals(full["events"],small["events"])
            assertEquals(full["cursor"],small["cursor"])
            assertTrue((small["events"] as List<*>).isNotEmpty())
            val brief = small["brief_state"] as Map<*,*>
            assertEquals(false, brief["stopped"])
            assertEquals(receipt,(brief["job"] as Map<*,*>)["delivery"])
            assertFalse("inventory_counts" in brief)
            assertTrue(gson.toJson(small).length < gson.toJson(full).length / 2)
        }
        assertTrue("inventory_counts" in state)
    }

    @Test fun `block state details cannot reuse a summary and delta discovery reaches the controller`() {
        fun key(detail: String) = ServerRuntime.normalizeObserveQueryKey("blocks",
            JsonParser.parseString("""{"scope":"blocks","detail":"$detail"}""").asJsonObject,
            BlockPosDto(1,2,3),null,null,null,0L)
        assertNotEquals(key("full"),key("summary"))
        val tools = ServerRuntime.buildToolDefinitions().associateBy { it["name"] }
        val observe = tools.getValue("observe")["description"].toString()
        for (param in listOf("want_delta","base_id","snapshot_id")) assertTrue(param in observe, param)
        for (tool in listOf("plan_submit","get_events")) assertTrue("compact" in gson.toJson(tools.getValue(tool)))
    }
}
