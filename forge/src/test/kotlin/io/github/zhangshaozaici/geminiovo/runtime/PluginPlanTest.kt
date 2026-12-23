package io.github.zhangshaozaici.geminiovo.runtime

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

class PluginPlanTest {
    @Test
    fun `driving examples are accepted by the production plan parser and submit validation`(@TempDir dir: Path) {
        val path = Path.of("../plugin/skills/play-minecraft/SKILL.md")
        val samples = Regex("""(?s)```json\s*(.*?)\s*```""").findAll(Files.readString(path))
            .map { JsonParser.parseString(it.groupValues[1]).asJsonObject }.filter { it.has("steps") }.toList()
        assertTrue(samples.isNotEmpty(), "$path needs an executable plan example")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        for (example in samples) {
            val steps = ServerRuntime.parseSteps(example.getAsJsonArray("steps"))
            val limits = ServerRuntime.parseBudget(example.getAsJsonObject("budget"))
            val result = control.submitPlan("test", example["request_id"].asString, example["goal"].asString,
                limits, steps, true, example["priority"]?.asString ?: "normal")
            assertTrue(result.ok(), "$path rejected by plan_submit: ${result.message()}")
        }
    }
}
