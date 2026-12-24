package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class InitiativeTest {
    @Test fun `only a new decision wakes and an old scene cannot survive a stop, owner switch or another job`() {
        val idle = IdleScene()
        val owner = UUID.randomUUID()
        val feet = BlockPosDto(0, 64, 0)
        val quiet = IdleScene.Facts(feet, 42L, 0, mapOf("night" to false))
        val supply = IdleScene.Facts(feet, 42L, 0, quiet.signals() + ("drops" to mapOf("test:material" to 3)))
        val original = idle.change(quiet, owner, 1, 1)!!["scene_id"] as String
        assertFalse(idle.due(20))
        assertTrue(idle.due(21))
        assertNull(idle.change(quiet,owner,1,21))
        assertTrue(idle.current(original,owner,1,quiet))
        assertFalse(idle.current(original,owner,1,supply))
        val fresh = idle.change(supply,owner,1,41)!!["scene_id"] as String
        assertFalse(idle.current(original,owner,1,supply))
        assertFalse(idle.current(fresh,UUID.randomUUID(),1,supply))
        assertFalse(idle.current(fresh,owner,2,supply))
        assertTrue(idle.current(fresh,owner,1,supply))
        assertFalse(idle.current(fresh,owner,1,IdleScene.Facts(feet,43L,0,supply.signals())))
        assertFalse(idle.current(fresh,owner,1,IdleScene.Facts(BlockPosDto(3,64,2),42L,0,supply.signals())))
        idle.consume()
        assertFalse(idle.current(fresh,owner,1,supply))
        assertNull(idle.change(supply,owner,1,61))
        idle.invalidate()
        assertFalse(idle.current(fresh,owner,1,supply))
        assertNotNull(idle.change(supply,owner,1,62))
    }

    @Test fun `the enabled controller reacts to the environment but normal job waits keep their scope`() {
        events.publish("idle_scene", 1, emptyMap())
        val ordinary = ServerRuntime.dispatchGetEvents(events,JsonParser.parseString(
            """{"wait_mode":"attention","brief_state":true,"after":0}""").asJsonObject,
            { error("not needed") }, { error("must not attach state") }, { null })
        assertFalse(ordinary.containsKey("brief_state"))
        val relevant = events.publish("owner_chat", 2, mapOf("text" to "stop"))
        val response = waitForScene()
        assertEquals(relevant.seq(),response["cursor"])
        assertEquals(2,(response["events"] as List<*>).size)
    }

    private val events = EventCursor()
    private fun waitForScene(params: String = "") = ServerRuntime.dispatchGetEvents(events,
        JsonParser.parseString("""{"wait_mode":"initiative","after":0,"compact":true,"wait_s":0$params}""").asJsonObject,
        { error("unexpected status lookup") }, { mapOf<String,Any>("health" to 15) }, { null })

    @Test fun `an idle situation gives the controller a decision point without a chat message`() {
        events.publish("idle_scene", 4, mapOf("drops" to mapOf("example:material" to 4)))
        val result = waitForScene()
        assertEquals(15, (result["brief_state"] as? Map<*,*>)?.get("health"))
        assertEquals(1L, result["cursor"])
        assertTrue(ServerRuntime.shouldIncrementModelWakeupForGetEvents(
            JsonParser.parseString("""{"wait_mode":"initiative"}""").asJsonObject,result))
        assertFalse(EventCursor.isAttentionType("idle_scene"))
    }

    @Test fun `active jobs and initiative do not share wakeups`() {
        assertEquals("INVALID_PARAMS",waitForScene(""","job_id":"busy"""")["error_code"])
        assertFalse(waitForScene().containsKey("brief_state"))
        events.publish("owner_chat", 2, mapOf("text" to "stop"))
        assertTrue(waitForScene().containsKey("brief_state"))
    }
}
