package io.github.zhangshaozaici.geminiovo.quest

import io.github.zhangshaozaici.geminiovo.perception.BlockHistory
import io.github.zhangshaozaici.geminiovo.quest.QuestNodesTest.Chapter
import io.github.zhangshaozaici.geminiovo.quest.QuestNodesTest.Entry
import java.util.UUID

class OfferedQuest {
    val owner: UUID = UUID.randomUUID()
    val team = QuestNodesTest.Team()
    val chapter = Chapter("000000000000A000")
    val target = Entry(chapter, "000000000000A100", "Survey")
    val identity = BlockHistory.Scope("world", UUID.randomUUID(), owner, "overworld")
    val scope = QuestDirections.Scope(identity, 1, 1, 1)
    private val file = QuestNodesTest.File(listOf(chapter))
    val directions = QuestDirections(QuestBook { FtbView(file, team, it) })

    init {
        chapter.quests += target
        addTask()
    }

    fun addTask() {
        target.tasksAsList += Entry(chapter, "%016X".format(0xA101 + target.tasksAsList.size), "")
    }
}
