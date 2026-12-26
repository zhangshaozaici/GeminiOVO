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
        val claimed = mutableSetOf<Pair<UUID?, String>>()
        fun isCompleted(quest: Quest) = true
        fun isStarted(quest: Quest) = true
        fun areDependenciesComplete(quest: Quest) = true
        var locked = false
        fun isLocked() = locked
        fun isExcludedByOtherQuestline(quest: Quest) = false
        var blocked = false
        fun areRewardsBlocked() = blocked
        fun isRewardBlocked(reward: Reward) = blocked && !reward.ignoreBlocking
        fun getClaimType(player: UUID, reward: Reward): Claim {
            if (reward.unavailable) error("refreshing")
            val owner = if (reward.isTeamReward) null else player
            return if (claimed.contains(owner to reward.codeString)) Claim.CLAIMED else Claim.CAN_CLAIM
        }
    }
    enum class Claim { CLAIMED, CAN_CLAIM, CANT_CLAIM }
    enum class Auto { DISABLED, ENABLED, INVISIBLE }
    class Reward(val codeString: String, val isTeamReward: Boolean, val autoClaimType: Auto = Auto.DISABLED,
                 val ignoreBlocking: Boolean = false, val unavailable: Boolean = false, val typeId: String = "ftbquests:xp") {
        fun getType() = this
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
        val rewards = mutableListOf(Reward("000000000000A111", false), Reward("000000000000A112", true))
        val progressionMode = Mode()
        class Mode { fun getId() = "linear" }
        fun isOptionalForProgression(team: Team) = false
        fun isExclusiveQuest() = false
        fun canBeRepeated() = false
        fun getMinRequiredDependencies() = 0
        fun shouldHideDependencyLines() = true
        fun shouldHideDependentLines() = true
        fun getRawSubtitle() = ""
        fun getRawDescription() = emptyList<String>()
        fun getRequireSequentialTasks() = false
        fun getTasksAsList() = emptyList<Any>()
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

    @Test
    fun `a teammate claiming both rewards leaves the companion their own personal reward`() {
        team.claimed.add(other to "000000000000A111")
        team.claimed.add(null to "000000000000A112")
        val before = team.claimed.toSet()
        assertFalse(node().containsKey("rewards"))
        val full = node("full")
        assertEquals(true, full["completed"])
        val rows = (full["rewards"] as? List<*>)?.map { it as Map<*, *> }
        assertEquals(listOf("self", "team"), rows?.map { it["scope"] })
        assertEquals(listOf("claimable", "claimed"), rows?.map { it["state"] })
        assertEquals(before, team.claimed)
    }

    @Test
    fun `blocked and invisible rewards stay hidden while a visible exception still checks the team lock`() {
        val rewards = file.quests.first().rewards
        rewards.add(Reward("000000000000A113", false, Auto.INVISIBLE, ignoreBlocking = true))
        rewards.add(Reward("000000000000A114", false, Auto.ENABLED, ignoreBlocking = true))
        team.blocked = true
        val full = node("full")
        assertEquals(true, full["rewards_blocked"])
        val row = (full["rewards"] as List<*>).single() as Map<*, *>
        assertEquals("000000000000A114", row["reward_id"])
        assertEquals("enabled", row["auto_claim"])
        assertEquals("claimable", row["state"])
        team.locked = true
        assertEquals("restricted", ((node("full")["rewards"] as List<*>).single() as Map<*, *>)["state"])
        team.blocked = false
        assertFalse(node("full").toString().contains("000000000000A113"))
    }

    @Test
    fun `a failed claim check stays unknown without dropping the rest of a bounded detail page`() {
        val rewards = file.quests.first().rewards
        rewards.add(0, Reward("000000000000A110", false, unavailable = true))
        repeat(20) { rewards.add(Reward("%016X".format(0xB000 + it), false)) }
        val result = node("full")
        val rows = result["rewards"] as List<*>
        assertEquals(12, rows.size)
        assertEquals(true, result["rewards_truncated"])
        assertEquals("unknown", (rows.first() as Map<*, *>)["state"])
        assertEquals("claimable", (rows[1] as Map<*, *>)["state"])
    }

    @Test
    fun `choice without a readable reward table cannot promise a selection`() {
        val choice = Reward("000000000000A113", false, typeId = "ftbquests:choice")
        file.quests.first().rewards.add(choice)
        val row = (node("full")["rewards"] as List<*>).last() as Map<*, *>
        assertEquals("ftbquests:choice", row["type"])
        assertEquals("unknown", row["state"])
        assertTrue(team.claimed.isEmpty())
    }
}
