package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class MenuInputTest {
    @Test fun `named menu controls share the click action and request identity without slot defaults`() {
        fun turn(type: String) = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"type":"$type","control":"set_page","control_view_id":"view-1","expected_menu_gen":1,"page":2}]
        """).asJsonArray).single()
        val step = turn("menu_button")
        assertEquals("menu_click", step.type())
        assertEquals(step, turn("menu_click"))
        assertNull(ActionRegistry.canonicalizeDefaults(step).clickType())
        assertNull(ActionRegistry.validate(step))
        val actions = ActionRegistry.describeActions("menu_click")["actions"] as List<*>
        assertTrue("slot_index|control" in (actions.single() as Map<*, *>)["required_params"] as List<*>)
    }
}
