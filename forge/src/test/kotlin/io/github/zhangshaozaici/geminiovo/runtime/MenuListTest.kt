package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.interaction.MenuListQuery
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class MenuListTest {
    private fun key(fields: String) = ServerRuntime.normalizeObserveQueryKey(
        "menu_list", JsonParser.parseString("""{$fields}""").asJsonObject,
        BlockPosDto(0, 0, 0), null, null, null, 0
    )

    @Test fun `live menu list reads isolate filter page and list version`() {
        assertFalse(ServerRuntime.shouldCacheSameTickObserveScope("menu_list"))
        val variants = listOf("", """"query":"stripe"""", """"item_filter":"minecraft:stone_slab"""",
            """"limit":2""", """"limit":2,"offset":2""", """"list_version":"old"""")
        assertEquals(variants.size, variants.map(::key).distinct().size)
    }

    @Test fun `row selection requires an observed page and row identity with no mouse input`() {
        fun parse(fields: String) = ServerRuntime.parseSteps(JsonParser.parseString("""[{$fields}]""").asJsonArray).single()
        val base = """"type":"menu_click","control":"select_row","expected_menu_gen":7,"control_view_id":"v","page":2"""
        val valid = """$base,"row_id":"example:row""""
        val step = parse(valid)
        assertNull(ActionRegistry.validate(step))
        assertEquals(step, parse(valid.replace("menu_click", "menu_button")))
        assertNotEquals(step, parse(valid.replace("example:row", "example:other")))
        for (fields in listOf(base, """$base,"row_id":42""", valid.replace("example:row", ""),
            valid.replace("select_row", "set_page"), """$valid,"button":0""", """$valid,"slot_index":1""")) {
            val error = try { ActionRegistry.validate(parse(fields)) } catch (e: IllegalArgumentException) { e.message }
            assertNotNull(error, fields)
        }
    }

    @Test fun `duplicates outside the visible page remain ambiguous but equal display names do not`() {
        val one = MenuListQuery.Row("demo:a", "Slab", "demo:stone_slab", 2)
        val two = MenuListQuery.Row("demo:b", "Slab", "demo:stone_slab", 2)
        val query = MenuListQuery.parse(JsonParser.parseString("""{"query":"sLab","limit":1}""").asJsonObject)
        val result = query.page(listOf(one, two, one), "version")
        assertEquals(listOf(one), result["rows"])
        assertEquals(listOf("demo:a"), result["ambiguous_row_ids"])
        assertEquals(1, result["next_offset"])
        assertFalse(query.page(listOf(one, two), "version").containsKey("ambiguous_row_ids"))
    }
}
