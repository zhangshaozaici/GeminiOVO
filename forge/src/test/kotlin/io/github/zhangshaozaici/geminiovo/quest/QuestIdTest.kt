package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestIdTest {
    @Test fun `chapter and quest identifiers use the same exact form as scene selection`() {
        for (key in listOf("chapter_id", "quest_id")) {
            fun query(id: String) = QuestBook.queryKey(JsonObject().apply {
                addProperty("kind", "nodes")
                addProperty(key, id)
            })
            val id = "000000000000A0B0"
            assertEquals(query(id), query(id.lowercase()))
            for (invalid in listOf(" $id", "$id ", "A0B0", "000000000000A0G0")) {
                assertThrows(IllegalArgumentException::class.java) { query(invalid) }
            }
        }
    }
}
