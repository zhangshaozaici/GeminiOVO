package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.control.RequestDedupIndex
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class SpaceObservationTest {
    @Test
    fun `ordinary clients can discover ordered space checks without any extension`() {
        val observe = ServerRuntime.buildToolDefinitions().single { it["name"] == "observe" }
        val props = Gson().toJsonTree(observe["inputSchema"]).asJsonObject["properties"].asJsonObject
        assertTrue("space" in props["scope"].asJsonObject["enum"].asJsonArray.map { it.asString })
        assertTrue(props.has("for_each_pos"))
        assertEquals(setOf("stand", "place"), props["space_for"].asJsonObject["enum"].asJsonArray.map { it.asString }.toSet())
    }

    @Test
    fun `live checks isolate decision, order and resume offset across incremental reads`() {
        fun key(points: String, more: String = "", use: String = "stand") =
            ServerRuntime.normalizeObserveQueryKey("space",
                JsonParser.parseString("""{"for_each_pos":$points,"space_for":"$use"$more}""").asJsonObject,
                BlockPosDto(0,64,0), null, null, null, 0)
        val a = """{"x":1,"y":64,"z":0}"""
        val b = """{"x":2,"y":64,"z":0}"""
        val pair = "[$a,$b]"
        assertEquals(5, listOf(key(pair), key("[$b,$a]"), key(pair, use = "place"),
            key(pair, ""","offset":1"""), key(pair, ""","limit":1""")).distinct().size)
        assertEquals(key(pair), key(pair, ""","after":23,"compact":true"""))
        assertFalse(ServerRuntime.shouldCacheSameTickObserveScope("space"))
    }

    @Test
    fun `bad or oversized layouts and unrecognized conditions cannot grant even the first position`() {
        val origin = """{"x":0,"y":64,"z":0}"""
        val request = """"space_for":"stand","for_each_pos":"""
        val valid = """$request[$origin]"""
        for (spec in listOf("", """"space_for":"stand"""", """$request[]""",
            """$request{"origin":$origin,"size":[257,1,1]}""",
            """$request{"origin":$origin,"layers":[["#${".".repeat(8192)}"]]}""",
            """${request}[$origin,{"x":129,"y":64,"z":0}],"limit":1""",
            """${request}[$origin,{"x":-2147483648,"y":64,"z":0}],"limit":1""",
            """$valid,"limit":33""", """$valid,"limit":0""", """$valid,"offset":-1""",
            """$valid,"offset":1""", """$valid,"item_filter":"stone"""", valid.replace("stand", "anything"))) {
            assertThrows(IllegalArgumentException::class.java, {
                ServerRuntime.normalizeObserveQueryKey("space", JsonParser.parseString("{$spec}").asJsonObject,
                    BlockPosDto(0,64,0), null, null, null, 0)
            }, spec.take(80))
        }
    }

    @Test
    fun `placing a batch can require the observed dry floor and cannot silently drop that condition`() {
        fun parse(request: String) = ServerRuntime.parseSteps(JsonParser.parseString(request).asJsonArray)
        val batch = """[{"id":"area","for_each_pos":{"origin":{"x":1,"y":64,"z":2},"size":[2,1,1]},
            "body_steps":[{"type":"place_block","face":"up","item_id":"minecraft:bricks","require_space":true}]}]"""
        val steps = parse(batch)
        assertNull(PlanEngine.validateSteps(steps))
        assertEquals(listOf(true, true), steps.map { ActionRegistry.canonicalizeDefaults(it).rawExtras()["require_space"] })
        assertTrue(Gson().toJson(ActionRegistry.describeActions("place_block")).contains("require_space"))
        fun signature(s: String) = RequestDedupIndex.computePayloadSignature("world", null, null, null, parse(s))
        assertNotEquals(signature(batch), signature(batch.replace("true", "false")))
        for (invalid in listOf(batch.replace("true", "1"), batch.replace("place_block", "use_block"),
            batch.replace("up", "east"), batch.replace(""""face":"up",""", ""))) {
            assertThrows(IllegalArgumentException::class.java) { parse(invalid) }
        }
    }

    @Test
    fun `the published guarded placement example is accepted as written`() {
        val actions = Gson().toJsonTree(ActionRegistry.describeActions("place_block")).asJsonObject["actions"].asJsonArray
        val example = actions.single().asJsonObject["example"]
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("[$example]").asJsonArray)
        assertNull(PlanEngine.validateSteps(steps))
        assertEquals("up", steps.single().face())
        assertEquals(true, steps.single().rawExtras()["require_space"])
    }
}
