package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path

class QuestInitiativeTest {
    @Test
    fun `the optional driving guide offers executable plans for two decisions`(@TempDir dir: Path) {
        val guide = Path.of("../plugin/skills/play-minecraft/quests.md")
        assertTrue(Files.isRegularFile(guide), "The compatible controller needs its on-demand guide")
        val plans = Regex("""(?s)```json\s*(.*?)\s*```""").findAll(Files.readString(guide))
            .map { JsonParser.parseString(it.groupValues[1]).asJsonObject }.filter { it.has("steps") }.toList()
        assertTrue(plans.size >= 2)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        for (plan in plans) {
            assertTrue(plan["quest_id"].asString.matches(Regex("[0-9a-fA-F]{16}")))
            assertTrue(plan["scene_id"].asString.isNotBlank())
            val result = control.submitPlan("test", plan["request_id"].asString, plan["goal"].asString,
                ServerRuntime.parseBudget(plan.getAsJsonObject("budget")), ServerRuntime.parseSteps(plan.getAsJsonArray("steps")), true)
            assertTrue(result.ok() && !result.deduplicated(), result.message())
        }
    }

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
