package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PositionLayoutTest {
    private val origin = """{"x":-2,"y":65,"z":-8}"""
    private val actions = """{"type":"break_block"},{"type":"place_block","item_id":"minecraft:oak_log","auto_equip":true,"face":"up","expect_state":{"axis":"y"}}"""
    private fun batch(spec: String, body: String = actions) =
        """{"id":"area","for_each_pos":$spec,"body_steps":[$body]}"""
    private fun parse(vararg steps: String) =
        ServerRuntime.parseSteps(JsonParser.parseString(steps.joinToString(",", "[", "]")).asJsonArray)

    @Test fun `relative offsets preserve order repeats and every ordinary action parameter`() {
        val expected = parse(batch("""[{"x":0,"y":66,"z":-7},$origin,{"x":-4,"y":64,"z":-9},$origin]"""))
        val actual = parse(batch("""{"origin":$origin,"offsets":[[2,1,1],[0,0,0],[-2,-1,-1],[0,0,0]]}"""))
        assertEquals(expected, actual)
        assertNull(PlanEngine.validateSteps(actual))
    }

    @Test fun `solid region visits x then z then y in the same order as rows`() {
        val use = """{"type":"use_block","face":"up","empty_hand":true}"""
        val row = parse(batch("""{"start":$origin,"stride":{"x":1,"y":0,"z":0},"count":2}""", use))
        assertEquals(row, parse(batch("""{"origin":$origin,"size":[2,1,1]}""", use)))
        val region = parse(batch("""{"origin":$origin,"size":[2,2,2]}""", use))
        assertEquals(listOf("-2,65,-8","-1,65,-8","-2,65,-7","-1,65,-7",
            "-2,66,-8","-1,66,-8","-2,66,-7","-1,66,-7"), region.map { it.targetPos()!!.key() })
        assertNull(PlanEngine.validateSteps(region))
    }

    @Test fun `layer masks skip holes including empty rows and do not reserve actions for blanks`() {
        val mask = """{"origin":$origin,"layers":[["#.#","...","..#"],["...","##.","..."]]}"""
        val points = """[$origin,{"x":0,"y":65,"z":-8},{"x":0,"y":65,"z":-6},
            {"x":-2,"y":66,"z":-7},{"x":-1,"y":66,"z":-7}]"""
        assertEquals(parse(batch(points)), parse(batch(mask)))
        val sparse = """{"origin":$origin,"layers":[["#${".".repeat(255)}#"]]}"""
        assertEquals(4, parse(batch(sparse)).size)
    }

    @Test fun `reject a bad last cell or action across the whole batch before enqueueing`() {
        val prefix = """{"id":"first","type":"use_block","pos":$origin}"""
        val full = batch("""{"origin":$origin,"size":[16,1,8]}""")
        assertEquals(256, parse(full).size)
        assertThrows(IllegalArgumentException::class.java) { parse(prefix, full) }
        assertThrows(IllegalArgumentException::class.java) { parse(full, prefix) }
        for (layout in listOf(
            """{"origin":$origin,"offsets":[[0,0,0],[1,2,3.5]]}""",
            """{"origin":$origin,"offsets":[[0,0,0],[1,2]]}""",
            """{"origin":$origin,"offsets":[[1,2,3],[-2147483648,0,0]]}""",
            """{"origin":$origin,"offsets":[],"size":[1,1,1]}""",
            """{"origin":$origin,"size":[-1,1,1]}""",
            """{"origin":$origin,"size":[2147483647,2147483647,4]}""",
            """{"origin":$origin,"layers":[["#."],["##",".."]]}""",
            """{"origin":$origin,"layers":[["#.","#"]]}""",
            """{"origin":$origin,"layers":[["##","?X"]]}""",
            """{"origin":$origin,"layers":[["..."]]}""",
            """{"origin":$origin,"layers":[["${"#".repeat(129)}"]]}""",
            """{"start":$origin,"stride":{"x":1,"y":0,"z":0},"count":2,"layers":[["#"]]}""",
            """{"origin":{"x":29999999,"y":65,"z":0},"size":[2,1,1]}""",
            """{"origin":$origin,"offsets":[[0,0,0],[0,0,-30000000]]}""",
            """{"origin":{"x":0,"y":2047,"z":0},"layers":[["#"],["#"]]}""",
            """[$origin,{"x":-30000001,"y":0,"z":0}]""",
            """{"start":$origin,"stride":{"x":0,"y":-3000,"z":0},"count":2}"""
        )) assertThrows(IllegalArgumentException::class.java, { parse(prefix, batch(layout)) }, layout)
        for (action in listOf("""{"type":"foo"}""","""{"type":"wait"}""","""{"type":"look_at","target":$origin}""",
            """{"type":"break_block","fromStepRef":"first.pos"}""","""{"type":"loop","body_steps":[]}"""))
            assertThrows(IllegalArgumentException::class.java) {
                parse(prefix, batch("""{"origin":$origin,"layers":[["#"]]}""", action))
            }
    }
}
