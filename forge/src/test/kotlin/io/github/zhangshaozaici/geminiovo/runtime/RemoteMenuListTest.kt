package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class RemoteMenuListTest {
    @Test fun `remote inventory and menu choices never share an observation baseline`() {
        fun key(source: String) = ServerRuntime.normalizeObserveQueryKey(
            "menu_list", JsonParser.parseString("""{"source":"$source","query":"redstone"}""").asJsonObject,
            BlockPosDto(0, 0, 0), null, null, null, 0
        )
        assertNotEquals(key("menu"), key("remote"))
        assertThrows(IllegalArgumentException::class.java) { key("block_item_handler") }
    }
}
