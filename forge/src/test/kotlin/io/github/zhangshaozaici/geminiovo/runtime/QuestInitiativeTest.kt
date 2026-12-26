package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestInitiativeTest {
    @Test
    fun `only compatible servers teach the controller how to choose and continue a direction`() {
        fun tool(name: String, available: Boolean) = Gson().toJsonTree(
            ServerRuntime.buildToolDefinitions(available).single { it["name"] == name }).asJsonObject
        for (name in listOf("plan_submit", "get_events")) {
            assertFalse(Regex("""\bquest""").containsMatchIn(tool(name, false).toString()))
        }
        val submit = tool("plan_submit", true)["inputSchema"].asJsonObject
        val fields = submit["properties"].asJsonObject
        assertTrue(fields.has("quest_id"), "plan_submit must let the agent select an offered quest")
        assertTrue(fields["quest_id"].asJsonObject["description"].asString.contains("scene_id"))
        assertFalse(submit["required"].asJsonArray.any { it.asString == "quest_id" })
        val idle = tool("get_events", true)["description"].asString
        assertTrue(idle.contains("quests.candidates") && idle.contains("direction"))
    }
}
