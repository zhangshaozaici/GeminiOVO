package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting.FurnaceStatusSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.ClickOutcome
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup.AssignmentStatus
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup.OutputIndex
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup.OutputIndexEntry
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import net.minecraft.world.inventory.ClickType
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.Random

class MenuInteractionTest {

    private fun air(slot: Int): SlotItemSnapshot = SlotItemSnapshot(slot, "minecraft:air", 0, 0, "")

    private fun stack(
        slot: Int,
        itemId: String,
        count: Int,
        damage: Int = 0,
        variant: String = ""
    ): SlotItemSnapshot = SlotItemSnapshot(slot, itemId, count, damage, variant)

    private fun menuSnap(
        containerSlots: Map<Int, SlotItemSnapshot>,
        playerSlots: Map<Int, SlotItemSnapshot>,
        carried: SlotItemSnapshot = air(-1),
        containerId: Int = 3,
        menuIdentityHash: Int = 1001,
        menuGeneration: Long = 7L,
        dataSlots: Map<Int, Int> = emptyMap()
    ): MenuSnapshot {
        val slots = LinkedHashMap<Int, SlotItemSnapshot>()
        val isPlayer = LinkedHashMap<Int, Boolean>()
        for ((idx, snap) in containerSlots) {
            slots[idx] = snap
            isPlayer[idx] = false
        }
        for ((idx, snap) in playerSlots) {
            slots[idx] = snap
            isPlayer[idx] = true
        }
        return MenuSnapshot(
            containerId,
            containerSlots.size,
            slots,
            isPlayer,
            carried.itemId(),
            carried.count(),
            carried,
            menuIdentityHash,
            menuGeneration,
            dataSlots
        )
    }

    @Test
    fun `diffClick distinguishes no-op click from already-satisfied swap and variant or data changes`() {
        val base = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:oak_log", 16)),
            playerSlots = mapOf(1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 10, variant = "sha256:v1")),
            dataSlots = mapOf(0 to 0, 2 to 0)
        )

        val noOp = MenuTransfers.diffClick(base, base, false)
        assertEquals(ClickOutcome.NO_EXPECTED_CHANGE, noOp.outcome())
        assertFalse(noOp.isVerifiedChange())
        assertFalse(noOp.hasAnyMutation())

        val satisfied = MenuTransfers.diffClick(base, base, true)
        assertEquals(ClickOutcome.ALREADY_SATISFIED, satisfied.outcome())
        assertTrue(satisfied.isAlreadySatisfied())
        assertFalse(satisfied.isVerifiedChange())

        // Same itemId and count, different damage on slot must be detected.
        val damagedSlot = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:oak_log", 16)),
            playerSlots = mapOf(1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 25, variant = "sha256:v1")),
            dataSlots = mapOf(0 to 0, 2 to 0)
        )
        val dmgDiff = MenuTransfers.diffClick(base, damagedSlot, false)
        assertEquals(ClickOutcome.VERIFIED_CHANGE, dmgDiff.outcome())
        assertEquals(setOf(1), dmgDiff.changedSlots().keys)

        // Same itemId and count, different NBT variant on cursor must be detected.
        val cursorV1 = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to air(1)),
            carried = stack(-1, "minecraft:enchanted_book", 1, variant = "sha256:mending")
        )
        val cursorV2 = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to air(1)),
            carried = stack(-1, "minecraft:enchanted_book", 1, variant = "sha256:fortune")
        )
        assertTrue(cursorV1.carriedDiffersFrom(cursorV2))
        val cursorDiff = MenuTransfers.diffClick(cursorV1, cursorV2, false)
        assertEquals(ClickOutcome.VERIFIED_CHANGE, cursorDiff.outcome())
        assertTrue(cursorDiff.carriedChanged())

        // Known menu data slot change (e.g. button / progress state) counts as verified change.
        val dataChanged = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:oak_log", 16)),
            playerSlots = mapOf(1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 10, variant = "sha256:v1")),
            dataSlots = mapOf(0 to 1, 2 to 0)
        )
        val dataDiff = MenuTransfers.diffClick(base, dataChanged, false)
        assertEquals(ClickOutcome.VERIFIED_CHANGE, dataDiff.outcome())
        assertEquals(mapOf(0 to 1), dataDiff.changedDataSlots())
    }

    @Test
    fun `diffTransfer reconciles source destination cursor and item variants without false moves`() {
        val beforeTake = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:oak_log", 64)),
            playerSlots = mapOf(1 to air(1), 2 to air(2))
        )

        // Clean take of 5: container -5, player +5, cursor 0.
        val afterCleanTake = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:oak_log", 59)),
            playerSlots = mapOf(1 to stack(1, "minecraft:oak_log", 5), 2 to air(2))
        )
        val clean = MenuTransfers.diffTransfer(beforeTake, afterCleanTake, false, "minecraft:oak_log")
        assertEquals(ClickOutcome.VERIFIED_CHANGE, clean.outcome())
        assertEquals(5, clean.netMoved())
        assertEquals(-5, clean.srcDelta())
        assertEquals(5, clean.dstDelta())
        assertEquals(0, clean.carriedDelta())
        assertTrue(clean.reconciled())

        // Aborted after picking up stack onto cursor before placing any: 0 moved, cursor holds 64.
        val afterCursorOnly = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to air(1), 2 to air(2)),
            carried = stack(-1, "minecraft:oak_log", 64)
        )
        val cursorOnly = MenuTransfers.diffTransfer(beforeTake, afterCursorOnly, false, "minecraft:oak_log")
        assertEquals(ClickOutcome.NO_EXPECTED_CHANGE, cursorOnly.outcome())
        assertEquals(0, cursorOnly.netMoved())
        assertEquals(64, cursorOnly.carriedDelta())
        assertTrue(cursorOnly.hasCarriedGain())
        assertTrue(cursorOnly.reconciled())

        // Interrupted partial split: 64 picked up, 3 placed into player, 61 left on cursor -> ONLY 3 moved.
        val afterPartialAbort = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to stack(1, "minecraft:oak_log", 3), 2 to air(2)),
            carried = stack(-1, "minecraft:oak_log", 61)
        )
        val partialAbort = MenuTransfers.diffTransfer(beforeTake, afterPartialAbort, false, "minecraft:oak_log")
        assertEquals(ClickOutcome.VERIFIED_CHANGE, partialAbort.outcome())
        assertEquals(3, partialAbort.netMoved())
        assertEquals(-64, partialAbort.srcDelta())
        assertEquals(3, partialAbort.dstDelta())
        assertEquals(61, partialAbort.carriedDelta())
        assertTrue(partialAbort.reconciled())

        // Same-side player shuffle during put: slots changed, but 0 moved into container.
        val beforePut = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to stack(1, "minecraft:cobblestone", 12), 2 to air(2))
        )
        val afterShuffle = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to air(1), 2 to stack(2, "minecraft:cobblestone", 12))
        )
        val shuffle = MenuTransfers.diffTransfer(beforePut, afterShuffle, true, "minecraft:cobblestone")
        assertEquals(ClickOutcome.NO_EXPECTED_CHANGE, shuffle.outcome())
        assertEquals(0, shuffle.netMoved())
        assertEquals(2, shuffle.changedSlots().size)
        assertTrue(shuffle.hasAnyMutation())

        // Variant/damage conservation: exact damaged tool transfer reconciles, mismatched damage does not.
        val beforeTools = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:iron_pickaxe", 1, damage = 10)),
            playerSlots = mapOf(1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 50), 2 to air(2))
        )
        val afterValidToolTake = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(
                1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 50),
                2 to stack(2, "minecraft:iron_pickaxe", 1, damage = 10)
            )
        )
        val validTool = MenuTransfers.diffTransfer(beforeTools, afterValidToolTake, false, "minecraft:iron_pickaxe")
        assertEquals(ClickOutcome.VERIFIED_CHANGE, validTool.outcome())
        assertEquals(1, validTool.netMoved())
        assertTrue(validTool.reconciled())

        val afterCorruptedTool = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(
                1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 50),
                2 to stack(2, "minecraft:iron_pickaxe", 1, damage = 99)
            )
        )
        val corruptedTool = MenuTransfers.diffTransfer(beforeTools, afterCorruptedTool, false, "minecraft:iron_pickaxe")
        assertEquals(ClickOutcome.NO_EXPECTED_CHANGE, corruptedTool.outcome())
        assertEquals(0, corruptedTool.netMoved())
        assertFalse(corruptedTool.reconciled())

        val afterSwappedTools = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:iron_pickaxe", 1, damage = 50)),
            playerSlots = mapOf(1 to stack(1, "minecraft:iron_pickaxe", 1, damage = 10), 2 to air(2))
        )
        val swappedTool = MenuTransfers.diffTransfer(beforeTools, afterSwappedTools, false, "minecraft:iron_pickaxe")
        assertEquals(ClickOutcome.NO_EXPECTED_CHANGE, swappedTool.outcome())
        assertEquals(0, swappedTool.netMoved())
    }

    @Test
    fun `menu replacement invalidates snapshot diffs waitingDelayedDiff and MenuSession window`() {
        val before = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:diamond", 4)),
            playerSlots = mapOf(1 to air(1)),
            containerId = 5,
            menuIdentityHash = 2001,
            menuGeneration = 3L
        )
        val replacedContainerId = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to stack(1, "minecraft:diamond", 4)),
            containerId = 6,
            menuIdentityHash = 2001,
            menuGeneration = 3L
        )
        val replacedGen = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to stack(1, "minecraft:diamond", 4)),
            containerId = 5,
            menuIdentityHash = 2001,
            menuGeneration = 4L
        )
        val replacedInstance = menuSnap(
            containerSlots = mapOf(0 to air(0)),
            playerSlots = mapOf(1 to stack(1, "minecraft:diamond", 4)),
            containerId = 5,
            menuIdentityHash = 2002,
            menuGeneration = 3L
        )

        for (replaced in listOf(replacedContainerId, replacedGen, replacedInstance)) {
            assertFalse(before.matchesMenuWindow(replaced))
            val clickDiff = MenuTransfers.diffClick(before, replaced, false)
            assertEquals(ClickOutcome.MENU_REPLACED, clickDiff.outcome())
            assertTrue(clickDiff.menuReplaced())
            assertTrue(clickDiff.changedSlots().isEmpty())

            val transferDiff = MenuTransfers.diffTransfer(before, replaced, false, "minecraft:diamond")
            assertEquals(ClickOutcome.MENU_REPLACED, transferDiff.outcome())
            assertTrue(transferDiff.menuReplaced())
            assertEquals(0, transferDiff.netMoved())

            val waitReplaced = MenuTransfers.waitingDelayedDiff(before, replaced, "waiting")
            assertEquals(ClickOutcome.MENU_REPLACED, waitReplaced.outcome())
            assertTrue(waitReplaced.menuReplaced())
        }

        val waitingSameMenu = menuSnap(
            containerSlots = mapOf(0 to stack(0, "minecraft:diamond", 3)),
            playerSlots = mapOf(1 to air(1)),
            containerId = 5,
            menuIdentityHash = 2001,
            menuGeneration = 3L
        )
        val waitOk = MenuTransfers.waitingDelayedDiff(before, waitingSameMenu, "awaiting result")
        assertEquals(ClickOutcome.WAITING_DELAYED_RESULT, waitOk.outcome())
        assertFalse(waitOk.menuReplaced())
        assertEquals(setOf(0), waitOk.changedSlots().keys)

        val pos = BlockPosDto(10, 64, -4)
        val s1 = MenuSession.Snapshot(
            MenuSession.Kind.EXTERNAL_CONTAINER, "conn-1", "comp-1",
            5, 3L, 2L, 1L, null, "minecraft:overworld", pos, listOf(pos), 2001, ""
        )
        val sSame = MenuSession.Snapshot(
            MenuSession.Kind.EXTERNAL_CONTAINER, "conn-1", "comp-1",
            5, 3L, 2L, 1L, null, "minecraft:overworld", pos, listOf(pos), 2001, ""
        )
        val sNewGen = MenuSession.Snapshot(
            MenuSession.Kind.EXTERNAL_CONTAINER, "conn-1", "comp-1",
            5, 4L, 2L, 1L, null, "minecraft:overworld", pos, listOf(pos), 2001, ""
        )
        val sNewInstance = MenuSession.Snapshot(
            MenuSession.Kind.EXTERNAL_CONTAINER, "conn-1", "comp-1",
            5, 3L, 2L, 1L, null, "minecraft:overworld", pos, listOf(pos), 2002, ""
        )
        val sUnknown = MenuSession.Snapshot(
            MenuSession.Kind.TRANSITIONAL_UNKNOWN, "conn-1", "comp-1",
            5, 3L, 3L, 1L, null, null, null, emptyList(), 2001, "replaced"
        )
        assertTrue(s1.sameMenuWindow(sSame))
        assertFalse(s1.sameMenuWindow(sNewGen))
        assertFalse(s1.sameMenuWindow(sNewInstance))
        assertFalse(s1.sameMenuWindow(sUnknown))
    }

    @Test
    fun `standalone single-slot QUICK_CRAFT is rejected to prevent broken half-drag state`() {
        assertNotNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.QUICK_CRAFT))
        assertNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.PICKUP))
        assertNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.QUICK_MOVE))
        assertNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.SWAP))
        assertNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.THROW))
        assertNull(MenuTransfers.validateClickTypeForSingleClick(ClickType.PICKUP_ALL))
    }

    @Test
    fun `furnace workstation priority strictly matches compatible burner variants`() {
        assertEquals(0, RecipeLookup.classifyFurnaceWorkstationPriority(false, false, RecipeLookup.WS_FURNACE))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(true, false, RecipeLookup.WS_FURNACE))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(false, true, RecipeLookup.WS_FURNACE))

        assertEquals(0, RecipeLookup.classifyFurnaceWorkstationPriority(true, false, RecipeLookup.WS_BLAST_FURNACE))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(false, false, RecipeLookup.WS_BLAST_FURNACE))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(false, true, RecipeLookup.WS_BLAST_FURNACE))

        assertEquals(0, RecipeLookup.classifyFurnaceWorkstationPriority(false, true, RecipeLookup.WS_SMOKER))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(false, false, RecipeLookup.WS_SMOKER))
        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(true, false, RecipeLookup.WS_SMOKER))

        assertEquals(-1, RecipeLookup.classifyFurnaceWorkstationPriority(false, false, RecipeLookup.WS_CRAFTING_TABLE))
    }

    @Test
    fun `openContainer allows both modifying hands when target block provides a menu`() {
        assertFalse(MenuTransfers.shouldRejectBothHandsOpen(true, true))
        assertFalse(MenuTransfers.shouldRejectBothHandsOpen(true, false))
        assertTrue(MenuTransfers.shouldRejectBothHandsOpen(false, true))
        assertFalse(MenuTransfers.shouldRejectBothHandsOpen(false, false))
    }

    @Test
    fun `findNearestWorkstationInOffsets exits early and matches brute-force tie-break across 200 seeds`() {
        val origin = BlockPosDto(0, 64, 0)
        var probes = 0
        val early = RecipeLookup.findNearestWorkstationInOffsets(origin, 16, 60, 68) { x, y, z ->
            probes++
            if (x == 2 && y == 64 && z == 0) 0 else -1
        }
        assertEquals(BlockPosDto(2, 64, 0), early)
        assertEquals(33, probes, "Sorted radial offsets must exit at probe 33 for (+2,0,0) instead of 9801")

        val rng = Random(20261222L)
        for (seed in 0 until 200) {
            val ox = rng.nextInt(41) - 20
            val oy = rng.nextInt(21) + 50
            val oz = rng.nextInt(41) - 20
            val r = 1 + rng.nextInt(5)
            val minY = oy - rng.nextInt(4)
            val maxY = oy + rng.nextInt(4)
            val map = HashMap<BlockPosDto, Int>()
            val entries = rng.nextInt(15)
            for (k in 0 until entries) {
                val px = ox + rng.nextInt(2 * r + 1) - r
                val py = minY + rng.nextInt(maxY - minY + 1)
                val pz = oz + rng.nextInt(2 * r + 1) - r
                val prio = if (rng.nextInt(4) == 0) 1 else 0
                map[BlockPosDto(px, py, pz)] = prio
            }

            var expected: BlockPosDto? = null
            var bestPrio = Int.MAX_VALUE
            var bestDistSq = Double.POSITIVE_INFINITY
            for (x in ox - r..ox + r) {
                for (z in oz - r..oz + r) {
                    for (y in minY..maxY) {
                        val dto = BlockPosDto(x, y, z)
                        val prio = map[dto] ?: continue
                        val dx = (x - ox).toDouble()
                        val dy = (y - oy).toDouble()
                        val dz = (z - oz).toDouble()
                        val distSq = dx * dx + dy * dy + dz * dz
                        if (prio < bestPrio || (prio == bestPrio && distSq < bestDistSq)) {
                            bestPrio = prio
                            bestDistSq = distSq
                            expected = dto
                        }
                    }
                }
            }

            val actual = RecipeLookup.findNearestWorkstationInOffsets(
                BlockPosDto(ox, oy, oz), r, minY, maxY
            ) { x, y, z -> map[BlockPosDto(x, y, z)] ?: -1 }
            assertEquals(expected, actual, "Tie-break mismatch on seed $seed")
        }
    }

    @Test
    fun `OutputIndex preserves all entries past 64 merges tags by ordinal falls back lowest and invalidates`() {
        val entries = (0 until 70).map { i ->
            OutputIndexEntry(i, null, "minecraft:crafting", "minecraft:target_item", 1)
        }
        val idx = OutputIndex.build("rm-1", "ra-1", mapOf("minecraft:target_item" to entries.reversed()))
        assertEquals(1, idx.outputKeyCount())
        assertEquals(70, idx.totalEntryCount())
        val ordered = idx.entriesForOutput("minecraft:target_item")
        assertEquals(70, ordered.size)
        assertEquals(0, ordered.first().ordinal())
        assertEquals(69, ordered.last().ordinal())

        val picked65 = RecipeLookup.selectIndexedCandidate(ordered, "minecraft:crafting") { it.ordinal() == 64 }
        assertNotNull(picked65)
        assertEquals(64, picked65!!.ordinal(), "Must reach recipe #65 without 64-entry truncation")

        val fallback = RecipeLookup.selectIndexedCandidate(ordered, "minecraft:crafting") { false }
        assertNotNull(fallback)
        assertEquals(0, fallback!!.ordinal(), "Uncraftable fallback must choose lowest original ordinal")

        val e1 = OutputIndexEntry(10, null, "minecraft:crafting", "minecraft:a", 1)
        val e2 = OutputIndexEntry(2, null, "minecraft:crafting", "minecraft:b", 1)
        val e3 = OutputIndexEntry(7, null, "minecraft:crafting", "minecraft:a", 1)
        val merged = RecipeLookup.mergeTagCandidatesByOrdinal(listOf(listOf(e1, e3), listOf(e2, e1)))
        assertEquals(listOf(2, 7, 10), merged.map { it.ordinal() })

        RecipeLookup.publishOutputIndex(idx)
        assertNotNull(RecipeLookup.getPublishedOutputIndexForTest())
        RecipeLookup.invalidateOutputIndex()
        assertNull(RecipeLookup.getPublishedOutputIndexForTest())
    }

    @Test
    fun `solveIngredientAssignment resolves greedy conflicts respects group caps and reports budget exhaustion`() {
        // Classic conflict: ing0 accepts {A(0), B(1)}, ing1 accepts {A(0)}, each cap 1.
        // Greedy assigns ing0->0 and fails ing1; augmenting path resolves ing0->1, ing1->0.
        val resolved = RecipeLookup.solveIngredientAssignment(
            listOf(listOf(0, 1), listOf(0)),
            intArrayOf(1, 1),
            null,
            null,
            64
        )
        assertEquals(AssignmentStatus.SATISFIED, resolved.status())
        assertArrayEquals(intArrayOf(1, 0), resolved.assignedCandidates())
        assertTrue(resolved.stepsUsed() > 0)

        // Multi-stack sharing a reserved group cap: two stacks of A (cap 2 each) share unreserved group cap 2.
        val groupBlocked = RecipeLookup.solveIngredientAssignment(
            listOf(listOf(0, 1), listOf(0, 1), listOf(0, 1)),
            intArrayOf(2, 2),
            intArrayOf(0, 0),
            intArrayOf(2),
            64
        )
        assertEquals(AssignmentStatus.MISSING_INGREDIENTS, groupBlocked.status())
        assertEquals(2, groupBlocked.assignedCandidates().count { it >= 0 })

        // Cross-group displacement when group 0 is full (cap 1 across stacks 0 and 1):
        // ing0 picks stack 0 (g0), ing1 picks stack 1 (blocked on g0 cap 1) -> displaces ing0 to stack 2 (g1).
        val crossGroup = RecipeLookup.solveIngredientAssignment(
            listOf(listOf(0, 2), listOf(1)),
            intArrayOf(1, 1, 1),
            intArrayOf(0, 0, 1),
            intArrayOf(1, 1),
            64
        )
        assertEquals(AssignmentStatus.SATISFIED, crossGroup.status())
        assertArrayEquals(intArrayOf(2, 1), crossGroup.assignedCandidates())

        // Tight search step limit reports SEARCH_BUDGET_EXHAUSTED distinctly from MISSING_INGREDIENTS.
        val exhausted = RecipeLookup.solveIngredientAssignment(
            listOf(listOf(0, 1), listOf(0)),
            intArrayOf(1, 1),
            null,
            null,
            0
        )
        assertEquals(AssignmentStatus.SEARCH_BUDGET_EXHAUSTED, exhausted.status())

        // Genuine shortage reports MISSING_INGREDIENTS.
        val missing = RecipeLookup.solveIngredientAssignment(
            listOf(listOf(0), listOf(0)),
            intArrayOf(1),
            null,
            null,
            64
        )
        assertEquals(AssignmentStatus.MISSING_INGREDIENTS, missing.status())
    }

    @Test
    fun `FurnaceStatusSnapshot 10-arg constructor defaults progressKnown true and 11-arg preserves false`() {
        val vanilla = FurnaceStatusSnapshot(1, 12, 24, 4, "minecraft:raw_iron", 2, "minecraft:coal", 1, "minecraft:iron_ingot", true)
        assertTrue(vanilla.progressKnown())
        assertEquals(12, vanilla.cookProgress())
        assertEquals(24, vanilla.cookTotalTime())

        val modded = FurnaceStatusSnapshot(0, -1, -1, 4, "minecraft:raw_iron", 0, "minecraft:air", 1, "minecraft:iron_ingot", false, false)
        assertFalse(modded.progressKnown())
        assertEquals(-1, modded.cookProgress())
        assertEquals(-1, modded.cookTotalTime())
    }
}
