package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestNodesTest {
    @Test
    fun `node searches cannot inherit another chapter target or detail page`() {
        val args = JsonObject().apply { addProperty("kind", "nodes") }
        fun key() = ServerRuntime.normalizeObserveQueryKey("quests", args, BlockPosDto(0, 64, 0), null, null, null, 0)
        val keys = mutableSetOf(key())
        for ((field, value) in mapOf("chapter_id" to "000000000000A000", "quest_id" to "000000000000A100",
            "query" to "branch", "detail" to "full")) {
            args.addProperty(field, value)
            assertTrue(keys.add(key()), field)
            args.remove(field)
        }
    }

    // Synthetic FTB data. Visibility and progress come from the observer's current team.
    class Team {
        var locked = false
        fun isLocked() = locked
        fun isCompleted(node: Entry) = node.done
        fun isStarted(node: Entry) = node.done
        fun areDependenciesComplete(quest: Entry) = quest.depsMet
        fun canStartTasks(quest: Entry) = quest.depsMet || quest.flexible
        fun getProgress(task: Entry) = task.progress
    }
    class Chapter(val codeString: String, var hidden: Boolean = false) {
        val quests = mutableListOf<Entry>()
        fun hasAnyVisibleChildren() = quests.isNotEmpty()
        fun isValid() = true
        fun isVisible(team: Team) = !hidden && quests.any { it.isVisible(team) }
    }
    class Entry(val questChapter: Chapter, val codeString: String, val rawTitle: String) {
        var done = false
        var depsMet = true
        var flexible = false
        var hidden = false
        var restricted = false
        var progress = 0L
        val tasksAsList = mutableListOf<Entry>()
        fun hideDetailsUntilStartable() = restricted
        fun isVisible(team: Team) = !hidden || team.isCompleted(this)
        fun isSearchable(team: Team) = isVisible(team) && !questChapter.hidden
        fun isValid() = true
        fun getRequireSequentialTasks() = false
        fun getType() = this
        fun getTypeId() = "ftbquests:kill"
        val entity = net.minecraft.resources.ResourceLocation.tryParse("minecraft:zombie")
        fun isOptionalForProgression(team: Team) = false
        fun getMaxProgress() = 3L
    }
    class File(val chapters: List<Chapter>) {
        fun getChapterGroups() = listOf(this)
        fun getQuest(id: Long) = chapters.flatMap { it.quests }.find { it.codeString.toLong(16) == id }
        fun getVisibleChapters(team: Team) = chapters.filter { it.isVisible(team) }
    }

    @Test
    fun `hidden chapters guessed IDs and restricted names reveal no extra matches`() {
        val a = Chapter("000000000000A000")
        val b = Chapter("000000000000B000")
        a.quests.add(Entry(a, "000000000000A100", "Secret").apply { hidden = true })
        a.quests.add(Entry(a, "000000000000A200", "Secret").apply { depsMet = false; restricted = true })
        a.quests.add(Entry(a, "000000000000A300", "Branch"))
        b.quests.add(Entry(b, "000000000000B100", "Branch").apply { depsMet = false; flexible = true })
        val book = QuestBook { FtbView(File(listOf(a, b)), Team(), it) }
        fun read(query: String) = book.observe(null, com.google.gson.JsonParser.parseString(
            """{"kind":"nodes",$query}""").asJsonObject)
        val first = read(""""query":"branch","limit":1""")
        assertEquals(1, first["next_offset"])
        assertEquals("team", first["progress_scope"])
        val second = (read(""""query":"branch","offset":1""")["nodes"] as List<*>).single() as Map<*, *>
        assertEquals("000000000000B100", second["quest_id"])
        assertEquals(false, second["dependencies_met"])
        assertEquals(true, second["can_progress"])
        assertFalse(second.containsKey("tasks"))
        assertEquals(emptyList<Any>(), read(""""query":"secret"""")["nodes"])
        val missing = read(""""quest_id":"000000000000FFFF"""")
        assertEquals(missing, read(""""quest_id":"000000000000A100""""))
        b.hidden = true
        assertEquals(missing, read(""""quest_id":"000000000000B100""""))
    }

    @Test
    fun `only outstanding concrete conditions survive a fresh single target read`() {
        val chapter = Chapter("000000000000A000")
        val quest = Entry(chapter, "000000000000A100", "Scout")
        val task = Entry(chapter, "000000000000A101", "").apply { progress = 1 }
        quest.tasksAsList.add(task)
        chapter.quests.add(quest)
        val team = Team()
        val view = FtbView(File(listOf(chapter)), team, null)
        fun selected() = QuestNodes.candidate(view, quest.codeString)
        val choice = QuestNodes.candidates(view, 1).single()
        assertEquals(choice, selected())
        val missing = (choice["tasks"] as List<*>).single() as Map<*, *>
        assertEquals(2L, missing["remaining"])
        assertEquals("minecraft:zombie", missing["entity_id"])
        team.locked = true
        assertTrue(selected().isEmpty())
        team.locked = false
        chapter.hidden = true
        assertTrue(selected().isEmpty())
        chapter.hidden = false
        task.progress = 3
        assertTrue(selected().isEmpty())
        assertTrue(QuestNodes.candidates(view, 1).isEmpty())
    }

}
