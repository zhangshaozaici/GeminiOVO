package io.github.zhangshaozaici.geminiovo.quest

import io.github.zhangshaozaici.geminiovo.perception.BlockHistory
import io.github.zhangshaozaici.geminiovo.quest.QuestNodesTest.Chapter
import io.github.zhangshaozaici.geminiovo.quest.QuestNodesTest.Entry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class QuestDirectionTest {
    private val chapter = Chapter("000000000000A000")
    private val file = QuestNodesTest.File(listOf(chapter))
    private val team = QuestNodesTest.Team()
    private val book = QuestBook { FtbView(file, team, it) }
    private val directions = QuestDirections(book)
    private val identity = BlockHistory.Scope("world", UUID.randomUUID(), UUID.randomUUID(), "overworld")
    private val scope = QuestDirections.Scope(identity, 1, 1, 1)

    private fun quest(code: String) = Entry(chapter, code, "Survey").apply {
        tasksAsList += Entry(chapter, code.dropLast(1) + "1", "")
        chapter.quests += this
    }

    @Test
    fun `a replayed proposal hides revoked alternatives and preserves the still valid selected line`() {
        val selected = quest("000000000000A100")
        val other = quest("000000000000A200")
        val first = directions.offer(null, scope, null, false)!!
        val chosen = first.select(selected.codeString)!!
        val next = directions.offer(null, scope, first.continuing(chosen), false)!!
        other.hidden = true
        val visible = directions.visible(null, scope, next)
        assertFalse(visible.toString().contains(other.codeString))
        assertEquals(selected.codeString, visible["direction"])
        assertTrue(directions.current(null, scope, chosen))
        selected.tasksAsList.single().progress = 1
        assertFalse(directions.current(null, scope, chosen))
        assertTrue(directions.visible(null, scope, next).isEmpty())
    }
}
