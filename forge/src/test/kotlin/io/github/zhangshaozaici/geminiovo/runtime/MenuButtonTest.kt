package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class MenuButtonTest {
    private fun parse(fields: String, type: String = "menu_button") = ServerRuntime.parseSteps(
        JsonParser.parseString("""[{"id":"go","type":"$type",$fields}]""").asJsonArray
    ).single()

    private val view = """"control":"set_page","expected_menu_gen":7,"control_view_id":"view-1""""

    @Test fun `named controls reject raw buttons and malformed permissions or targets`() {
        fun rejected(fields: String, type: String = "menu_button") {
            val error = try { ActionRegistry.validate(parse(fields, type)) }
                catch (e: IllegalArgumentException) { e.message }
            assertNotNull(error, fields)
        }
        val ok = """$view,"page":2"""
        for (extra in listOf(""""slot_index":0""", """"button":3""", """"click_type":"PICKUP"""",
            """"menu_origin":"self"""", """"button_id":100""", """"pos":{"x":0,"y":0,"z":1}"""))
            rejected("$ok,$extra")
        for (page in listOf("0", "-3", "2.5", "null", "\"1\"", "4294967297"))
            rejected("""$view,"page":$page""")
        for (gen in listOf("null", "0", "-4", "7.9", "\"7\"", "18446744073709551623"))
            rejected(ok.replace(":7,", ":$gen,"))
        rejected(ok.replace("set_page", "take_book"))
        rejected(ok.replace("view-1", "  "))
        rejected("""$ok,"slot_index":0""", "menu_click")
        assertNull(ActionRegistry.validate(parse(""""slot_index":0,"button":1""", "menu_click")))
    }

    @Test fun `observed page requests validate and bind the view and target to request identity`() {
        val step = parse("""$view,"page":3""")
        assertNull(ActionRegistry.validate(step))
        assertNotEquals(step, parse("""$view,"page":2"""))
        assertNotEquals(step, parse("""$view,"page":3""".replace("view-1", "view-2")))
        val actions = ActionRegistry.describeActions("menu_button")["actions"] as List<*>
        val args = (actions.single() as Map<*, *>)["required_params"] as List<*>
        assertEquals(setOf("control", "expected_menu_gen", "control_view_id", "page"), args.toSet())
    }
}
