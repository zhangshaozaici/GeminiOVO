package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.GsonBuilder
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ObservationCostTest {
    private fun key(scope: String, json: String) = ServerRuntime.normalizeObserveQueryKey(scope,
        JsonParser.parseString(json).asJsonObject, BlockPosDto(0,64,0), null, null, null, 0)

    @Test
    fun `a compact inventory cannot mask a requested self menu`() {
        for (scope in listOf("inventory", "all")) {
            assertNotEquals(key(scope, "{}"), key(scope, """{"include_menu":true}"""))
            assertNotEquals(key(scope, "{}"), key(scope, """{"detail":"full"}"""))
        }
    }

    @Test
    fun `recipe search and page inputs identify different reads`() {
        for (scope in listOf("recipes", "all")) {
            val keys = listOf("{}", """{"query":"axe"}""", """{"limit":1}""", """{"offset":2}""").map { key(scope, it) }
            assertEquals(4, keys.distinct().size)
        }
    }

    @Test
    fun `summarized actions cannot share a cached full response`() {
        assertNotEquals(key("actions", """{"detail":"summary"}"""), key("actions", """{"detail":"full"}"""))
    }

    @Test
    fun `compact defaults retain the full type list and exact action help`() {
        fun args(s: String) = JsonParser.parseString(s).asJsonObject
        assertFalse(ServerRuntime.includeInventoryMenu(args("{}")))
        assertTrue(ServerRuntime.includeInventoryMenu(args("""{"include_menu":true}""")))
        assertTrue(ServerRuntime.includeInventoryMenu(args("""{"detail":"full"}""")))
        assertTrue(ServerRuntime.summarizeActions(args("{}")))
        assertFalse(ServerRuntime.summarizeActions(args("""{"query":"harvest_blocks"}""")))
        val gson = GsonBuilder().serializeNulls().create()
        val full = gson.toJson(ActionRegistry.describeActions(null)).toByteArray().size
        val compact = ActionRegistry.describeActions(null, true)
        val bytes = gson.toJson(compact).toByteArray().size
        val types = (compact["actions"] as List<*>).map { (it as Map<*, *>)["type"] }.toSet()
        assertEquals(ActionRegistry.allTypes(), types)
        assertTrue(bytes < full / 5)
        println("actions JSON full=$full summary=$bytes bytes")
        val page = ServerRuntime.RecipePageRequest.from(args("""{"query":" AXE ","offset":4,"limit":2}"""))
        assertEquals("axe", page.query())
        assertEquals(4, page.offset())
        assertEquals(2, page.limit())
    }
}
