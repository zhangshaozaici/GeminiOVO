package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ApproachAuthorizationTest {
    @Test
    fun `plan submission exposes the two independent navigation grants to MCP callers`() {
        val submit = ServerRuntime.buildToolDefinitions().single { it["name"] == "plan_submit" }
        val schema = com.google.gson.Gson().toJsonTree(submit["inputSchema"]).asJsonObject
        val step = schema["properties"].asJsonObject["steps"].asJsonObject["items"].asJsonObject["properties"].asJsonObject
        for (flag in listOf("allow_clear", "allow_place")) {
            assertTrue(step.has(flag), flag)
            assertEquals("boolean", step[flag].asJsonObject["type"].asString)
        }
    }

    @Test
    fun `movement and interaction catalogs advertise the independent permissions accepted by the parser`() {
        val actions = ActionRegistry.describeActions(null)["actions"] as List<*>
        for (entry in actions.filterIsInstance<Map<*, *>>()) {
            val params = entry["optional_params"] as List<*>
            if ("auto_approach" in params || entry["type"] in listOf("move_to", "follow", "deliver_to_owner")) {
                assertTrue("allow_clear" in params && "allow_place" in params, entry["type"].toString())
            }
        }
        fun parse(type: String, flags: String) = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"a","type":"$type","pos":{"x":4,"y":20,"z":0}$flags}]"""
        ).asJsonArray).single()
        for (type in listOf("move_to", "open_container", "break_block", "place_block", "use_block")) {
            for (clear in listOf(null, true, false)) for (place in listOf(null, true, false)) {
                val flags = (clear?.let { ""","allow_clear":$it""" } ?: "") +
                    (place?.let { ""","allow_place":$it""" } ?: "")
                val step = parse(type, flags)
                assertNull(ActionRegistry.validate(step))
                assertEquals(clear, step.allowClear())
                assertEquals(place, step.allowPlace())
            }
        }
    }
}
