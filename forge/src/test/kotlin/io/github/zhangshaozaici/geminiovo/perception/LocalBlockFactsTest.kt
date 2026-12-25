package io.github.zhangshaozaici.geminiovo.perception

import io.github.zhangshaozaici.geminiovo.model.BlockChange
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class LocalBlockFactsTest {
    private val scope = BlockHistory.Scope("world", UUID.randomUUID(), UUID.randomUUID(), "minecraft:overworld")
    private val facts = LocalBlockFacts().apply { activate(scope) }
    private val at = BlockPosDto(-1, 60, 2)
    private fun slab(type: String) = LocalBlockFacts.Sample(BlockHistory.Reading(true,
        BlockChange.State("minecraft:stone_slab", mapOf("type" to type))), if (type == "bottom") 60.5 else 61.0)

    @Test
    fun `a missed change is found despite continuous unrelated events and duplicate notifications`() {
        val busy = (0 until 127).map { BlockPosDto(it, 70, 50) }
        val before = slab("bottom")
        val after = slab("top")
        busy.forEach { facts.refresh(it, 0, before) }
        facts.refresh(at, 0, before)
        for (tick in 1L..40) {
            repeat(2) { busy.forEach { facts.notifyChange(scope.dimension(), it) } }
            val reads = mutableListOf<BlockPosDto>()
            facts.tick(tick) { pos ->
                reads += pos
                if (pos == at) after else before
            }
            assertTrue(reads.size <= 12)
            assertEquals(reads.distinct(), reads)
        }
        assertTrue(facts.refresh(at, 41, after).changedAt() in 1L..40L)
    }

    @Test
    fun `a linked update refreshes both cells once but leaves the rest of the chunk alone`() {
        val next = BlockPosDto(0, 60, 2)
        val distant = BlockPosDto(6, 60, 2)
        val bottom = slab("bottom")
        val top = slab("top")
        listOf(at, next, distant).forEach { facts.refresh(it, 5, bottom) }
        repeat(100) { facts.notifyChange(scope.dimension(), at) }
        val reads = mutableListOf<BlockPosDto>()
        facts.tick(6) { pos -> reads += pos; if (pos == next) top else bottom }
        assertEquals(6, facts.refresh(next, 7, top).changedAt())
        assertEquals(5, facts.refresh(at, 7, bottom).changedAt())
        assertEquals(listOf(at, next), reads.sortedBy { it.x() })
    }

    @Test
    fun `dependencies stay unknown until reread and an expired baseline never proves removal`() {
        val present = slab("top")
        val first = facts.refresh(at, 10, present)
        val far = BlockPosDto(5, 60, 2)
        val neighbor = facts.refresh(far, 10, present)
        val same = LocalBlockFacts.Comparison.UNCHANGED
        val missing = LocalBlockFacts.Comparison.UNKNOWN
        facts.notifyChange(scope.dimension(), at)
        assertEquals(missing, facts.compare(at, first))
        facts.tick(11) { present }
        assertEquals(same, facts.compare(at, first))
        facts.refresh(at, 11, slab("bottom"))
        assertEquals(LocalBlockFacts.Comparison.CHANGED, facts.compare(at, first))
        facts.unload(scope.dimension(), -1, 0)
        assertEquals(missing, facts.compare(at, first))
        assertEquals(same, facts.compare(far, neighbor))
        facts.refresh(at, 12, present)
        assertEquals(missing, facts.compare(at, first))
        val origin = facts.refresh(at, 13, present)
        facts.activate(BlockHistory.Scope(scope.world(), scope.companion(), scope.owner(), "minecraft:the_nether"))
        facts.refresh(at, 14, present)
        assertEquals(missing, facts.compare(at, origin))
        assertEquals(missing, facts.compare(at, null))
    }

    @Test
    fun `comparing refresh strategies distinguishes an event from a missed update`() {
        val missed = BlockPosDto(-20, 60, 2)
        val comparisons = LocalBlockFacts.Strategy.values().associateWith { mode ->
            val monitor = LocalBlockFacts(mode)
            monitor.activate(scope)
            val lower = slab("bottom")
            val upper = slab("top")
            monitor.refresh(at, 0, lower)
            monitor.refresh(missed, 0, lower)
            val reads = mutableListOf<BlockPosDto>()
            monitor.notifyChange(scope.dimension(), at)
            repeat(10) { now ->
                monitor.tick(now + 1L) { pos -> reads += pos; upper }
            }
            val report = monitor.metrics()
            assertEquals(reads.size.toLong(), (report["event_reads"] as Long) + (report["rechecks"] as Long))
            monitor.refresh(at, 11, upper).changedAt() to monitor.refresh(missed, 11, upper).changedAt()
        }
        assertEquals(1L to 11L, comparisons[LocalBlockFacts.Strategy.EVENTS])
        assertEquals(8L to 8L, comparisons[LocalBlockFacts.Strategy.RECHECK])
        assertEquals(1L to 8L, comparisons[LocalBlockFacts.Strategy.HYBRID])
    }

    @Test
    fun `revocation invalidates every old baseline and hides a late reading`() {
        val sample = slab("bottom")
        val before = facts.refresh(at, 15, sample)
        facts.activate(null)
        val after = facts.refresh(at, 16, sample)
        assertEquals(mapOf("status" to "unreadable"), after.view())
        assertEquals(LocalBlockFacts.Comparison.UNKNOWN, facts.compare(at, before))
        facts.activate(scope)
        facts.refresh(at, 17, sample)
        assertEquals(LocalBlockFacts.Comparison.UNKNOWN, facts.compare(at, before))
    }

    @Test
    fun `a failed local read invalidates only that dependency and never blocks other reads`() {
        val good = BlockPosDto(0, 60, 2)
        val lower = slab("bottom")
        val badBaseline = facts.refresh(at, 0, lower)
        val goodBaseline = facts.refresh(good, 0, lower)
        facts.notifyChange(scope.dimension(), at)
        facts.tick(1) { pos ->
            if (pos == at) error("block data unavailable")
            slab("top")
        }
        assertEquals(LocalBlockFacts.Comparison.UNKNOWN, facts.compare(at, badBaseline))
        assertEquals(LocalBlockFacts.Comparison.CHANGED, facts.compare(good, goodBaseline))
    }
}
