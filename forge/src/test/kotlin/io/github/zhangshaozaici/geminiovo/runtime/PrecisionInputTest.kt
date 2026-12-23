package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PrecisionInputTest {
    private fun parse(fields: String, type: String = "place_block") = ServerRuntime.parseSteps(JsonParser.parseString(
        """[{"id":"p","type":"$type","pos":{"x":2,"y":1,"z":-3},$fields}]"""
    ).asJsonArray).single()

    @Test fun `requested click area survives parsing and changes request identity`() {
        val high = parse(""""face":"north","aim":{"u":0.5,"v":0.8},"expect_state":{"axis":"x"}""")
        val low = parse(""""face":"north","aim":{"u":0.5,"v":0.2},"expect_state":{"axis":"x"}""")
        assertNotEquals(high, low)
        assertTrue(high.rawExtras().containsKey("expect_state"))
    }

    @Test fun `invalid constraints cannot silently become automatic clicks`() {
        for (bad in listOf("null", "{}", """{"u":1.1,"v":0}""", """{"v":0.9}""",
            """{"yaw":0,"yaw_tolerance":-1}""", """{"tolerance":0.5}""", """{"pitch":100}""",
            """{"u":0.1,"v":"0.5"}""", """{"ywa":15}""")) {
            assertThrows(IllegalArgumentException::class.java, { parse(""""face":"north","aim":$bad""") }, bad)
        }
        assertThrows(IllegalArgumentException::class.java) { parse(""""aim":{"u":0.1,"v":0.8}""") }
        assertThrows(IllegalArgumentException::class.java) { parse(""""aim":{"yaw":30}""", "move_to") }
        assertThrows(IllegalArgumentException::class.java) { parse(""""expect_state":{"facing":false}""") }
    }

    @Test fun `small corrections settle progressively without jumping a full eight degrees`() {
        val a = FacingArbitrator()
        val first = a.step(1, 179f, 0f, -173f, 6f, FacingOwner.AIM, 0.35f, 22f, 22f)
        assertTrue(FacingArbitrator.wrapDegrees(first.yaw() - 179f) in 1f..7f)
        assertTrue(first.pitch() in 1f..5f)
    }
}
