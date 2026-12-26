package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestReadBoundTest {
    // Mirrors 2001.4.21 Chapter.isVisible. A visible target witnesses the anyMatch result.
    class Chapter {
        val codeString = "000000000000F000"
        val quests = mutableListOf<Quest>()
        var isAlwaysInvisible = false
        var additionalVeto = false
        fun hasAnyVisibleChildren() = quests.isNotEmpty()
        fun isValid() = true
        fun isVisible(team: Progress) = !additionalVeto && !isAlwaysInvisible && quests.any { it.isVisible(team) }
    }
    @Suppress("UNUSED_PARAMETER")
    class Entry {
        val codeString = "000000000000F001"
        var entity = net.minecraft.resources.ResourceLocation.tryParse("minecraft:zombie")
        val maxProgress = 3L
        var progress = 0L
        fun getType() = this
        fun getTypeId() = "ftbquests:kill"
        fun isOptionalForProgression(team: Progress) = false
    }
    @Suppress("UNUSED_PARAMETER")
    class Quest(val questChapter: Chapter, val codeString: String, var hidden: Boolean) {
        val rawTitle = "Survey"
        val tasksAsList = listOf(Entry())
        fun isVisible(team: Progress): Boolean {
            team.reads++
            return !hidden
        }
        fun isValid() = true
        fun hideDetailsUntilStartable() = false
        fun getRequireSequentialTasks() = false
        fun isOptionalForProgression(team: Progress) = false
        fun isExclusiveQuest() = false
        fun canBeRepeated() = false
        fun getProgressionMode() = this
        fun getObjectType() = this
        fun getId() = "quest"
        fun getMinRequiredDependencies() = 0
        fun shouldHideDependencyLines() = false
        fun shouldHideDependentLines() = false
        fun streamDependencies() = java.util.stream.Stream.empty<Quest>()
        fun getHideTextUntilComplete() = this
        fun get(default: Boolean) = false
        fun getRawSubtitle() = ""
        fun getRawDescription() = emptyList<String>()
        fun getRewards() = emptyList<Any>()
        val dependantIDs = linkedSetOf<Long>()
        lateinit var file: File
        fun getDependants() = dependantIDs.mapNotNull { file.get(it) }
    }
    @Suppress("UNUSED_PARAMETER")
    class Progress {
        var reads = 0
        fun isLocked() = false
        fun areRewardsBlocked() = false
        fun isExcludedByOtherQuestline(node: Quest) = false
        fun isCompleted(node: Any) = false
        fun isStarted(node: Quest) = false
        fun areDependenciesComplete(quest: Quest) = true
        fun canStartTasks(quest: Quest) = true
        fun getProgress(task: Entry) = task.progress
    }
    class File(val chapters: List<Chapter>, val target: Quest) {
        var resolved = 0
        fun get(id: Long): Quest {
            resolved++
            return Quest(target.questChapter, "%016X".format(id), id % 2L == 0L)
        }
        fun getChapterGroups() = listOf(this)
        fun getQuest(id: Long) = target.takeIf { it.codeString.toLong(16) == id }
    }

    @Test fun `same task and count cannot retain a direction after an in-place target edit`() {
        val chapter = Chapter()
        val target = Quest(chapter, "000000000000F100", false)
        chapter.quests += target
        val file = File(listOf(chapter), target)
        val progress = Progress()
        val directions = QuestDirections(QuestBook { FtbView(file, progress, it, null, file, null, true) })
        val scope = OfferedQuest().scope
        val initial = directions.offer(null, scope, null, false)!!
        val chosen = initial.select(target.codeString)!!
        assertTrue(directions.current(null, scope, chosen))
        target.tasksAsList.single().entity = net.minecraft.resources.ResourceLocation.tryParse("minecraft:skeleton")
        assertFalse(directions.current(null, scope, chosen))
        assertTrue(directions.visible(null, scope, initial).isEmpty())
        val next = directions.offer(null, scope, initial.continuing(chosen), true)!!
        assertTrue(directions.visible(null, scope, next).toString().contains("minecraft:skeleton"))
    }

    @Test fun `a large successor set is read lazily and each exposed edge is visible`() {
        val chapter = Chapter()
        val target = Quest(chapter, "000000000000F100", false)
        chapter.quests += target
        val file = File(listOf(chapter), target)
        target.file = file
        target.dependantIDs.addAll(1L..4096L)
        val book = QuestBook { FtbView(file, Progress(), it, null, file, null, true) }
        val page = book.observe(null, JsonObject().apply {
            addProperty("kind", "nodes")
            addProperty("quest_id", target.codeString)
            addProperty("detail", "full")
        })
        val detail = (page["nodes"] as List<*>).single() as Map<*, *>
        assertEquals(true, detail["dependants_truncated"])
        val rows = detail["dependants"] as List<*>
        assertEquals(12, rows.size)
        assertTrue(rows.all { ((it as Map<*, *>)["quest_id"] as String).toLong(16) % 2L == 1L })
        assertTrue(file.resolved <= 64, "resolved ${file.resolved} successor ids")
    }

    @Test fun `unverified versions retain the chapter's own verdict even for a visible quest`() {
        val chapter = Chapter().apply { additionalVeto = true }
        val target = Quest(chapter, "000000000000F100", false)
        chapter.quests += target
        val view = FtbView(File(listOf(chapter), target), Progress(), null)
        assertTrue(QuestNodes.candidate(view, target.codeString).isEmpty())
        assertTrue(QuestNodes.candidates(view, 4).isEmpty())
    }

    @Test fun `indexed target and idle checks stay bounded behind a long private prefix`() {
        val chapter = Chapter()
        repeat(4096) { chapter.quests += Quest(chapter, "%016X".format(it), true) }
        val target = Quest(chapter, "000000000000F100", false)
        chapter.quests += target
        val progress = Progress()
        val file = File(listOf(chapter), target)
        val view = FtbView(file, progress, null, null, file, null, true)
        val book = QuestBook { view }
        val query = JsonObject().apply { addProperty("kind", "nodes"); addProperty("quest_id", target.codeString) }
        fun nodes() = book.observe(null, query)["nodes"] as List<*>
        assertEquals(1, nodes().size)
        assertTrue(QuestNodes.candidate(view, target.codeString).isNotEmpty())
        assertTrue(QuestNodes.candidates(view, 4).isEmpty())
        assertTrue(progress.reads <= 66, "read ${progress.reads} nodes across two exact and one bounded idle lookup")
        chapter.isAlwaysInvisible = true
        assertTrue(nodes().isEmpty())
        assertTrue(QuestNodes.candidate(view, target.codeString).isEmpty())
        chapter.quests.removeAt(0)
        chapter.quests.add(0, target)
        assertTrue(QuestNodes.candidates(view, 4).isEmpty())
        chapter.isAlwaysInvisible = false
        target.hidden = true
        assertTrue(nodes().isEmpty())
        assertTrue(QuestNodes.candidate(view, target.codeString).isEmpty())
    }
}
