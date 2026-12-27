package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class DirectedMenuTest {
    private fun step(fields: String, type: String = "transfer_item") = ServerRuntime.parseSteps(
        JsonParser.parseString("""[{"id":"move","type":"$type",$fields}]""").asJsonArray
    ).single()

    private val view = """"expected_menu_gen":3,"slot_view_id":"view-a""""
    private val move = """"item_id":"minecraft:iron_ingot",$view,"source_slot":1,"destination_slot":45"""

    @Test fun `a directed transfer cannot silently become an automatic move or a different target`() {
        val request = step(move)
        assertNull(ActionRegistry.validate(request))
        assertNotEquals(request, step(move.replace(":45", ":46")))
        assertNotEquals(request, step(move.replace(":1,", ":2,")))
        assertNotEquals(request, step(move.replace("view-a", "view-b")))
        for (bad in listOf(move.substringBefore(",\"destination_slot\""), move.replace("\"source_slot\":1,", ""),
            move.replace("\"slot_view_id\":\"view-a\",", ""), move.replace("\"expected_menu_gen\":3,", ""),
            move.replace("view-a", " "), move.replace(":3,", ":3.5,"), move.replace(":3,", ":0,"),
            move.replace(":45", ":-1"), move.replace(":45", ":1"), move.replace(":45", ":1.8"),
            move.replace(":45", ":4294967299"), move.replace(":45", ":\"12\""), move.replace(":45", ":null"))) {
            val err = try { ActionRegistry.validate(step(bad)) } catch (e: IllegalArgumentException) { e.message }
            assertNotNull(err, bad)
        }
        assertNull(ActionRegistry.validate(step(""""item_id":"minecraft:iron_ingot"""")))
    }

    @Test fun `external slot clicks carry an exact view and cannot mix menu origins or round indices`() {
        val fields = """$view,"slot_index":4"""
        fun click(value: String) = step(value, "menu_click")
        assertNull(ActionRegistry.validate(click(fields)))
        assertNotEquals(click(fields), click(fields.replace("view-a", "view-b")))
        for (bad in listOf(fields.replace(":4", ":4.2"), fields.replace("view-a", " "),
            fields.replace(":3,", ":0,"), fields.replace(":3,", ":3.5,"), """$fields,"source_slot":2""",
            """$fields,"button":1.5""", """$fields,"confirm_ambiguous":"true"""",
            """"menu_origin":"self","slot_view_id":"view-a","self_view_id":"self","expected_menu_gen":0,"slot_index":10,"click_type":"SWAP","button":1""")) {
            val err = try { ActionRegistry.validate(click(bad)) } catch (e: IllegalArgumentException) { e.message }
            assertNotNull(err, bad)
        }
    }
}
