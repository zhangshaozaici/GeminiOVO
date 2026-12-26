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

    @Test fun `batches normalize the left tap and keep the aim and hand on every target`() {
        fun batch(button: String) = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"row","for_each_pos":[{"x":1,"y":64,"z":2},{"x":2,"y":64,"z":2}],
              "body_steps":[{$button,"face":"north","aim":{"u":0.5,"v":0.8},"empty_hand":true}]}]
        """).asJsonArray)
        val taps = batch(""""type":"use_block","button":"left"""")
        assertEquals(2, taps.size)
        assertNull(PlanEngine.validateSteps(taps))
        assertEquals(batch(""""type":"left_click_block""""), taps)
        assertNotEquals(batch(""""type":"use_block""""), taps)
        assertTrue(taps.all { it.leftClickBlock() && it.rawExtras()["empty_hand"] == true && "aim" in it.rawExtras() })
    }

    @Test fun `unknown or conflicting buttons cannot fall back to a right click`() {
        for (invalid in listOf("0", "null", "false", "\"middle\"", "{}", "[\"left\"]")) {
            assertThrows(IllegalArgumentException::class.java) { click(""","button":$invalid""") }
        }
        assertThrows(IllegalArgumentException::class.java) { click(""","button":"right"""", "left_click_block") }
        for (invalid in listOf(""""hand":"off_hand"""", """"use_ticks":20""", """"auto_equip":true,"item_id":"minecraft:stick"""")) {
            assertNotNull(ActionRegistry.validate(click(""","button":"left",$invalid""")))
        }
    }

    @Test fun `block button choices are visible on the existing action and allow numeric menu buttons`() {
        val index = ActionRegistry.describeActions(null, true)["actions"] as List<*>
        val blocks = index.map { it as Map<*, *> }.single { it["type"] == "use_block" }
        assertEquals(listOf("right", "left"), blocks["buttons"])
        assertFalse(index.any { (it as Map<*, *>)["type"] == "left_click_block" })
        val help = (ActionRegistry.describeActions("use_block", true)["actions"] as List<*>).single() as Map<*, *>
        assertTrue("button" in help["optional_params"] as List<*>)
        assertEquals("right", (help["defaults"] as Map<*, *>)["button"])
        val plan = ServerRuntime.buildToolDefinitions().single { it["name"] == "plan_submit" }
        val schema = com.google.gson.Gson().toJsonTree(plan["inputSchema"]).asJsonObject
        val fields = schema["properties"].asJsonObject["steps"].asJsonObject["items"].asJsonObject["properties"].asJsonObject
        val buttons = fields["button"].asJsonObject["oneOf"].asJsonArray.map { it.asJsonObject }
        assertEquals(listOf("right", "left"), buttons.single { it.has("enum") }["enum"].asJsonArray.map { it.asString })
        assertTrue(buttons.any { it["type"].asString == "integer" })
        assertEquals(2, click(""","button":2""", "menu_click").button())
    }
}
