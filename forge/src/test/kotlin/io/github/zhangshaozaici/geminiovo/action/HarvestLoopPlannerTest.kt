package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.HarvestSession
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.HarvestSummary
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.LiveBlockDecision
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ScannedTarget
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SelectionKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SlotKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.TargetState
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolAction
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolCandidate
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.function.Predicate

class HarvestLoopPlannerTest {

    private fun assertAccountingInvariant(s: HarvestSummary) {
        assertEquals(
            s.matched,
            s.confirmed + s.skipped + s.unresolved + s.remaining + s.failed,
            "matched must equal confirmed + skipped + unresolved + remaining + failed: $s"
        )
    }

    private fun log(x: Int, y: Int, z: Int, id: String = "minecraft:oak_log") =
        ScannedTarget(BlockPosDto(x, y, z), id)

    @Test
    fun `doc23 6-log hand-calculated counter-example with late confirm duplicate and stop lock`() {
        val origin = BlockPosDto(12, 66, -4)
        val logs = listOf(
            log(12, 64, -4),
            log(12, 65, -4),
            log(12, 66, -4),
            log(12, 67, -4),
            log(12, 68, -4),
            log(12, 69, -4)
        )
        val session = HarvestSession.create(
            origin,
            3,
            setOf("minecraft:oak_log"),
            HarvestLoopPlanner.ORDER_BOTTOM_UP,
            6,
            logs
        )

        val totalJobBreakBudget = 6
        fun remainingBudget() = totalJobBreakBudget - session.summary().breakBudgetOccupied

        // 1 & 2: Two logs confirmed
        assertTrue(session.beginBreakAttempt(logs[0].pos, "op-1", remainingBudget()))
        assertTrue(session.recordOpConfirmed("op-1"))
        assertTrue(session.beginBreakAttempt(logs[1].pos, "op-2", remainingBudget()))
        assertTrue(session.recordOpConfirmed("op-2"))

        // 3: One log turned air before break -> skipped, 0 budget consumed
        assertEquals(
            LiveBlockDecision.SKIP_ALREADY_AIR,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:air", true)
        )
        assertTrue(session.recordSkipAlreadyAir(logs[2].pos))

        // 4: 3rd write missing packet -> unresolved, occupies 1 break budget
        assertTrue(session.beginBreakAttempt(logs[3].pos, "op-3", remainingBudget()))
        assertTrue(session.markOpUnresolved("op-3"))

        // Snapshot before late confirm
        val beforeLate = session.summary()
        assertAccountingInvariant(beforeLate)
        assertEquals(6, beforeLate.matched)
        assertEquals(3, beforeLate.attempted)
        assertEquals(2, beforeLate.confirmed)
        assertEquals(1, beforeLate.skipped)
        assertEquals(1, beforeLate.unresolved)
        assertEquals(2, beforeLate.remaining)
        assertEquals(0, beforeLate.failed)
        assertEquals(0, beforeLate.collected)
        assertEquals(0, beforeLate.replanted)
        assertEquals(3, beforeLate.breakBudgetOccupied)
        assertEquals(3, session.effectiveWriteCap(remainingBudget()))
        assertFalse(beforeLate.truncated)

        // Late confirm on op-3 -> unresolved 1->0, confirmed 2->3, breakBudgetOccupied stays 3 (no double charge!)
        assertTrue(session.recordOpConfirmed("op-3"))
        val afterLate = session.summary()
        assertAccountingInvariant(afterLate)
        assertEquals(6, afterLate.matched)
        assertEquals(3, afterLate.attempted)
        assertEquals(3, afterLate.confirmed)
        assertEquals(1, afterLate.skipped)
        assertEquals(0, afterLate.unresolved)
        assertEquals(2, afterLate.remaining)
        assertEquals(0, afterLate.collected)
        assertEquals(3, afterLate.breakBudgetOccupied)
        assertEquals(3, session.effectiveWriteCap(remainingBudget()))

        // Duplicate late confirm is strictly idempotent
        assertFalse(session.recordOpConfirmed("op-3"))
        val afterDup = session.summary()
        assertEquals(afterLate, afterDup)

        // Unknown external opId never credits anything
        assertFalse(session.recordOpConfirmed("op-external"))
        assertEquals(afterLate, session.summary())

        // Stop freezes remaining 2 untouched logs so zero further targets can be selected or started
        session.markStopped()
        val afterStop = session.summary()
        assertAccountingInvariant(afterStop)
        assertEquals(TargetState.STOPPED, session.targetState(logs[4].pos))
        assertEquals(TargetState.STOPPED, session.targetState(logs[5].pos))
        assertEquals(2, afterStop.remaining)
        assertEquals(HarvestLoopPlanner.STOP_OWNER_STOPPED, afterStop.stopReason)
        assertEquals(0, session.effectiveWriteCap(remainingBudget()))

        val sel = session.selectNextTarget(Predicate { true }, BlockPosDto(10, 64, -4))
        assertEquals(SelectionKind.STOPPED, sel.kind)
        assertNull(sel.target)
        assertFalse(session.beginBreakAttempt(logs[4].pos, "op-4", remainingBudget()))
        assertEquals(3, session.summary().attempted)

        // Collected only increments from explicit verified pickup attribution
        session.recordCollected(2)
        assertEquals(2, session.summary().collected)
        assertThrows(IllegalArgumentException::class.java) { session.recordCollected(-1) }
    }

    @Test
    fun `frozen target set filters by exact id and 3D euclidean radius sorts deterministically and flags truncation`() {
        val origin = BlockPosDto(0, 64, 0)
        val targets = listOf(
            log(2, 64, 0, "minecraft:spruce_log"),   // wrong block id
            log(3, 64, 1, "minecraft:oak_log"),      // dist^2 = 10 > 3^2=9 -> outside
            log(0, 65, 0, "minecraft:oak_log"),      // dist^2 = 1, (65,0,0)
            log(1, 64, 0, "minecraft:oak_log"),      // dist^2 = 1, (64,1,0)
            log(-1, 64, 0, "minecraft:oak_log"),     // dist^2 = 1, (64,-1,0)
            log(0, 64, 3, "minecraft:oak_log"),      // dist^2 = 9 (boundary inclusive)
            log(1, 64, 0, "minecraft:oak_log")       // duplicate pos -> ignored
        )

        val nearest = HarvestSession.create(origin, 3, setOf("minecraft:oak_log"), "nearest", 10, targets)
        assertFalse(nearest.truncated())
        assertEquals(
            listOf(
                BlockPosDto(-1, 64, 0),
                BlockPosDto(1, 64, 0),
                BlockPosDto(0, 65, 0),
                BlockPosDto(0, 64, 3)
            ),
            nearest.frozenTargets().map { it.pos }
        )

        val topDown = HarvestSession.create(origin, 3, setOf("minecraft:oak_log"), "top_down", 2, targets)
        assertTrue(topDown.truncated())
        assertEquals(
            listOf(BlockPosDto(0, 65, 0), BlockPosDto(-1, 64, 0)),
            topDown.frozenTargets().map { it.pos }
        )

        val scanTrunc = HarvestSession.create(
            origin, 3, setOf("minecraft:oak_log"), "bottom_up", 10, listOf(log(0, 64, 0)), true
        )
        assertTrue(scanTrunc.truncated())

        assertThrows(IllegalArgumentException::class.java) {
            HarvestSession.create(origin, 0, setOf("minecraft:oak_log"), "nearest", 4, emptyList())
        }
        assertThrows(IllegalArgumentException::class.java) {
            HarvestSession.create(origin, 9, setOf("minecraft:oak_log"), "nearest", 4, emptyList())
        }
        assertThrows(IllegalArgumentException::class.java) {
            HarvestSession.create(origin, 3, setOf("#minecraft:logs"), "nearest", 4, emptyList())
        }
        assertThrows(IllegalArgumentException::class.java) {
            HarvestSession.create(origin, 3, setOf("minecraft:oak_log"), "spiral", 4, emptyList())
        }
        assertThrows(IllegalArgumentException::class.java) {
            HarvestSession.create(origin, 3, setOf("minecraft:oak_log"), "nearest", 65, emptyList())
        }
    }

    @Test
    fun `effectiveWriteCap caps at min of maxBlocks minus occupied and remainingBreakBudget`() {
        val session = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            4,
            listOf(log(0, 64, 0), log(0, 65, 0), log(0, 66, 0), log(0, 67, 0))
        )
        // maxBlocks=4, remainingBreakBudget=2 -> capped at 2
        assertEquals(2, session.effectiveWriteCap(2))
        // Start op-1 (occupied=1, remainingBreakBudget=10) -> maxBlocks-occupied = 3
        assertTrue(session.beginBreakAttempt(BlockPosDto(0, 64, 0), "op-1", 10))
        assertEquals(3, session.effectiveWriteCap(10))
        // Unissued abort frees occupation cleanly
        assertTrue(session.abortUnissuedOp("op-1"))
        assertEquals(0, session.summary().attempted)
        assertEquals(0, session.summary().breakBudgetOccupied)
        assertEquals(4, session.effectiveWriteCap(10))
        assertEquals(TargetState.PENDING, session.targetState(BlockPosDto(0, 64, 0)))

        // Confirmed + unresolved keep occupying maxBlocks; skipped air does not consume
        assertTrue(session.beginBreakAttempt(BlockPosDto(0, 64, 0), "op-2", 4))
        assertTrue(session.recordOpConfirmed("op-2"))
        assertTrue(session.recordSkipAlreadyAir(BlockPosDto(0, 65, 0)))
        assertTrue(session.beginBreakAttempt(BlockPosDto(0, 66, 0), "op-3", 3))
        assertTrue(session.markOpUnresolved("op-3"))
        assertEquals(2, session.summary().breakBudgetOccupied)
        assertEquals(2, session.effectiveWriteCap(5))
        assertEquals(1, session.effectiveWriteCap(1))
    }

    @Test
    fun `markOpFailed accounts for failed target and only frees budget when unconsumed`() {
        val log1 = log(0, 64, 0)
        val log2 = log(0, 65, 0)
        val log3 = log(0, 66, 0)
        val session = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            3,
            listOf(log1, log2, log3)
        )
        assertTrue(session.beginBreakAttempt(log1.pos, "op-1", 3))
        assertTrue(session.markOpFailed("op-1", true))
        assertEquals(TargetState.FAILED, session.targetState(log1.pos))
        assertEquals(1, session.summary().breakBudgetOccupied)
        assertEquals(1, session.summary().failed)
        assertAccountingInvariant(session.summary())

        // Second consecutive failed op frees budget when unconsumed, and trips no-progress cap
        assertTrue(session.beginBreakAttempt(log2.pos, "op-2", 2))
        assertTrue(session.markOpFailed("op-2", false))
        assertEquals(TargetState.FAILED, session.targetState(log2.pos))
        assertEquals(1, session.summary().breakBudgetOccupied)
        assertEquals(2, session.summary().failed)
        assertTrue(session.isStopped())
        assertEquals(HarvestLoopPlanner.STOP_MAX_NO_PROGRESS, session.stopReason())
        assertEquals(TargetState.STOPPED, session.targetState(log3.pos))
        assertAccountingInvariant(session.summary())
    }

    @Test
    fun `selectNextTarget always prefers reachable target at current stand pos before relocating`() {
        val farFirst = log(0, 64, 0)
        val nearSecond = log(0, 65, 0)
        val nearThird = log(0, 66, 0)
        val session = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            4,
            setOf("minecraft:oak_log"),
            "bottom_up",
            6,
            listOf(farFirst, nearSecond, nearThird)
        )
        val stand = BlockPosDto(2, 65, 0)
        val reachable = setOf(nearSecond.pos, nearThird.pos)

        val firstPick = session.selectNextTarget(Predicate { it in reachable }, stand)
        assertEquals(SelectionKind.REACHABLE_HERE, firstPick.kind)
        assertEquals(nearSecond.pos, firstPick.target?.pos)

        assertTrue(session.beginBreakAttempt(nearSecond.pos, "op-1", 6))
        assertTrue(session.recordOpConfirmed("op-1"))

        val secondPick = session.selectNextTarget(Predicate { it in reachable }, stand)
        assertEquals(SelectionKind.REACHABLE_HERE, secondPick.kind)
        assertEquals(nearThird.pos, secondPick.target?.pos)

        assertTrue(session.beginBreakAttempt(nearThird.pos, "op-2", 5))
        assertTrue(session.recordOpConfirmed("op-2"))

        // Only now that no pending target is reachable does it request relocation
        val thirdPick = session.selectNextTarget(Predicate { it in reachable }, stand)
        assertEquals(SelectionKind.RELOCATE_REQUIRED, thirdPick.kind)
        assertEquals(farFirst.pos, thirdPick.target?.pos)
    }

    @Test
    fun `relocate cap of 2 and consecutive no-progress cap of 2 stop cleanly with explicit reasons`() {
        val single = log(0, 64, 0)
        val singleSession = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "nearest",
            4,
            listOf(single)
        )
        assertTrue(singleSession.recordRelocationAttempt(single.pos))
        assertTrue(singleSession.recordRelocationAttempt(single.pos))
        // Third relocation exceeds cap -> target fails and single-target session halts
        assertFalse(singleSession.recordRelocationAttempt(single.pos))
        assertEquals(TargetState.FAILED, singleSession.targetState(single.pos))
        assertEquals(HarvestLoopPlanner.STOP_MAX_RELOCATES, singleSession.stopReason())
        assertAccountingInvariant(singleSession.summary())

        // Two targets exhausting relocate cap without ever reaching stops cleanly via selector
        val a = log(0, 64, 0)
        val b = log(1, 64, 0)
        val twoSession = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            4,
            listOf(a, b)
        )
        assertTrue(twoSession.recordRelocationAttempt(a.pos))
        assertTrue(twoSession.recordRelocationAttempt(a.pos))
        // Selector skips exhausted `a` and asks to relocate for `b`
        val pickB = twoSession.selectNextTarget(Predicate { false }, BlockPosDto(3, 64, 0))
        assertEquals(SelectionKind.RELOCATE_REQUIRED, pickB.kind)
        assertEquals(b.pos, pickB.target?.pos)
        assertTrue(twoSession.recordRelocationAttempt(b.pos))
        assertTrue(twoSession.recordRelocationAttempt(b.pos))
        // Now both are at cap 2 and unreachable -> stops cleanly
        val exhausted = twoSession.selectNextTarget(Predicate { false }, BlockPosDto(3, 64, 0))
        assertEquals(SelectionKind.STOPPED, exhausted.kind)
        assertEquals(HarvestLoopPlanner.STOP_MAX_RELOCATES, exhausted.stopReason)
        assertEquals(HarvestLoopPlanner.STOP_MAX_RELOCATES, twoSession.stopReason())
        assertAccountingInvariant(twoSession.summary())

        // Consecutive no-progress cap of 2
        val npSession = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            4,
            listOf(a, b, log(2, 64, 0))
        )
        npSession.recordRelocationFailure(a.pos)
        assertEquals(1, npSession.consecutiveNoProgress())
        assertFalse(npSession.isStopped())
        npSession.recordRelocationFailure(a.pos)
        assertEquals(2, npSession.consecutiveNoProgress())
        assertTrue(npSession.isStopped())
        assertEquals(HarvestLoopPlanner.STOP_MAX_NO_PROGRESS, npSession.stopReason())
        assertAccountingInvariant(npSession.summary())
    }

    @Test
    fun `classifyLiveBlock handles match air with skipIfAir and replaced non-air block halt`() {
        assertEquals(
            LiveBlockDecision.PROCEED,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:oak_log", false)
        )
        assertEquals(
            LiveBlockDecision.SKIP_ALREADY_AIR,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:air", true)
        )
        assertEquals(
            LiveBlockDecision.SKIP_ALREADY_AIR,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:cave_air", true)
        )
        assertEquals(
            LiveBlockDecision.SKIP_ALREADY_AIR,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:void_air", true)
        )
        assertEquals(
            LiveBlockDecision.STOP_BLOCK_DISAPPEARED,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:air", false)
        )
        assertEquals(
            LiveBlockDecision.STOP_BLOCK_REPLACED,
            HarvestLoopPlanner.classifyLiveBlock("minecraft:oak_log", "minecraft:oak_planks", true)
        )
    }

    @Test
    fun `detectOutOfScopeMutation halts immediately and never credits chain-mined logs`() {
        val log1 = log(0, 64, 0)
        val log2 = log(0, 65, 0)
        val session = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            4,
            listOf(log1, log2)
        )
        assertTrue(session.beginBreakAttempt(log1.pos, "op-1", 4))
        // Mutations strictly inside frozen set do not trigger out-of-scope halt, and do not credit log2
        assertFalse(session.detectOutOfScopeMutation(listOf(log1.pos, log2.pos)))
        assertFalse(session.isStopped())
        assertEquals(TargetState.PENDING, session.targetState(log2.pos))

        val outsideLeaf = BlockPosDto(1, 66, 0)
        assertTrue(session.detectOutOfScopeMutation(listOf(log1.pos, outsideLeaf)))
        assertTrue(session.isStopped())
        assertEquals(HarvestLoopPlanner.STOP_CHAIN_MUTATION, session.stopReason())
        assertEquals(listOf(outsideLeaf), session.outOfScopeMutations())
        // External chain-mining never credits log1 or log2 as confirmed
        assertEquals(0, session.summary().confirmed)
        assertEquals(TargetState.IN_FLIGHT, session.targetState(log1.pos))
        assertEquals(TargetState.STOPPED, session.targetState(log2.pos))
        assertAccountingInvariant(session.summary())
    }

    @Test
    fun `stop after in-flight op still allows idempotent late confirmation without touching stopped targets`() {
        val log1 = log(0, 64, 0)
        val log2 = log(0, 65, 0)
        val session = HarvestSession.create(
            BlockPosDto(0, 64, 0),
            3,
            setOf("minecraft:oak_log"),
            "bottom_up",
            4,
            listOf(log1, log2)
        )
        assertTrue(session.beginBreakAttempt(log1.pos, "op-1", 4))
        session.markStopped("owner_stopped")
        assertEquals(TargetState.IN_FLIGHT, session.targetState(log1.pos))
        assertEquals(TargetState.STOPPED, session.targetState(log2.pos))

        // Already-issued op-1 may still settle via late inbound evidence
        assertTrue(session.recordOpConfirmed("op-1"))
        assertEquals(TargetState.CONFIRMED, session.targetState(log1.pos))
        assertEquals(TargetState.STOPPED, session.targetState(log2.pos))
        assertEquals("owner_stopped", session.stopReason())
        assertAccountingInvariant(session.summary())
    }

    @Test
    fun `selectBestTool prioritizes explicit request excludes reserved and unusable and ranks speed then swap overhead`() {
        val ironMain = ToolCandidate(SlotKind.MAIN_HAND, 36, 0, "minecraft:iron_axe", 6.0, 120, 250, true, false, true)
        val ironHotbar = ToolCandidate(SlotKind.HOTBAR, 37, 1, "minecraft:iron_axe", 6.0, 240, 250, true, false, true)
        val ironInv = ToolCandidate(SlotKind.MAIN_INVENTORY, 9, -1, "minecraft:iron_axe", 6.0, 250, 250, true, false, true)
        val diamondReserved = ToolCandidate(SlotKind.HOTBAR, 38, 2, "minecraft:diamond_axe", 8.0, 1500, 1561, true, true, true)
        val diamondBroken = ToolCandidate(SlotKind.MAIN_INVENTORY, 10, -1, "minecraft:diamond_axe", 8.0, 0, 1561, true, false, false)

        // Same speed: prefers MAIN_HAND over HOTBAR over MAIN_INVENTORY even when hotbar/inv has higher durability
        val keepMain = HarvestLoopPlanner.selectBestTool(
            listOf(ironInv, ironHotbar, ironMain, diamondReserved, diamondBroken),
            null,
            true
        )
        assertEquals(ToolAction.KEEP_MAIN_HAND, keepMain.action)
        assertEquals(ironMain, keepMain.candidate)

        // Without main hand: prefers HOTBAR over MAIN_INVENTORY on equal speed
        val pickHotbar = HarvestLoopPlanner.selectBestTool(listOf(ironInv, ironHotbar), null, true)
        assertEquals(ToolAction.SELECT_HOTBAR, pickHotbar.action)
        assertEquals(ironHotbar, pickHotbar.candidate)

        // Strictly faster usable tool in MAIN_INVENTORY beats slower MAIN_HAND tool via SELF_SWAP
        val diamondInv = ToolCandidate(SlotKind.MAIN_INVENTORY, 11, -1, "minecraft:diamond_axe", 8.0, 500, 1561, true, false, true)
        val swapFaster = HarvestLoopPlanner.selectBestTool(listOf(ironMain, diamondInv), null, true)
        assertEquals(ToolAction.SELF_SWAP, swapFaster.action)
        assertEquals(diamondInv, swapFaster.candidate)

        // Same speed & slot kind: higher durability wins, then lower menuSlotIndex
        val ironHotbarLow = ToolCandidate(SlotKind.HOTBAR, 36, 0, "minecraft:iron_axe", 6.0, 50, 250, true, false, true)
        val ironHotbarHighA = ToolCandidate(SlotKind.HOTBAR, 39, 3, "minecraft:iron_axe", 6.0, 200, 250, true, false, true)
        val ironHotbarHighB = ToolCandidate(SlotKind.HOTBAR, 40, 4, "minecraft:iron_axe", 6.0, 200, 250, true, false, true)
        val durTie = HarvestLoopPlanner.selectBestTool(listOf(ironHotbarLow, ironHotbarHighB, ironHotbarHighA), null, true)
        assertEquals(ToolAction.SELECT_HOTBAR, durTie.action)
        assertEquals(ironHotbarHighA, durTie.candidate)

        // Explicit requested itemId wins even if slower than another tool
        val stoneAxe = ToolCandidate(SlotKind.HOTBAR, 41, 5, "minecraft:stone_axe", 4.0, 100, 131, true, false, true)
        val explicitChoice = HarvestLoopPlanner.selectBestTool(listOf(diamondInv, stoneAxe), "minecraft:stone_axe", true)
        assertEquals(ToolAction.SELECT_HOTBAR, explicitChoice.action)
        assertEquals(stoneAxe, explicitChoice.candidate)
        assertEquals("requested_tool_selected", explicitChoice.reason)

        // Explicit requested itemId missing or reserved NEVER silently swaps to another tool
        val missingExplicit = HarvestLoopPlanner.selectBestTool(listOf(ironMain, diamondInv), "minecraft:netherite_axe", true)
        assertEquals(ToolAction.NONE, missingExplicit.action)
        assertNull(missingExplicit.candidate)
        assertEquals("requested_tool_missing", missingExplicit.reason)

        val reservedExplicit = HarvestLoopPlanner.selectBestTool(listOf(ironMain, diamondReserved), "minecraft:diamond_axe", true)
        assertEquals(ToolAction.NONE, reservedExplicit.action)
        assertNull(reservedExplicit.candidate)
        assertEquals("requested_tool_reserved", reservedExplicit.reason)

        // Excludes !canCorrectlyHarvest when requiresCorrectTool=true, allows when false
        val wrongTool = ToolCandidate(SlotKind.MAIN_HAND, 36, 0, "minecraft:wooden_pickaxe", 2.0, 50, 59, false, false, true)
        val deniedWrong = HarvestLoopPlanner.selectBestTool(listOf(wrongTool), null, true)
        assertEquals(ToolAction.NONE, deniedWrong.action)
        assertNotNull(deniedWrong.reason)

        val allowedWrong = HarvestLoopPlanner.selectBestTool(listOf(wrongTool), null, false)
        assertEquals(ToolAction.KEEP_MAIN_HAND, allowedWrong.action)
        assertEquals(wrongTool, allowedWrong.candidate)
    }
}
