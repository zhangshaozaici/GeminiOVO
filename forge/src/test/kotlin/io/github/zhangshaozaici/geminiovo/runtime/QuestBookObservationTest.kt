package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestBookObservationTest {
    @Test
    fun `only a compatible server advertises chapters through the existing observe tool`() {
        val ordinary = ServerRuntime.buildToolDefinitions()
        val optional = Regex("""\b(quests?|chapters?|ftbquests)\b""", RegexOption.IGNORE_CASE)
        assertFalse(optional.containsMatchIn(Gson().toJson(ordinary)))
        val available = ServerRuntime.buildToolDefinitions(true)
        assertEquals(ordinary.map { it["name"] }, available.map { it["name"] })
        val observe = available.single { it["name"] == "observe" }
        val properties = Gson().toJsonTree(observe["inputSchema"]).asJsonObject["properties"].asJsonObject
        assertTrue("quests" in properties["scope"].asJsonObject["enum"].asJsonArray.map { it.asString })
        assertTrue("chapters" in properties["kind"].asJsonObject["enum"].asJsonArray.map { it.asString })
        assertFalse(optional.containsMatchIn(Gson().toJson(ServerRuntime.buildToolDefinitions(false))))
    }

    @Test
    fun `different chapter pages cannot share a previous read`() {
        fun key(json: String) = ServerRuntime.normalizeObserveQueryKey("quests",
            JsonParser.parseString(json).asJsonObject, BlockPosDto(0,64,0), null, null, null, 0)
        assertEquals(3, listOf("{}", """{"offset":1}""", """{"limit":1}""").map(::key).distinct().size)
        assertEquals(key("{}"), key("""{"kind":"chapters","limit":8,"offset":0,"after":123}"""))
        assertFalse(ServerRuntime.shouldCacheSameTickObserveScope("quests"))
    }
}
