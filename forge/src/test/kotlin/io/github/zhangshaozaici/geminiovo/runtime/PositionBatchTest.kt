package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PositionBatchTest {
    private fun parse(text: String) = ServerRuntime.parseSteps(JsonParser.parseString(text).asJsonArray)
    private val line = """{"start":{"x":10,"y":65,"z":1},"stride":{"x":-1,"y":0,"z":0},"count":18}"""
    private fun batch(positions: String = line, body: String = """{"type":"break_block"},{"type":"place_block","item_id":"minecraft:dirt","auto_equip":true}""") =
        """[{"id":"row","for_each_pos":$positions,"body_steps":[$body]}]"""

    @Test fun `one compact submission expands to the same authorized ordinary steps in position order`() {
        val steps = parse(batch())
        assertEquals(36, steps.size)
        assertNull(PlanEngine.validateSteps(steps))
        assertEquals(36, steps.map { it.id() }.distinct().size)
        for ((index, pair) in steps.chunked(2).withIndex()) {
            assertEquals(listOf("break_block", "place_block"), pair.map { it.type() })
            assertEquals(listOf(BlockPosDto(10-index,65,1)), pair.map { it.targetPos() }.distinct())
            assertEquals("minecraft:dirt", pair.last().itemId())
            assertEquals(true, pair.last().autoEquip())
        }
        assertEquals(steps, parse(batch()))
        val points = """[{"x":1,"y":2,"z":3},{"x":5,"y":4,"z":6}]"""
        assertEquals(listOf(1,5), parse(batch(points, """{"type":"move_to","range":0.5}""")).map { it.targetPos()!!.x() })
    }

    @Test fun `never discard a malformed step or silently redirect a position`() {
        val pos = """{"x":1,"y":2,"z":3}"""
        for (bad in listOf(
            """[null,{"type":"break_block","pos":$pos}]""",
            """[{"type":"place_block","pos":[1,2,3]}]""",
            """[{"type":"move_to","pos":{"x":1.1,"y":0,"z":1}}]""",
            batch("[]"), batch(line.replace("18","0")), batch(line.replace("18","999999")),
            batch(line.replace("10","-2147483648")), batch(line.replace("-1","0")),
            batch(body = """{"type":"break_block","pos":$pos}"""),
            batch(body = """{"type":"say","text":"again"}"""),
            batch(body = """{"type":"break_block","from_step_ref":"stale.pos"}"""),
            batch(body = """{"type":"loop","body_steps":[{}]}"""),
            batch().replace("row","").trim(),
            batch().replace("for_each_pos","positions")
        )) assertThrows(IllegalArgumentException::class.java, { parse(bad) }, bad)
    }
}
