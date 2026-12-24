package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class LocalConditionFilterTest {
    private fun validate(type: String, condition: String, fields: String): String? {
        val inputs = when (type) {
            "loop" -> """"condition":"$condition","body_steps":[{"id":"work","type":"wait","ticks":1}]"""
            "branch" -> """"condition":"$condition","then_steps":[{"id":"work","type":"wait","ticks":1}]"""
            else -> """"wake_on":"$condition","ticks":10"""
        }
        val json = """[{"id":"check","type":"$type",$inputs,$fields}]"""
        return PlanEngine.validateSteps(ServerRuntime.parseSteps(JsonParser.parseString(json).asJsonArray))
    }

    private fun block(id: String) = """"pos":{"x":1,"y":64,"z":2},"block_ids":["$id"]"""

    @Test fun `unsupported targets cannot turn into a confirmed absence under negation`() {
        val cases = listOf(
            "block_present" to block("stone"),
            "block_present" to block("minecraft:air"),
            "block_present" to block("minecraft:cave_air"),
            "block_present" to block("minecraft:void_air"),
            "drop_present" to """"item_id":"coal"""",
            "drop_present" to """"item_tag":"#"""",
            "drop_present" to """"item_tag":"tag:logs"""",
            "entity_present" to """"entity_type":"pig"""",
            "entity_present" to """"entity_uuid":"invalid""""
        )
        for (type in listOf("branch", "loop")) for (prefix in listOf("", "!")) {
            for ((condition, fields) in cases) {
                assertNotNull(validate(type, prefix + condition, fields), "$type $prefix$condition $fields")
            }
        }
    }

    @Test fun `namespaced targets and legacy wait submissions still validate`() {
        assertNull(validate("branch", "!block_present", block("minecraft:stone")))
        assertNull(validate("branch", "drop_present", """"item_tag":"#minecraft:logs""""))
        assertNull(validate("loop", "!drop_present", """"item_tag":"tag:example:stones""""))
        assertNull(validate("loop", "entity_present", """"entity_uuid":"00000000-0000-0000-0000-000000000001""""))
        assertNull(validate("wait", "block_present", block("stone")))
    }
}
