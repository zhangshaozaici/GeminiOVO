package io.github.zhangshaozaici.geminiovo.quest

import io.github.zhangshaozaici.geminiovo.quest.QuestNodesTest.Entry
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestRequirementsTest {
    private val q = OfferedQuest()
    private fun offer() = q.directions.offer(null, q.scope, null, false)

    @Test fun `the fifth requirement can invalidate work even while the displayed gaps stay the same`() {
        repeat(5) { q.addTask() }
        val first = offer()!!
        val selected = first.select(q.target.codeString)!!
        val summary = (q.directions.visible(null, q.scope, first)["candidates"] as List<*>).single() as Map<*, *>
        assertEquals(4, (summary["tasks"] as List<*>).size)
        assertEquals(true, summary["tasks_truncated"])
        assertTrue(q.directions.current(null, q.scope, selected))
        q.target.tasksAsList[4].apply { progress = 3; done = true }
        assertFalse(q.directions.current(null, q.scope, selected))
        assertTrue(q.directions.visible(null, q.scope, first).isEmpty())
        val next = q.directions.offer(null, q.scope, first.continuing(selected), true)!!
        assertNotEquals(first.continuing(selected), next)
    }

    @Test fun `an incomplete read or unknown progress cannot authorize a choice`() {
        q.target.tasksAsList.single().progress = -1
        q.addTask()
        assertNull(offer())
        q.target.tasksAsList.first().progress = 0
        repeat(11) { q.addTask() }
        assertNull(offer())
    }

    @Test fun `a changed display title does not withdraw a valid choice`() {
        val before = offer()!!
        val selected = before.select(q.target.codeString)!!
        q.chapter.quests[0] = Entry(q.chapter, q.target.codeString, "New name").apply {
            tasksAsList.addAll(q.target.tasksAsList)
        }
        assertTrue(q.directions.current(null, q.scope, selected))
        val projected = q.directions.visible(null, q.scope, before)
        assertTrue(projected.toString().contains("New name"))
    }
}
