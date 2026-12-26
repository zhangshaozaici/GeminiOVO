package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class LeftClickBlockTest {
    private fun click(extra: String) = ServerRuntime.parseSteps(JsonParser.parseString(
        """[{"id":"tap","type":"left_click_block","pos":{"x":1,"y":64,"z":2},$extra}]"""
    ).asJsonArray)

    @Test fun `single left click is discoverable and distinct areas are distinct requests`() {
        val actions = ActionRegistry.describeActions("left_click_block")["actions"] as List<*>
        assertEquals(1, actions.size)
        val top = click(""""face":"north","aim":{"u":0.5,"v":0.75},"empty_hand":true,"sneak":true""")
        val bottom = click(""""face":"north","aim":{"u":0.5,"v":0.25},"item_id":"minecraft:stick"""")
        assertNull(PlanEngine.validateSteps(top))
        assertNull(PlanEngine.validateSteps(bottom))
        assertNotEquals(top, click(""""face":"north","aim":{"u":0.5,"v":0.25},"empty_hand":true,"sneak":true"""))
    }
    @Test fun `left tap cannot silently accept a different hand or sustained input`() {
        for (invalid in listOf(
            """"hand":"off_hand"""", """"use_ticks":2""", """"end_mode":"hold"""",
            """"empty_hand":true,"item_id":"minecraft:stick"""", """"item_tag":"minecraft:logs"""",
            """"face":"side"""", """"empty_hand":"true""""
        )) assertNotNull(PlanEngine.validateSteps(click(invalid)), invalid)
        assertThrows(IllegalArgumentException::class.java) { click(""""aim":{"u":0.3,"v":0.5}""") }
    }
}
