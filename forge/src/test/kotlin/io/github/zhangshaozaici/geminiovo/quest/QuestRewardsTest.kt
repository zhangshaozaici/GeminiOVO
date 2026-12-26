package io.github.zhangshaozaici.geminiovo.quest

import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

@Suppress("UNUSED_PARAMETER")
class QuestRewardsTest {
    private val self = UUID(0, 1)
    private val other = UUID(0, 2)
    private val file = File()
    private var team = Team()
    private val book = QuestBook { FtbView(file, team, it, self) }

    // The synthetic FTB boundary supplies separate player records and current team facts.
    class Personal(val pinnedQuests: Set<Long>)
    class Team {
        val perPlayerData = mutableMapOf<UUID, Personal>()
        fun isCompleted(quest: Quest) = true
        fun isStarted(quest: Quest) = true
        fun areDependenciesComplete(quest: Quest) = true
        fun isLocked() = false
    }
    class File {
        val quests = listOf(Quest(this, 0xA100), Quest(this, 0xA200), Quest(this, 0xA300, hidden = true))
        val codeString = "000000000000A000"
        val rawTitle = "Crops"
        fun getVisibleChapters(team: Team) = listOf(this)
    }
    class Quest(val questChapter: File, val id: Long, val hidden: Boolean = false) {
        val codeString = "%016X".format(id)
        val rawTitle = "Garden"
        fun isVisible(team: Team) = !hidden
        fun isValid() = true
        fun hideDetailsUntilStartable() = false
    }

    private fun node(detail: String = "summary"): Map<*, *> {
        val data = book.observe(null, JsonObject().apply {
            addProperty("kind", "nodes")
            addProperty("detail", detail)
        })
        assertEquals("ready", data["status"])
        return (data["nodes"] as List<*>).first() as Map<*, *>
    }

    @Test
    fun `chapter progress is team data and missing personal data cannot mean no pins`() {
        val file = QuestBookTest.File(listOf(
            QuestBookTest.Chapter("000000000000A000", "Tools", listOf(QuestBookTest.Node(done = true)))
        ))
        val book = QuestBook { FtbView(file, QuestBookTest.Team(), it) }
        val data = book.observe(null, JsonObject())
        assertEquals("team", data["progress_scope"])
        val row = (data["chapters"] as List<*>).single() as Map<*, *>
        assertEquals(mapOf("self" to "unknown"), row["tracked"])
    }

    @Test
    fun `visible tracking follows only the current companion and existing team records`() {
        team.perPlayerData[other] = Personal(setOf(0xA200))
        team.perPlayerData[self] = Personal(setOf(0xA100, 0xA300))
        val row = (book.observe(null, JsonObject())["chapters"] as List<*>).single() as Map<*, *>
        assertEquals(mapOf("self" to listOf("000000000000A100")), row["tracked"])
        assertEquals(mapOf("self" to true), node()["tracking"])
        team = Team()
        assertEquals(mapOf("self" to "unknown"), node()["tracking"])
        assertTrue(team.perPlayerData.isEmpty())
        team.perPlayerData[self] = Personal(emptySet())
        assertEquals(mapOf("self" to false), node()["tracking"])
    }
}
