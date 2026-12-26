package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class BlockButtonTest {
    private fun click(fields: String = "", type: String = "use_block") =
        ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"tap","type":"$type","pos":{"x":1,"y":64,"z":2},"face":"north"$fields}]"""
        ).asJsonArray).single()

    @Test fun `one block input accepts both buttons and the legacy left tap has the same identity`() {
        val left = click(""","button":"left"""")
        assertEquals("use_block", left.type())
        assertEquals(click(type = "left_click_block"), left)
        assertNotEquals(left, click())
        assertEquals(click(), click(""","button":"right""""))
        assertNull(ActionRegistry.validate(left))
    }
}
