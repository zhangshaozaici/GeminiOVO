package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ContainerInputTest {
    private fun open(fields: String) = ServerRuntime.parseSteps(JsonParser.parseString(
        """[{"id":"open","type":"open_container","pos":{"x":0,"y":64,"z":1},$fields}]"""
    ).asJsonArray)

    @Test fun `opening empty handed requires explicit unambiguous permission to free the main hand`() {
        val empty = open(""""empty_hand":true""")
        assertNull(PlanEngine.validateSteps(empty))
        assertEquals(true, ActionRegistry.canonicalizeDefaults(empty.single()).rawExtras()["empty_hand"])
        assertNotEquals(empty, open(""""empty_hand":false"""))
        for (extra in listOf(
            """"empty_hand":true,"hand":"off_hand"""", """"empty_hand":true,"item_id":"minecraft:stick"""",
            """"empty_hand":true,"item_tag":"minecraft:logs"""", """"empty_hand":"true"""",
            """"empty_hand":1""", """"empty_hand":null"""
        )) assertNotNull(PlanEngine.validateSteps(open(extra)), extra)
    }
}
