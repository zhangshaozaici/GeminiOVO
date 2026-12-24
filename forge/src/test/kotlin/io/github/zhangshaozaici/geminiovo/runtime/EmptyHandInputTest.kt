package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class EmptyHandInputTest {
    private fun steps(fields: String, type: String = "use_block") =
        ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"press","type":"$type","pos":{"x":1,"y":64,"z":2},$fields}]"""
        ).asJsonArray)

    @Test fun `empty hand repeat and ordinary repeat cannot share request identity`() {
        val ordinary = steps(""""use_ticks":40""")
        val empty = steps(""""use_ticks":40,"empty_hand":true""")
        assertNull(PlanEngine.validateSteps(empty))
        assertNotEquals(ordinary, empty)
        assertEquals(true, ActionRegistry.canonicalizeDefaults(empty.single()).rawExtras()["empty_hand"])
        assertNull(PlanEngine.validateSteps(steps(""""item_id":"minecraft:stick","hand":"off_hand"""")))
    }

    @Test fun `invalid hand requests cannot silently use the currently held item`() {
        for (extra in listOf(
            """"empty_hand":true,"hand":"off_hand"""", """"empty_hand":true,"item_id":"minecraft:stick"""",
            """"empty_hand":true,"item_tag":"minecraft:logs"""", """"empty_hand":"true"""",
            """"empty_hand":null""", """"empty_hand":1""", """"item_id":"#minecraft:logs""""
        )) {
            assertNotNull(PlanEngine.validateSteps(steps(extra)), extra)
        }
        assertNotNull(PlanEngine.validateSteps(steps(""""empty_hand":true""", "place_block")))
    }
}
