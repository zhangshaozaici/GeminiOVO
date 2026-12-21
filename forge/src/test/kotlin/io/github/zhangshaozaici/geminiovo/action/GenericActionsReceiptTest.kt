package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import net.minecraft.SharedConstants
import net.minecraft.network.protocol.game.ClientboundOpenScreenPacket
import net.minecraft.world.entity.player.Player
import net.minecraft.world.inventory.AbstractContainerMenu
import net.minecraft.world.inventory.ChestMenu
import net.minecraft.world.inventory.DispenserMenu
import net.minecraft.world.inventory.FurnaceMenu
import net.minecraft.world.inventory.HopperMenu
import net.minecraft.world.inventory.ShulkerBoxMenu
import net.minecraft.world.item.ItemStack
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import sun.misc.Unsafe
import java.util.function.IntSupplier

class GenericActionsReceiptTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
            val f = net.minecraft.server.Bootstrap::class.java.getDeclaredField("isBootstrapped").apply { isAccessible = true }
            f.setBoolean(null, true)
            net.minecraft.core.registries.BuiltInRegistries.REGISTRY.keySet()
        }

        private fun allocateMenu(cls: Class<out AbstractContainerMenu>): AbstractContainerMenu {
            val f = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
            val unsafe = f.get(null) as Unsafe
            return unsafe.allocateInstance(cls) as AbstractContainerMenu
        }
    }

    private class DummyModMenu(containerId: Int) : AbstractContainerMenu(null, containerId) {
        override fun quickMoveStack(player: Player, index: Int): ItemStack = ItemStack.EMPTY
        override fun stillValid(player: Player): Boolean = true
    }

    @Test
    fun `menu click receipt confirms non-conservative slot and cursor changes only on exact matching packets`() {
        val journal = OperationJournal()
        val chestPos = BlockPosDto(4, 64, 4)
        val menuGen = 5L

        val baseSlots = mapOf(
            0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:stick", 2),
            2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:air", 0),
            3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:dirt", 1)
        )
        val op = journal.beginMenuClickOp(
            "job-mc", "c1", chestPos, 7, 3, 0, "minecraft:stick", 10L,
            baseSlots, "minecraft:air", 0, "minecraft:overworld", listOf(chestPos), menuGen
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.setMenuClickExpectedDelta(
            op.opId,
            mapOf(
                0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:air", 0),
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:torch", 4)
            ),
            true, "minecraft:torch", 1, 10L
        )

        // Wrong menuGeneration (both +1 and 0L) MUST be ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("wrong-gen:0", 11L, 7, 1, 0, "minecraft:air", 0, menuGen + 1L)
        )
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("zero-gen:0", 11L, 7, 1, 0, "minecraft:air", 0, 0L)
        )
        journal.reconcileAtTick(12L)
        var rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.MISSING, rec.evidenceSource)
        assertFalse(rec.settled)

        // Slot 0 alone (missing slot 2 & carried) -> MUST stay UNKNOWN
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("mc:0:s2", 12L, 7, 2, 0, "minecraft:air", 0, menuGen)
        )
        // Stale stateId on slot 0 attempting to revert -> MUST be ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("mc:0:stale", 12L, 7, 1, 0, "minecraft:stick", 2, menuGen)
        )
        journal.reconcileAtTick(13L)
        rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertFalse(rec.settled)

        // Slot 2 arrives (still missing carried) -> MUST stay UNKNOWN
        val slot2Ev = PacketEvidenceBus.ContainerSlotPacketEvidence("mc:2:s3", 13L, 7, 3, 2, "minecraft:torch", 4, menuGen)
        journal.onEvidence(slot2Ev)
        journal.onEvidence(slot2Ev) // duplicate ignored
        journal.reconcileAtTick(14L)
        rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertFalse(rec.settled)

        // Wrong menuGeneration carried packet ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("mc:cur:bad", 14L, -1, 4, -1, "minecraft:torch", 1, menuGen + 1L)
        )
        assertFalse(journal.getOperation(op.opId).settled)

        assertFalse(journal.ownsConfirmedCursor("job-mc", 7, menuGen, "minecraft:torch", 1))
        // Matching carried slot (-1, -1) confirms non-conservative delta!
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("mc:cur:ok", 14L, -1, 4, -1, "minecraft:torch", 1, menuGen)
        )
        rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec.evidenceSource)
        assertTrue(rec.menuClickConfirmed)
        assertEquals(3, rec.menuClickChangedCount)
        assertTrue(journal.ownsConfirmedCursor("job-mc", 7, menuGen, "minecraft:torch", 1))
        assertFalse(journal.ownsConfirmedCursor("other", 7, menuGen, "minecraft:torch", 1))
        assertFalse(journal.ownsConfirmedCursor("job-mc", 7, menuGen + 1, "minecraft:torch", 1))
        assertFalse(journal.ownsConfirmedCursor("job-mc", 8, menuGen, "minecraft:torch", 1))
        assertFalse(journal.ownsConfirmedCursor("job-mc", 7, menuGen, "minecraft:stick", 1))
        assertFalse(journal.ownsConfirmedCursor("job-mc", 7, menuGen, "minecraft:torch", 2))
        assertEquals(0, rec.pendingUnknownCount)
        assertTrue(rec.settled)
    }

    @Test
    fun `menu click receipt marks unexpected slot change ambiguous, tracks cursor ambiguity, and supports no-op`() {
        val journal = OperationJournal()
        val pos = BlockPosDto(1, 64, 1)
        val baseSlots = mapOf(
            0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_ingot", 4),
            1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:gold_ingot", 2)
        )
        val op = journal.beginMenuClickOp(
            "job-mc-amb", "c1", pos, 9, 27, 0, "minecraft:iron_ingot", 1L,
            baseSlots, "minecraft:air", 0, "minecraft:overworld", listOf(pos), 3L
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.setMenuClickExpectedDelta(
            op.opId,
            mapOf(0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:air", 0)),
            true, "minecraft:iron_ingot", 4, 1L
        )
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "content:9:1", 2L, 9, 1,
                listOf(
                    PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:air", 0),
                    PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:gold_ingot", 1)
                ),
                "minecraft:iron_ingot", 4, 3L
            )
        )
        journal.reconcileAtTick(3L)
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, rec.evidenceSource)
        assertTrue(rec.thirdPartyInterference)
        assertFalse(rec.settled)
        assertTrue(journal.allUnresolvedFootprints.any { it.opId == op.opId && it.hasCursorAmbiguity })

        // Closing menu keeps it unknown
        journal.onEvidence(PacketEvidenceBus.ContainerCloseEvidence("close:9", 4L, 9))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // No-op click settles cleanly as NONE
        val noop = journal.beginMenuClickOp(
            "job-mc-noop", "c2", pos, 10, 27, 0, "minecraft:air", 5L,
            mapOf(0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:air", 0)),
            "minecraft:air", 0, "minecraft:overworld", listOf(pos), 4L
        )
        journal.markMenuClickNoOp(noop.opId, 5L, "no change")
        assertEquals(EffectsState.NONE, journal.getOperation(noop.opId).effects)
        assertEquals(0, journal.getOperation(noop.opId).pendingUnknownCount)
        assertTrue(journal.getOperation(noop.opId).settled)
    }

    @Test
    fun `block ops reconcile only from matching real inbound BlockUpdateEvidence and track budgets`() {
        val journal = OperationJournal()
        val pos = BlockPosDto(5, 64, 5)
        val breakOp = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-blk", "b1",
            "minecraft:overworld", pos, "minecraft:stone", "minecraft:air", 10L
        )
        journal.markBreakBudgetCounted(breakOp.opId)
        journal.markTransferClickIssued(breakOp.opId, true)
        assertEquals(1, journal.countBreakBudgetUsed("job-blk"))

        // Wrong dimension MUST be ignored
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:nether", 11L, pos, "minecraft:air", "minecraft:the_nether"))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(breakOp.opId).effects)
        assertFalse(journal.getOperation(breakOp.opId).settled)

        // Wrong position MUST be ignored
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:other", 11L, BlockPosDto(9, 64, 9), "minecraft:air", "minecraft:overworld"))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(breakOp.opId).effects)

        // Reverted/unchanged block state MUST NOT confirm break
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:revert", 12L, pos, "minecraft:stone", "minecraft:overworld"))
        var rec = journal.getOperation(breakOp.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, rec.evidenceSource)
        assertFalse(rec.settled)

        // Timeout without real air update stays UNKNOWN and exports unresolved record
        journal.markOpMissingTimeout(breakOp.opId, 42L, "timeout")
        assertTrue(journal.exportUnresolvedRecords().any { it.opId() == breakOp.opId })

        // Late real inbound air update confirms the original break op
        var lateCount = 0
        journal.addLateEvidenceListener { lateCount++ }
        val airEv = PacketEvidenceBus.BlockUpdateEvidence("blk:air", 45L, pos, "minecraft:air", "minecraft:overworld")
        journal.onEvidence(airEv)
        journal.onEvidence(airEv) // duplicate ignored
        rec = journal.getOperation(breakOp.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec.evidenceSource)
        assertTrue(rec.lateEvidenceApplied)
        assertEquals(1, lateCount)
        assertTrue(rec.detail.contains("break_budget=1"))

        // PLACE_BLOCK tracks place_budget and confirms on matching block id
        val placePos = BlockPosDto(6, 65, 6)
        val placeOp = journal.beginBlockOp(
            OperationJournal.OpKind.PLACE_BLOCK, "job-blk", "p1",
            "minecraft:overworld", placePos, "minecraft:air", "minecraft:cobblestone", 50L
        )
        journal.markPlaceBudgetCounted(placeOp.opId)
        journal.markTransferClickIssued(placeOp.opId, true)
        assertEquals(1, journal.countPlaceBudgetUsed("job-blk"))
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:wrong", 51L, placePos, "minecraft:dirt", "minecraft:overworld"))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(placeOp.opId).effects)
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:place", 52L, placePos, "minecraft:cobblestone", "minecraft:overworld"))
        val placeRec = journal.getOperation(placeOp.opId)
        assertEquals(EffectsState.CONFIRMED, placeRec.effects)
        assertTrue(placeRec.detail.contains("place_budget=1"))

        // USE_BLOCK on a lever: unchanged block ID without state change MUST NOT confirm;
        // real BlockUpdateEvidence changing block ID (or state signature once recorded) confirms.
        val leverPos = BlockPosDto(7, 64, 7)
        val useOp = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-blk", "u1",
            "minecraft:overworld", leverPos, "minecraft:lever", null, 60L
        )
        journal.markTransferClickIssued(useOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:lever-same", 61L, leverPos, "minecraft:lever", "minecraft:overworld"))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(useOp.opId).effects)
        assertFalse(journal.getOperation(useOp.opId).settled)
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("blk:lever-changed-id", 62L, leverPos, "minecraft:air", "minecraft:overworld"))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(useOp.opId).effects)
    }

    @Test
    fun `use item receipt confirms on hotbar or offhand slot change and ignores unchanged resend`() {
        val journal = OperationJournal()

        // Offhand slot 45: bucket -> water_bucket
        val op = journal.beginUseItemOp(
            "job-use", "u1", "minecraft:overworld", "minecraft:bucket", 45, 1, 10L
        )
        journal.markTransferClickIssued(op.opId, true)

        // Unchanged resend MUST NOT confirm
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("use:same", 11L, 0, 1, 45, "minecraft:bucket", 1)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertFalse(journal.getOperation(op.opId).settled)

        // Wrong slot MUST NOT confirm
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("use:wrong", 12L, 0, 2, 36, "minecraft:water_bucket", 1)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // Matching offhand slot change via Content packet confirms!
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "use:content", 13L, 0, 3,
                listOf(PacketEvidenceBus.SlotItemSnapshot(45, "minecraft:water_bucket", 1)),
                "minecraft:air", 0
            )
        )
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(0, rec.pendingUnknownCount)
        assertTrue(rec.settled)

        // Missing packet stays UNKNOWN on timeout
        val pearl = journal.beginUseItemOp("job-use-miss", "u2", "minecraft:overworld", "minecraft:ender_pearl", 36, 1, 20L)
        journal.markTransferClickIssued(pearl.opId, true)
        journal.markOpMissingTimeout(pearl.opId, 50L, "missing sync")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(pearl.opId).effects)
        assertEquals(EvidenceSource.MISSING, journal.getOperation(pearl.opId).evidenceSource)
    }

    @Test
    fun `standard safe storage menu classification matches spec and executor uses ActionRegistry and zero budget defaults`() {
        assertTrue(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(ChestMenu::class.java)))
        assertTrue(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(ShulkerBoxMenu::class.java)))
        assertTrue(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(HopperMenu::class.java)))
        assertTrue(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(DispenserMenu::class.java)))
        assertFalse(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(FurnaceMenu::class.java)))
        assertFalse(MenuTransfers.isStandardSafeStorageMenu(allocateMenu(DummyModMenu::class.java)))

        val executor = ActionExecutor(AccessPolicy(), OperationJournal())
        val breakField = ActionExecutor::class.java.getDeclaredField("remainingBreakBudgetSupplier").apply { isAccessible = true }
        val placeField = ActionExecutor::class.java.getDeclaredField("remainingPlaceBudgetSupplier").apply { isAccessible = true }
        assertEquals(0, (breakField.get(executor) as IntSupplier).asInt)
        assertEquals(0, (placeField.get(executor) as IntSupplier).asInt)
        executor.setBudgetSupplier({ 3 }, { 2 })
        assertEquals(3, (breakField.get(executor) as IntSupplier).asInt)
        assertEquals(2, (placeField.get(executor) as IntSupplier).asInt)

        val writeTypes = listOf("transfer_item", "drop_item", "deliver_to_owner", "menu_click", "break_block", "place_block", "use_block", "use_item")
        for (t in writeTypes) {
            val step = PlanStepDto("s-$t", t, BlockPosDto(0, 64, 0), null, null, null, null, null, null, null, null, null, null, null, emptyList(), emptyList(), emptyList(), null, emptyMap())
            executor.startStep("job-preempt", step, 1L)
            assertFalse(executor.hasInFlightWriteStep(), "$t before actionIssued should be false")
            executor.stepStateForTest.actionIssued = true
            assertTrue(executor.hasInFlightWriteStep(), "$t after actionIssued should defer preempt")
            executor.clearStep(null)
        }
        val hotbarStep = PlanStepDto("s-hb", "select_hotbar", null, null, null, null, null, null, null, null, null, null, null, null, emptyList(), emptyList(), emptyList(), null, emptyMap())
        executor.startStep("job-preempt", hotbarStep, 1L)
        executor.stepStateForTest.actionIssued = true
        assertFalse(executor.hasInFlightWriteStep(), "select_hotbar is safe to preempt")
    }

    @Test
    fun `menu snapshot diffs detect slot swaps and cursor changes non-conservatively`() {
        val before = MenuTransfers.MenuSnapshot(
            7, 2,
            mapOf(
                0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_ingot", 4),
                1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:gold_ingot", 4)
            ),
            mapOf(0 to false, 1 to false),
            "minecraft:air", 0
        )
        val after = MenuTransfers.MenuSnapshot(
            7, 2,
            mapOf(
                0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:gold_ingot", 4),
                1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:iron_ingot", 4)
            ),
            mapOf(0 to false, 1 to false),
            "minecraft:stick", 1
        )
        val diff = before.diffSlotsAgainst(after)
        assertEquals(2, diff.size)
        assertEquals("minecraft:gold_ingot", diff[0]?.itemId())
        assertEquals("minecraft:iron_ingot", diff[1]?.itemId())
        assertTrue(before.carriedDiffersFrom(after))
    }

    @Test
    fun `stopped block op on pos A is not superseded by block op on pos B or by drop op`() {
        val journal = OperationJournal()
        val posA = BlockPosDto(10, 64, 10)
        val posB = BlockPosDto(11, 64, 10)
        val opA = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-a", "b1",
            "minecraft:overworld", posA, "minecraft:stone", "minecraft:air", 1L
        )
        journal.markTransferClickIssued(opA.opId, true)
        journal.markJobInFlightStopped("job-a", 2L)

        journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-b", "b2",
            "minecraft:overworld", posB, "minecraft:stone", "minecraft:air", 3L
        )
        journal.beginDropOp("job-d", "d1", "minecraft:dirt", 1, 4L, 1, mapOf(9 to 1))

        assertTrue(journal.getOperation(opA.opId).acceptsContainerSync, "stopped break_block on posA should stay subscribed")
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("late:a", 5L, posA, "minecraft:air", "minecraft:overworld"))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(opA.opId).effects)
        assertTrue(journal.getOperation(opA.opId).lateEvidenceApplied)
    }

    @Test
    fun `cancelled or stopped-before-break ops release break and place budget counters`() {
        val journal = OperationJournal()
        val pos = BlockPosDto(2, 64, 2)

        val breakFail = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-budget", "b1",
            "minecraft:overworld", pos, "minecraft:stone", "minecraft:air", 1L
        )
        journal.markBreakBudgetCounted(breakFail.opId)
        journal.markTransferClickIssued(breakFail.opId, false)
        assertEquals(1, journal.countBreakBudgetUsed("job-budget"))
        journal.cancelOpBeforeClick(breakFail.opId, 2L, "aborted")
        assertEquals(0, journal.countBreakBudgetUsed("job-budget"))
        assertFalse(journal.getOperation(breakFail.opId).breakBudgetCounted)

        val placeFail = journal.beginBlockOp(
            OperationJournal.OpKind.PLACE_BLOCK, "job-budget", "p1",
            "minecraft:overworld", BlockPosDto(3, 64, 2), "minecraft:air", "minecraft:cobblestone", 3L
        )
        journal.markPlaceBudgetCounted(placeFail.opId)
        journal.markTransferClickIssued(placeFail.opId, false)
        assertEquals(1, journal.countPlaceBudgetUsed("job-budget"))
        journal.cancelOpBeforeClick(placeFail.opId, 4L, "preflight denied before useItemOn")
        assertEquals(0, journal.countPlaceBudgetUsed("job-budget"))
        assertFalse(journal.getOperation(placeFail.opId).placeBudgetCounted)

        // Stopped mid-mining before clickChangedAnything=true also releases budget
        val breakStopped = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-budget-stop", "b2",
            "minecraft:overworld", pos, "minecraft:stone", "minecraft:air", 5L
        )
        journal.markBreakBudgetCounted(breakStopped.opId)
        journal.markTransferClickIssued(breakStopped.opId, false)
        assertEquals(1, journal.countBreakBudgetUsed("job-budget-stop"))
        journal.markJobInFlightStopped("job-budget-stop", 6L)
        assertEquals(0, journal.countBreakBudgetUsed("job-budget-stop"))
        assertEquals(EffectsState.NONE, journal.getOperation(breakStopped.opId).effects)

        // Already-issued (clickChangedAnything=true) break stopped awaiting sync keeps budget charged
        val breakInFlight = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-budget-live", "b3",
            "minecraft:overworld", pos, "minecraft:stone", "minecraft:air", 7L
        )
        journal.markBreakBudgetCounted(breakInFlight.opId)
        journal.markTransferClickIssued(breakInFlight.opId, true)
        journal.markJobInFlightStopped("job-budget-live", 8L)
        assertEquals(1, journal.countBreakBudgetUsed("job-budget-live"))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(breakInFlight.opId).effects)
    }

    @Test
    fun `use block opening a gui confirms only on genuine inbound ContainerOpenEvidence`() {
        val journal = OperationJournal()
        val benchPos = BlockPosDto(8, 64, 8)
        val op = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-gui", "u1",
            "minecraft:overworld", benchPos, "minecraft:crafting_table", null, 10L
        )
        journal.markTransferClickIssued(op.opId, false)

        // Duplicate open packet ignored after settling; before open packet, stays unsettled
        assertFalse(journal.getOperation(op.opId).settled)
        val openEv = PacketEvidenceBus.ContainerOpenEvidence("open:11:2", 10L, 11, 2L)
        journal.onEvidence(openEv)
        journal.onEvidence(openEv)
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec.evidenceSource)
        assertEquals(0, rec.pendingUnknownCount)
        assertTrue(rec.settled)
        assertTrue(rec.detail.contains("containerId=11"))

        // Without either BlockUpdateEvidence or ContainerOpenEvidence, stays UNKNOWN on timeout
        val unconfirmed = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-gui-miss", "u2",
            "minecraft:overworld", benchPos, "minecraft:chest", null, 20L
        )
        journal.markTransferClickIssued(unconfirmed.opId, true)
        journal.markOpMissingTimeout(unconfirmed.opId, 50L, "timeout")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(unconfirmed.opId).effects)
        assertEquals(EvidenceSource.MISSING, journal.getOperation(unconfirmed.opId).evidenceSource)
    }

    @Test
    fun `R1 lever A timeout followed by chest B open packet confirms only B and leaves A unknown`() {
        val journal = OperationJournal()
        val leverA = BlockPosDto(1, 64, 1)
        val chestB = BlockPosDto(5, 64, 1)
        val lateNotified = mutableListOf<String>()
        journal.addLateEvidenceListener { lateNotified.add(it.opId) }

        val opA = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-lever-a", "ua",
            "minecraft:overworld", leverA, "minecraft:lever", null, 10L
        )
        journal.markTransferClickIssued(opA.opId, true)
        journal.markOpMissingTimeout(opA.opId, 40L, "timeout awaiting lever A")

        val opB = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-chest-b", "ub",
            "minecraft:overworld", chestB, "minecraft:chest", null, 50L
        )
        journal.markTransferClickIssued(opB.opId, false)

        val openB = PacketEvidenceBus.ContainerOpenEvidence("open:chest-b:1", 51L, 12, 2L)
        journal.onEvidence(openB)
        // Duplicate replay MUST NOT spill over onto A after B settles
        journal.onEvidence(openB)

        val recB = journal.getOperation(opB.opId)
        val recA = journal.getOperation(opA.opId)
        assertEquals(EffectsState.CONFIRMED, recB.effects)
        assertTrue(recB.settled)
        assertEquals(EffectsState.UNKNOWN, recA.effects, "Chest B open packet must NOT confirm timed-out lever A")
        assertFalse(recA.settled)
        assertFalse(recA.lateEvidenceApplied)
        assertTrue(lateNotified.isEmpty())

        // Pre-op out-of-order open packet MUST NOT confirm A
        journal.onEvidence(PacketEvidenceBus.ContainerOpenEvidence("open:stale-pre-a", 5L, 13, 3L))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opA.opId).effects)

        // Two live unattributed ops MUST remain UNKNOWN on ambiguous open packet
        val opC = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-c", "uc",
            "minecraft:overworld", BlockPosDto(8, 64, 1), "minecraft:chest", null, 60L
        )
        journal.markTransferClickIssued(opC.opId, true)
        val opD = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-d", "ud",
            "minecraft:overworld", BlockPosDto(9, 64, 1), "minecraft:chest", null, 60L
        )
        journal.markTransferClickIssued(opD.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerOpenEvidence("open:ambig", 61L, 14, 4L))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opC.opId).effects)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opD.opId).effects)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opA.opId).effects)
    }

    @Test
    fun `R2 ActionRegistry allows valid from_step_ref placeholders while rejecting non-ref omissions`() {
        val takePosRef = PlanStepDto(
            "t1", "transfer_item", null, null, null, "take", "minecraft:iron_ingot", 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null,
            null, "s0.pos", null, null, null, null, null, null, null
        )
        assertEquals(null, ActionRegistry.validate(takePosRef))

        val takeItemRef = PlanStepDto(
            "t2", "transfer_item", BlockPosDto(1, 64, 1), null, null, "take", null, 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null,
            null, "s0.item_id", null, null, null, null, null, null, null
        )
        assertEquals(null, ActionRegistry.validate(takeItemRef))

        val takeBareRef = PlanStepDto(
            "t3", "transfer_item", null, null, null, "take", null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null,
            null, "s0", null, null, null, null, null, null, null
        )
        assertEquals(null, ActionRegistry.validate(takeBareRef))

        val breakPosRef = PlanStepDto(
            "b1", "break_block", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null,
            null, "s0.pos", null, null, null, null, null, null, null
        )
        assertEquals(null, ActionRegistry.validate(breakPosRef))

        // Non-ref omission and mismatched ref field must still be rejected
        val noRefMissingItem = PlanStepDto(
            "t4", "transfer_item", BlockPosDto(1, 64, 1), null, null, "take", null, 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        assertTrue(ActionRegistry.validate(noRefMissingItem) != null)

        val posRefMissingItem = PlanStepDto(
            "t5", "transfer_item", null, null, null, "take", null, 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null,
            null, "s0.pos", null, null, null, null, null, null, null
        )
        assertTrue(ActionRegistry.validate(posRefMissingItem) != null)
    }

    @Test
    fun `R1 PacketEvidenceBus captures InteractionContext and session on ClientboundOpenScreenPacket and OperationJournal isolates sessions, baselines, entities, and blockstate signatures`() {
        val bus = PacketEvidenceBus(true)
        val journal = OperationJournal()
        bus.addListener(journal)

        val chestB = BlockPosDto(5, 64, 5)
        val leverA = BlockPosDto(1, 64, 1)
        val lateOps = mutableListOf<String>()
        journal.addLateEvidenceListener { lateOps.add(it.opId) }

        assertEquals("session-1", bus.connectionSessionId)

        // Lever A timed out on session-1 with baselineMenuGeneration=0
        bus.setCurrentTick(10L)
        val opA = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-a", "ua", "minecraft:overworld", leverA,
            "minecraft:lever", null, "Block{minecraft:lever}[face=wall,facing=north,powered=false]",
            0L, bus.connectionSessionId, 10L
        )
        journal.markTransferClickIssued(opA.opId, true)
        journal.markOpMissingTimeout(opA.opId, 30L, "timeout A")
        assertEquals(30L, journal.getOperation(opA.opId).stoppedAtTick)

        // Unchanged blockstate signature MUST NOT confirm USE_BLOCK; changed signature MUST confirm later
        journal.onEvidence(
            PacketEvidenceBus.BlockUpdateEvidence(
                "blk:a-same-sig", 31L, leverA, "minecraft:lever", "minecraft:overworld",
                "Block{minecraft:lever}[face=wall,facing=north,powered=false]"
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opA.opId).effects)

        // Chest B issued on session-1 with InteractionContext -> ClientboundOpenScreenPacket attributes ONLY to B
        bus.setCurrentTick(40L)
        val opB = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-b", "ub", "minecraft:overworld", chestB,
            "minecraft:chest", null, "Block{minecraft:chest}[facing=north]",
            0L, bus.connectionSessionId, 40L
        )
        journal.markTransferClickIssued(opB.opId, false)

        val unsafeField = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeField.get(null) as Unsafe
        val openPkt = unsafe.allocateInstance(ClientboundOpenScreenPacket::class.java) as ClientboundOpenScreenPacket
        val cidField = ClientboundOpenScreenPacket::class.java.declaredFields.first { it.type == Int::class.javaPrimitiveType }
            .apply { isAccessible = true }
        cidField.setInt(openPkt, 21)

        var capturedOpen: PacketEvidenceBus.ContainerOpenEvidence? = null
        bus.addListener { ev ->
            if (ev is PacketEvidenceBus.ContainerOpenEvidence) capturedOpen = ev
        }

        bus.beginInteractionContext(opB.opId, "minecraft:overworld", chestB, -1)
        try {
            bus.onServerPacketToCompanion(openPkt, "minecraft:overworld")
        } finally {
            bus.endInteractionContext()
        }
        assertEquals(null, bus.activeInteractionContext)
        assertEquals(opB.opId, capturedOpen?.sourceOpId)
        assertEquals(chestB, capturedOpen?.sourcePos)
        assertEquals("session-1", capturedOpen?.connectionSessionId)
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(opB.opId).effects)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opA.opId).effects)
        assertTrue(lateOps.isEmpty())

        // Wrong session late open packet MUST NOT confirm A; stale baselineMenuGeneration MUST NOT confirm entity op
        val wrongSessionOpen = PacketEvidenceBus.ContainerOpenEvidence(
            "open:wrong-sess", 45L, 22, 5L, opA.opId, leverA, "minecraft:overworld", -1, "session-2"
        )
        journal.onEvidence(wrongSessionOpen)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(opA.opId).effects)

        // Genuine late blockstate change on lever A updates receipt once and triggers late listener
        journal.onEvidence(
            PacketEvidenceBus.BlockUpdateEvidence(
                "blk:a-flipped", 46L, leverA, "minecraft:lever", "minecraft:overworld",
                "Block{minecraft:lever}[face=wall,facing=north,powered=true]"
            )
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(opA.opId).effects)
        assertTrue(journal.getOperation(opA.opId).lateEvidenceApplied)
        assertEquals(listOf(opA.opId), lateOps)

        // Entity menu open: requires matching session, menuGen > baseline, and matching sourceEntityId
        val nextSession = bus.startNewSession()
        assertEquals("session-2", nextSession)
        val entOp = journal.beginUseEntityOp(
            "job-ent", "ue", "minecraft:overworld", 77, null, "minecraft:villager", 7, 36, "minecraft:air", 0,
            2L, nextSession, 50L
        )
        journal.markTransferClickIssued(entOp.opId, true)
        journal.markJobInFlightStopped("job-ent", 52L)

        // Stale menuGeneration=2 (not > baseline 2) and menuGeneration=0 (baseline > 0) ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:ent-stale-gen", 55L, 30, 2L, null, null, "minecraft:overworld", 77, nextSession
            )
        )
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:ent-zero-gen", 55L, 30, 0L, null, null, "minecraft:overworld", 77, nextSession
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(entOp.opId).effects)

        // Wrong entityId=88 ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:ent-wrong-id", 55L, 31, 3L, null, null, "minecraft:overworld", 88, nextSession
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(entOp.opId).effects)

        // Post-stop matching entity open confirms ONLY receipt & fires late listener once
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:ent-ok", 56L, 32, 3L, null, null, "minecraft:overworld", 77, nextSession
            )
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(entOp.opId).effects)
        assertTrue(journal.getOperation(entOp.opId).lateEvidenceApplied)
        assertEquals(listOf(opA.opId, entOp.opId), lateOps)

        bus.resetSession()
        assertEquals("session-1", bus.connectionSessionId)
    }

    @Test
    fun `A2 repro use_item rejects pre-op ticks, external menuGeneration, and ambiguous multi-op slot packets`() {
        val journal = OperationJournal()

        // 1. Pre-op out-of-order slot packet (capturedAtTick < issuedAtTick) MUST NOT confirm
        val preOp = journal.beginUseItemOp(
            "job-a2-pre", "u1", "minecraft:overworld", "minecraft:bucket", 36, 1, 20L
        )
        journal.markTransferClickIssued(preOp.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("a2:pre", 19L, 0, 1, 36, "minecraft:water_bucket", 1, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(preOp.opId).effects)

        // 2. Non-zero external menuGeneration on containerId=0 MUST NOT confirm use_item
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("a2:extgen", 21L, 0, 2, 36, "minecraft:water_bucket", 1, 4L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(preOp.opId).effects)

        // 3. Ambiguous multi-op overlap: USE_ITEM + USE_ENTITY both active on slot 36 -> NEITHER may confirm
        val entOp = journal.beginUseEntityOp(
            "job-a2-ent", "ue1", "minecraft:overworld", 42, null, "minecraft:cow", 7,
            36, "minecraft:bucket", 1, 0L, null, 20L
        )
        journal.markTransferClickIssued(entOp.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("a2:ambig", 22L, 0, 3, 36, "minecraft:milk_bucket", 1, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(preOp.opId).effects, "Ambiguous slot 36 packet must NOT confirm use_item")
        assertEquals(EvidenceSource.AMBIGUOUS, journal.getOperation(preOp.opId).evidenceSource)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(entOp.opId).effects, "Ambiguous slot 36 packet must NOT confirm use_entity")
        assertEquals(EvidenceSource.AMBIGUOUS, journal.getOperation(entOp.opId).evidenceSource)
        // Replaying duplicate ambiguous packet or settling one op does NOT spill to the other
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("a2:ambig", 23L, 0, 4, 36, "minecraft:milk_bucket", 1, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(preOp.opId).effects)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(entOp.opId).effects)
    }

    @Test
    fun `A2 repro unchanged slot sync notes attempted unchanged and use_entity rejects wrong session and pre-op tick`() {
        val journal = OperationJournal()
        val ent = journal.beginUseEntityOp(
            "job-ue-a2", "ue1", "minecraft:overworld", 55, null, "minecraft:cow", 7,
            36, "minecraft:bucket", 1, 0L, "session-1", 30L
        )
        journal.markTransferClickIssued(ent.opId, true)

        // Pre-op tick rejected
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("ue:pre", 29L, 0, 1, 36, "minecraft:milk_bucket", 1, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(ent.opId).effects)

        // Non-zero menuGeneration rejected
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("ue:gen", 31L, 0, 2, 36, "minecraft:milk_bucket", 1, 2L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(ent.opId).effects)

        // Missing (null) session packet rejected when op recorded session-1
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("ue:null-sess", 31L, 0, 2, 36, "minecraft:milk_bucket", 1, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(ent.opId).effects)

        // Unchanged full-state sync (matching session-1) leaves UNKNOWN and records attempted + unchanged
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "ue:same", 32L, 0, 3,
                listOf(PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:bucket", 1, 0, "")),
                "minecraft:air", 0, 0L, 0, "", "session-1", 0L
            )
        )
        val rec = journal.getOperation(ent.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertFalse(rec.settled)
        assertTrue(rec.detail.contains("unchanged"), "Expected unchanged detail, got: ${rec.detail}")

        // Wrong session packet rejected
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "ue:wrong-sess", 33L, 0, 4, 36, "minecraft:milk_bucket", 1, 0L, 0, "", "session-2", 0L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(ent.opId).effects)

        // Legacy use_entity baseline (damage=null, variant=null) MUST NOT falsely confirm on observed damage/variant alone
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "ue:dmg-only-null-base", 34L, 0, 5, 36, "minecraft:bucket", 1, 0L, 5, "sha256:abc", "session-1", 0L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(ent.opId).effects)

        // Genuine matching-session item replacement confirms use_entity
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "ue:milk", 35L, 0, 6, 36, "minecraft:milk_bucket", 1, 0L, 0, "", "session-1", 0L
            )
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(ent.opId).effects)
        assertTrue(journal.getOperation(ent.opId).detail.contains("slot_delta=replaced"))
        assertTrue(journal.getOperation(ent.opId).detail.contains("world_effect=unverified"))
    }

    @Test
    fun `A2 PacketEvidenceBus captures damage and canonical NBT fingerprint on both slot and content paths`() {
        // Canonical tag normalization: absent == empty == {Damage:0}, key-order independent, type-sensitive, no raw NBT
        assertEquals("", PacketEvidenceBus.canonicalTagFingerprint(null))
        assertEquals("", PacketEvidenceBus.canonicalTagFingerprint(net.minecraft.nbt.CompoundTag()))
        val dmgZeroStack = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL)
        dmgZeroStack.tag = net.minecraft.nbt.CompoundTag().apply { putInt("Damage", 0) }
        val cleanStack = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL)
        assertEquals(PacketEvidenceBus.snapshotOf(36, cleanStack), PacketEvidenceBus.snapshotOf(36, dmgZeroStack))

        val tagAB = net.minecraft.nbt.CompoundTag().apply {
            putInt("a", 1)
            putString("secret_raw_nbt_token", "should-not-appear")
        }
        val tagBA = net.minecraft.nbt.CompoundTag().apply {
            putString("secret_raw_nbt_token", "should-not-appear")
            putInt("a", 1)
        }
        val fpAB = PacketEvidenceBus.canonicalTagFingerprint(tagAB)
        val fpBA = PacketEvidenceBus.canonicalTagFingerprint(tagBA)
        assertEquals(fpAB, fpBA)
        assertTrue(fpAB.startsWith("sha256:") && fpAB.length == 71, "Expected 256-bit digest, got: $fpAB")
        assertFalse(fpAB.contains("secret_raw_nbt_token"))

        // Type sensitivity: int 1 != byte 1 != string "1"
        val intTag = net.minecraft.nbt.CompoundTag().apply { putInt("v", 1) }
        val byteTag = net.minecraft.nbt.CompoundTag().apply { putByte("v", 1) }
        val strTag = net.minecraft.nbt.CompoundTag().apply { putString("v", "1") }
        assertTrue(PacketEvidenceBus.canonicalTagFingerprint(intTag) != PacketEvidenceBus.canonicalTagFingerprint(byteTag))
        assertTrue(PacketEvidenceBus.canonicalTagFingerprint(intTag) != PacketEvidenceBus.canonicalTagFingerprint(strTag))

        // Legacy 3-arg snapshot compares only fields visible on both sides
        val damagedPick = ItemStack(net.minecraft.world.item.Items.IRON_PICKAXE).apply {
            damageValue = 7
            tag!!.putString("CustomName", "\"test\"")
        }
        val enriched = PacketEvidenceBus.snapshotOf(0, damagedPick)
        val legacy = PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1)
        assertTrue(legacy.matchesComparable(enriched))
        assertTrue(enriched.matchesComparable(legacy))
        assertFalse(enriched.matchesComparable(PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1, 8, enriched.variantFingerprint())))

        // Both packet capture paths carry damage, canonical variant fingerprint, session, and monotonic evidenceSeq
        val bus = PacketEvidenceBus(true)
        bus.setCurrentTick(50L)
        val captured = mutableListOf<PacketEvidenceBus.InboundEvidence>()
        bus.addListener { captured.add(it) }

        val carried = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL).apply { damageValue = 3 }
        val slotPkt = net.minecraft.network.protocol.game.ClientboundContainerSetSlotPacket(0, 10, 36, damagedPick)
        val contentPkt = net.minecraft.network.protocol.game.ClientboundContainerSetContentPacket(
            0, 11,
            net.minecraft.core.NonNullList.of(ItemStack.EMPTY, damagedPick),
            carried
        )
        bus.onServerPacketToCompanion(slotPkt, "minecraft:overworld")
        bus.onServerPacketToCompanion(contentPkt, "minecraft:overworld")

        val slotEv = captured[0] as PacketEvidenceBus.ContainerSlotPacketEvidence
        assertEquals(7, slotEv.damage)
        assertEquals(enriched.variantFingerprint(), slotEv.variantFingerprint)
        assertEquals("session-1", slotEv.connectionSessionId)
        assertTrue(slotEv.evidenceSeq >= 1L)

        val contentEv = captured[1] as PacketEvidenceBus.ContainerContentPacketEvidence
        assertEquals(7, contentEv.slots[0].damage)
        assertEquals(enriched.variantFingerprint(), contentEv.slots[0].variantFingerprint)
        assertEquals(3, contentEv.carriedDamage)
        assertEquals("", contentEv.carriedVariantFingerprint)
        assertEquals("session-1", contentEv.connectionSessionId)
        assertTrue(contentEv.evidenceSeq > slotEv.evidenceSeq)
    }

    @Test
    fun `A2 durability change confirms slot delta while variant-only drift and immutable baseline stay strict`() {
        val bus = PacketEvidenceBus(true)
        val journal = OperationJournal()
        bus.addListener(journal)

        // Snowball consumable regression through PacketEvidenceBus
        bus.setCurrentTick(10L)
        val snowStack = ItemStack(net.minecraft.world.item.Items.SNOWBALL, 2)
        val snowBase = PacketEvidenceBus.snapshotOf(38, snowStack)
        val snowOp = journal.beginUseItemOp(
            "job-snow", "s1", "minecraft:overworld", "MAIN_HAND",
            snowBase, bus.connectionSessionId, bus.currentEvidenceSeq, 10L
        )
        journal.markTransferClickIssued(snowOp.opId, false)
        // Mutating original ItemStack after snapshot MUST NOT alter recorded baseline
        snowStack.count = 1
        // Synchronous packet arrival during native call (before markTransferClickIssued(true))
        bus.onServerPacketToCompanion(
            net.minecraft.network.protocol.game.ClientboundContainerSetSlotPacket(0, 1, 38, ItemStack(net.minecraft.world.item.Items.SNOWBALL, 1))
        )
        journal.markTransferClickIssued(snowOp.opId, true)
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(snowOp.opId).effects)
        assertTrue(journal.getOperation(snowOp.opId).detail.contains("slot_delta=count"))

        // Durability-only change via ContainerSlotPacketEvidence confirms slot_delta=damage
        val tool = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL)
        val baseSeq = bus.currentEvidenceSeq
        val toolOp = journal.beginUseItemOp(
            "job-dmg", "d1", "minecraft:overworld", "MAIN_HAND",
            PacketEvidenceBus.snapshotOf(36, tool), bus.connectionSessionId, baseSeq, 20L
        )
        journal.markTransferClickIssued(toolOp.opId, true)
        bus.setCurrentTick(21L)
        val damagedTool = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL).apply { damageValue = 1 }
        bus.onServerPacketToCompanion(
            net.minecraft.network.protocol.game.ClientboundContainerSetSlotPacket(0, 2, 36, damagedTool)
        )
        val dmgRec = journal.getOperation(toolOp.opId)
        assertEquals(EffectsState.CONFIRMED, dmgRec.effects)
        assertTrue(dmgRec.detail.contains("slot_delta=damage"))
        assertTrue(dmgRec.detail.contains("damage 0 -> 1"))
        assertTrue(dmgRec.detail.contains("world_effect=unverified"))

        // Durability-only change via ContainerContentPacketEvidence also confirms
        val tool2Base = PacketEvidenceBus.snapshotOf(45, damagedTool)
        val tool2Op = journal.beginUseItemOp(
            "job-dmg2", "d2", "minecraft:overworld", "OFF_HAND",
            tool2Base, bus.connectionSessionId, bus.currentEvidenceSeq, 25L
        )
        journal.markTransferClickIssued(tool2Op.opId, true)
        val damagedTool2 = ItemStack(net.minecraft.world.item.Items.FLINT_AND_STEEL).apply { damageValue = 2 }
        val items = net.minecraft.core.NonNullList.withSize(46, ItemStack.EMPTY)
        items[45] = damagedTool2
        bus.setCurrentTick(26L)
        bus.onServerPacketToCompanion(
            net.minecraft.network.protocol.game.ClientboundContainerSetContentPacket(0, 3, items, ItemStack.EMPTY)
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(tool2Op.opId).effects)
        assertTrue(journal.getOperation(tool2Op.opId).detail.contains("damage 1 -> 2"))

        // Arbitrary variant-only NBT drift MUST stay UNKNOWN (AMBIGUOUS), never credit success or leak raw NBT
        val driftOp = journal.beginUseItemOp(
            "job-drift", "dr1", "minecraft:overworld", "MAIN_HAND",
            PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:stick", 1, 0, ""),
            "session-1", 10L, 30L
        )
        journal.markTransferClickIssued(driftOp.opId, true)
        val driftedTag = net.minecraft.nbt.CompoundTag().apply { putString("volatile_secret_key", "val-999") }
        val driftedFp = PacketEvidenceBus.canonicalTagFingerprint(driftedTag)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "drift:1", 31L, 0, 5, 36, "minecraft:stick", 1, 0L, 0, driftedFp, "session-1", 11L
            )
        )
        var driftRec = journal.getOperation(driftOp.opId)
        assertEquals(EffectsState.UNKNOWN, driftRec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, driftRec.evidenceSource)
        assertFalse(driftRec.settled)
        assertFalse(driftRec.detail.contains("volatile_secret_key"))
        journal.markOpMissingTimeout(driftOp.opId, 61L, driftRec.detail)
        driftRec = journal.getOperation(driftOp.opId)
        assertEquals(EvidenceSource.AMBIGUOUS, driftRec.evidenceSource)

        // Same-tick pre-op evidenceSeq rejected
        val seqOp = journal.beginUseItemOp(
            "job-seq", "q1", "minecraft:overworld", "MAIN_HAND",
            PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:bucket", 1, 0, ""),
            "session-1", 50L, 40L
        )
        journal.markTransferClickIssued(seqOp.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "seq:old", 40L, 0, 6, 36, "minecraft:water_bucket", 1, 0L, 0, "", "session-1", 50L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(seqOp.opId).effects)

        // stateId 15-bit wrap: 32767 -> 0 forward accepted; 0 -> 32767 stale rejected
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "wrap:32767", 41L, 0, 32767, 36, "minecraft:bucket", 1, 0L, 0, "", "session-1", 51L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(seqOp.opId).effects)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "wrap:0", 42L, 0, 0, 36, "minecraft:bucket", 1, 0L, 0, "", "session-1", 52L
            )
        )
        assertEquals(0, journal.getOperation(seqOp.opId).lastPlayerSlotStateId[36])
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "wrap:stale-32767", 43L, 0, 32767, 36, "minecraft:water_bucket", 1, 0L, 0, "", "session-1", 53L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(seqOp.opId).effects)

        // Duplicate replay blocked across distinct ops sharing content packet slots
        val op36 = journal.beginUseItemOp(
            "job-m36", "m1", "minecraft:overworld", "MAIN_HAND",
            PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:bucket", 1, 0, ""),
            "session-2", 60L, 50L
        )
        val op45 = journal.beginUseItemOp(
            "job-m45", "m2", "minecraft:overworld", "OFF_HAND",
            PacketEvidenceBus.SlotItemSnapshot(45, "minecraft:bucket", 1, 0, ""),
            "session-2", 60L, 50L
        )
        journal.markTransferClickIssued(op36.opId, true)
        journal.markTransferClickIssued(op45.opId, true)
        val multiContent = PacketEvidenceBus.ContainerContentPacketEvidence(
            "content:dual", 51L, 0, 1,
            listOf(
                PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:water_bucket", 1, 0, ""),
                PacketEvidenceBus.SlotItemSnapshot(45, "minecraft:lava_bucket", 1, 0, "")
            ),
            "minecraft:air", 0, 0L, 0, "", "session-2", 61L
        )
        journal.onEvidence(multiContent)
        journal.onEvidence(multiContent) // duplicate replay ignored
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(op36.opId).effects)
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(op45.opId).effects)
    }

    @Test
    fun `A2 hold-use does not time out mid-hold and retains unchanged full-state sync detail after release`() {
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal)
        val bus = PacketEvidenceBus(true)
        bus.addListener(journal)
        executor.setRuntimeContext(bus) { false }

        val op = journal.beginUseItemOp(
            "job-hold", "h1", "minecraft:overworld", "MAIN_HAND",
            PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:bone_meal", 1, 0, ""),
            bus.connectionSessionId, bus.currentEvidenceSeq, 10L
        )
        journal.markTransferClickIssued(op.opId, true)

        val step = PlanStepDto(
            "h1", "use_item", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            "main_hand", null, null, null, null, "minecraft:overworld",
            null, null, null, null, 40, null, null,
            null, null, null, null, null, null, null, null
        )
        executor.startStep("job-hold", step, 10L)

        // Simulate active sustained hold right after WorldInteractions.useItem started using the item
        val st = executor.stepStateForTest
        st.activeOpId = op.opId
        st.actionIssued = true
        st.waitStartTick = 10L
        st.activeSustainedUse = true
        st.sustainedUseStartTick = 10L
        st.activeSustainedUseTargetTicks = 40

        val unsafeF = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeF.get(null) as Unsafe
        val companion = unsafe.allocateInstance(io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer::class.java)
            as io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
        val inv = net.minecraft.world.entity.player.Inventory(companion)
        val invMenu = object : net.minecraft.world.inventory.InventoryMenu(inv, true, companion) {
            override fun broadcastChanges() {}
        }
        Player::class.java.getDeclaredField("inventory").apply { isAccessible = true }.set(companion, inv)
        Player::class.java.getDeclaredField("inventoryMenu").apply { isAccessible = true }.set(companion, invMenu)

        val entityDataField = net.minecraft.world.entity.Entity::class.java.getDeclaredField("entityData").apply { isAccessible = true }
        val entityData = net.minecraft.network.syncher.SynchedEntityData(companion)
        val sharedFlagsField = net.minecraft.world.entity.Entity::class.java.getDeclaredField("DATA_SHARED_FLAGS_ID")
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val sharedFlags = sharedFlagsField.get(null) as net.minecraft.network.syncher.EntityDataAccessor<Byte>
        entityData.define(sharedFlags, 0.toByte())
        val livingFlagsField = net.minecraft.world.entity.LivingEntity::class.java.getDeclaredField("DATA_LIVING_ENTITY_FLAGS")
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val livingFlags = livingFlagsField.get(null) as net.minecraft.network.syncher.EntityDataAccessor<Byte>
        entityData.define(livingFlags, 1.toByte()) // bit 0 = isUsingItem
        entityDataField.set(companion, entityData)
        val attrs = net.minecraft.world.entity.ai.attributes.AttributeSupplier.builder()
            .add(net.minecraft.world.entity.ai.attributes.Attributes.MOVEMENT_SPEED)
            .build()
        net.minecraft.world.entity.LivingEntity::class.java.getDeclaredField("attributes").apply { isAccessible = true }
            .set(companion, net.minecraft.world.entity.ai.attributes.AttributeMap(attrs))
        val useItemField = net.minecraft.world.entity.LivingEntity::class.java.getDeclaredField("useItem").apply { isAccessible = true }
        useItemField.set(companion, ItemStack.EMPTY)

        // At tick 45 (35 ticks > 30-tick timeout, still holding < 40 target ticks): MUST stay IN_PROGRESS!
        val midOutcome = executor.tickActiveStep(null, null, companion, null, 45L)
        assertEquals(io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus.IN_PROGRESS, midOutcome.status())
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // Hold ends naturally at tick 50 -> waitStartTick resets to 50, emits unchanged full-state sync
        val levelStub = unsafe.allocateInstance(net.minecraft.server.level.ServerLevel::class.java) as net.minecraft.server.level.ServerLevel
        net.minecraft.world.entity.Entity::class.java.getDeclaredField("level").apply { isAccessible = true }.set(companion, levelStub)
        entityData.set(livingFlags, 0.toByte())
        val releaseOutcome = executor.tickActiveStep(null, null, companion, null, 50L)
        assertEquals(io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus.WAITING_SYNC, releaseOutcome.status())

        bus.setCurrentTick(52L)
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "hold:unchanged", 52L, 0, 2,
                listOf(PacketEvidenceBus.SlotItemSnapshot(36, "minecraft:bone_meal", 1, 0, "")),
                "minecraft:air", 0, 0L, 0, "", bus.connectionSessionId, bus.currentEvidenceSeq + 1L
            )
        )
        // At tick 79 (29 ticks post-release): still WAITING_SYNC (not timed out early!)
        val waitOutcome = executor.tickActiveStep(null, null, companion, null, 79L)
        assertEquals(io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus.WAITING_SYNC, waitOutcome.status())
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // At tick 80 (30 ticks post-release): UNKNOWN_EFFECTS retaining attempted + unchanged detail
        val timeoutOutcome = executor.tickActiveStep(null, null, companion, null, 80L)
        assertEquals(io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus.UNKNOWN_EFFECTS, timeoutOutcome.status())
        assertTrue(timeoutOutcome.detail().contains("unchanged"), "Expected unchanged detail, got: ${timeoutOutcome.detail()}")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertTrue(journal.getOperation(op.opId).detail.contains("unchanged"))
    }

    private fun fullPlayerSlots(overrides: Map<Int, PacketEvidenceBus.SlotItemSnapshot> = emptyMap()): Map<Int, PacketEvidenceBus.SlotItemSnapshot> {
        val map = LinkedHashMap<Int, PacketEvidenceBus.SlotItemSnapshot>()
        for (slot in 9..45) {
            map[slot] = overrides[slot] ?: PacketEvidenceBus.SlotItemSnapshot(slot, "minecraft:air", 0, 0, "")
        }
        return map
    }

    @Test
    fun `A3 reconcileObservedInventory clears live USE_ITEM footprint without rewriting history or allowing old packets on new ops`() {
        val journal = OperationJournal()
        val policy = AccessPolicy()
        val toolSlot = 36
        val stickBase = PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 0, "")
        val stoneSlot = PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:cobblestone", 2, 0, "")
        val air37 = PacketEvidenceBus.SlotItemSnapshot(37, "minecraft:air", 0, 0, "")
        val emptyCursor = PacketEvidenceBus.SlotItemSnapshot(-1, "minecraft:air", 0, 0, "")

        // 1. No-consume tool use_item -> unchanged full-state sync -> timeout (UNKNOWN)
        val toolOp = journal.beginUseItemOp(
            "job-tool", "u1", "minecraft:overworld", "MAIN_HAND",
            stickBase, "session-1", 10L, 10L
        )
        journal.markTransferClickIssued(toolOp.opId, true)
        val unchangedSlots = fullPlayerSlots(mapOf(9 to stoneSlot, toolSlot to stickBase, 37 to air37))
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "a3:unchanged", 12L, 0, 1,
                unchangedSlots.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-1", 11L
            )
        )
        journal.markOpMissingTimeout(toolOp.opId, 40L, "unchanged sync timeout")

        val swapStep = PlanStepDto(
            "sw1", "menu_click", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            9, 1, "SWAP", null, null, null,
            null, null, null, null, null, "minecraft:overworld",
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null
        )
        assertFalse(
            io.github.zhangshaozaici.geminiovo.control.UnresolvedDependencyGuard.checkSingleStep(
                swapStep, "job-swap", null, policy, null, null, journal.allUnresolvedFootprints
            ).allowed(),
            "Before reconcile, unresolved USE_ITEM must block independent menu_click"
        )

        // 2. Unfiltered complete fresh inventory reconcile clears ONLY live resource block
        val cleared = journal.reconcileObservedInventory(
            OperationJournal.ObservedInventorySnapshot(
                "minecraft:overworld", null, true, false, false,
                unchangedSlots, emptyCursor, "session-1", 11L, 12L, 45L
            )
        )
        assertTrue(cleared)
        assertTrue(journal.allUnresolvedFootprints.isEmpty())
        assertTrue(journal.allUnresolvedItems.isEmpty())

        // Historical receipt, pendingUnknownCount, unresolvedJobIds, and v5 export stay strictly intact
        val toolRecAfterObserve = journal.getOperation(toolOp.opId)
        assertEquals(EffectsState.UNKNOWN, toolRecAfterObserve.effects)
        assertEquals(1, toolRecAfterObserve.pendingUnknownCount)
        assertFalse(toolRecAfterObserve.settled)
        assertFalse(toolRecAfterObserve.lateEvidenceApplied)
        assertTrue(journal.buildJobReceipt("job-tool").let { it.effects() == EffectsState.UNKNOWN && it.pendingUnknownCount() == 1 })
        assertTrue(journal.unresolvedJobIds.contains("job-tool"))
        assertTrue(journal.exportUnresolvedRecords().any { it.opId() == toolOp.opId && it.pendingUnknownCount() == 1 && it.effects() == "unknown" })

        // 3. Independent self SWAP (slots 9 <-> 37) proceeds and settles ONLY its own delta
        assertTrue(
            io.github.zhangshaozaici.geminiovo.control.UnresolvedDependencyGuard.checkSingleStep(
                swapStep, "job-swap", null, policy, null, null, journal.allUnresolvedFootprints
            ).allowed()
        )
        val swapOp = journal.beginMenuClickOp(
            "job-swap", "sw1", null, 0, 0, 9, "minecraft:cobblestone", 46L,
            unchangedSlots, "minecraft:air", 0, "minecraft:overworld", emptyList(), 0L
        )
        journal.markTransferClickIssued(swapOp.opId, true)
        journal.setMenuClickExpectedDelta(
            swapOp.opId,
            mapOf(
                9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:air", 0, 0, ""),
                37 to PacketEvidenceBus.SlotItemSnapshot(37, "minecraft:cobblestone", 2, 0, "")
            ),
            false, "minecraft:air", 0, 46L
        )
        val afterSwapSlots = fullPlayerSlots(
            mapOf(
                9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:air", 0, 0, ""),
                37 to PacketEvidenceBus.SlotItemSnapshot(37, "minecraft:cobblestone", 2, 0, ""),
                toolSlot to stickBase
            )
        )
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "a3:swap-sync", 47L, 0, 2,
                afterSwapSlots.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-1", 13L
            )
        )
        val swapRec = journal.getOperation(swapOp.opId)
        assertEquals(EffectsState.CONFIRMED, swapRec.effects)
        assertEquals(2, swapRec.menuClickChangedCount)
        assertEquals(0, swapRec.pendingUnknownCount)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(toolOp.opId).effects)
        assertEquals(1, journal.getOperation(toolOp.opId).pendingUnknownCount)

        // 4. Late inbound packet matching the original tool op still settles it idempotently (once)
        val lateNotified = mutableListOf<String>()
        journal.addLateEvidenceListener { lateNotified.add(it.opId) }
        val lateToolEv = PacketEvidenceBus.ContainerSlotPacketEvidence(
            "a3:late-tool", 50L, 0, 3, toolSlot, "minecraft:stick", 1, 0L, 1, "", "session-1", 14L
        )
        journal.onEvidence(lateToolEv)
        journal.onEvidence(lateToolEv) // duplicate ignored
        val toolRecLate = journal.getOperation(toolOp.opId)
        assertEquals(EffectsState.CONFIRMED, toolRecLate.effects)
        assertEquals(0, toolRecLate.pendingUnknownCount)
        assertTrue(toolRecLate.lateEvidenceApplied)
        assertTrue(toolRecLate.detail.contains("slot_delta=damage"))
        assertEquals(listOf(toolOp.opId), lateNotified)

        // 5. Evidence sequence floor recorded by reconcile prevents old packets from matching newer ops
        val newToolOp = journal.beginUseItemOp(
            "job-tool-2", "u2", "minecraft:overworld", "MAIN_HAND",
            stickBase, "session-1", 5L, 52L
        )
        journal.markTransferClickIssued(newToolOp.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "a3:stale-pre-floor", 53L, 0, 4, toolSlot, "minecraft:stick", 1, 0L, 2, "", "session-1", 12L
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(newToolOp.opId).effects)
        assertFalse(journal.getOperation(newToolOp.opId).settled)

        // 6. Overlapping MENU_CLICK explicitly mutating slot 36 unsubscribes reconciled USE_ITEM so swap never credits old tool
        val overlapBase = PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 0, "")
        val overlapOld = journal.beginUseItemOp(
            "job-overlap-old", "u3", "minecraft:overworld", "MAIN_HAND",
            overlapBase, "session-2", 20L, 60L
        )
        journal.markTransferClickIssued(overlapOld.opId, true)
        val s2Slots = fullPlayerSlots(mapOf(toolSlot to overlapBase, 9 to stoneSlot))
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "a3:s2-unchanged", 61L, 0, 1,
                s2Slots.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-2", 21L
            )
        )
        journal.markOpMissingTimeout(overlapOld.opId, 91L, "timeout")
        assertTrue(
            journal.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot(
                    "minecraft:overworld", null, true, false, false,
                    s2Slots, emptyCursor, "session-2", 21L, 21L, 95L
                )
            )
        )
        val overlapSwap = journal.beginMenuClickOp(
            "job-overlap-swap", "sw2", null, 0, 0, 9, "minecraft:cobblestone", 96L,
            s2Slots, "minecraft:air", 0, "minecraft:overworld", emptyList(), 0L
        )
        journal.markTransferClickIssued(overlapSwap.opId, true)
        journal.setMenuClickExpectedDelta(
            overlapSwap.opId,
            mapOf(
                9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:stick", 1, 0, ""),
                toolSlot to PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:cobblestone", 2, 0, "")
            ),
            false, "minecraft:air", 0, 96L
        )
        val s2After = fullPlayerSlots(mapOf(9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:stick", 1, 0, ""), toolSlot to PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:cobblestone", 2, 0, "")))
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "a3:s2-swap", 97L, 0, 2,
                s2After.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-2", 22L
            )
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(overlapSwap.opId).effects)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(overlapOld.opId).effects)
        assertEquals(1, journal.getOperation(overlapOld.opId).pendingUnknownCount)
    }

    @Test
    fun `A3 negative guards reject filtered, incomplete, truncated, in-flight, stale, ambiguous, and non-USE_ITEM clears`() {
        val toolSlot = 36
        val stickBase = PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 0, "")
        val emptyCursor = PacketEvidenceBus.SlotItemSnapshot(-1, "minecraft:air", 0, 0, "")
        val fullSlots = fullPlayerSlots(mapOf(toolSlot to stickBase))

        fun newTimedOutUseItem(journal: OperationJournal, jobId: String, session: String = "session-1"): OperationJournal.OperationRecord {
            val op = journal.beginUseItemOp(jobId, "u1", "minecraft:overworld", "MAIN_HAND", stickBase, session, 10L, 10L)
            journal.markTransferClickIssued(op.opId, true)
            journal.onEvidence(
                PacketEvidenceBus.ContainerContentPacketEvidence(
                    "$jobId:unchanged", 12L, 0, 1, fullSlots.values.toList(),
                    "minecraft:air", 0, 0L, 0, "", session, 11L
                )
            )
            journal.markOpMissingTimeout(op.opId, 40L, "timeout")
            return op
        }

        // Filtered, incomplete, missing slot, truncated, inFlightActionActive, occupied/missing cursor, stale seq/tick, wrong session/dim
        val j = OperationJournal()
        val op = newTimedOutUseItem(j, "job-neg")
        val partialSlots = fullSlots.filterKeys { it != 45 }
        val rejectedSnapshots = listOf(
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", "minecraft:stick", true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, false, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, true, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, true, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, partialSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, null, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, PacketEvidenceBus.SlotItemSnapshot(-1, "minecraft:dirt", 1, 0, ""), "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-2", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:the_nether", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 10L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 13L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 39L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullPlayerSlots(mapOf(toolSlot to PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 1, ""))), emptyCursor, "session-1", 11L, 12L, 45L),
            OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullPlayerSlots(mapOf(toolSlot to PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1))), emptyCursor, "session-1", 11L, 12L, 45L)
        )
        for ((idx, snap) in rejectedSnapshots.withIndex()) {
            assertFalse(j.reconcileObservedInventory(snap), "Snapshot #$idx must NOT clear live footprint")
            assertEquals(1, j.allUnresolvedFootprints.size, "Footprint must remain after rejected snapshot #$idx")
        }

        // In-flight hold-use (not stopped/expired yet) MUST NOT clear
        val jHold = OperationJournal()
        val holdOp = jHold.beginUseItemOp("job-hold", "h1", "minecraft:overworld", "MAIN_HAND", stickBase, "session-1", 10L, 10L)
        jHold.markTransferClickIssued(holdOp.opId, true)
        jHold.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "hold:unch", 12L, 0, 1, fullSlots.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-1", 11L
            )
        )
        assertFalse(
            jHold.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 15L)
            )
        )
        assertEquals(1, jHold.allUnresolvedFootprints.size)

        // No inbound sync packet received -> MUST NOT clear even if observedEvidenceSeq > baseline
        val jNoSync = OperationJournal()
        val noSyncOp = jNoSync.beginUseItemOp("job-nosync", "n1", "minecraft:overworld", "MAIN_HAND", stickBase, "session-1", 10L, 10L)
        jNoSync.markTransferClickIssued(noSyncOp.opId, true)
        jNoSync.markOpMissingTimeout(noSyncOp.opId, 40L, "dropped")
        assertFalse(
            jNoSync.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L)
            )
        )
        assertEquals(1, jNoSync.allUnresolvedFootprints.size)

        // Single-slot packet only (no full-state content sync confirming cursor) -> MUST NOT clear
        val jSlotOnly = OperationJournal()
        val slotOnlyOp = jSlotOnly.beginUseItemOp("job-slot-only", "s1", "minecraft:overworld", "MAIN_HAND", stickBase, "session-1", 10L, 10L)
        jSlotOnly.markTransferClickIssued(slotOnlyOp.opId, true)
        jSlotOnly.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "slot:only-unchanged", 12L, 0, 1, toolSlot, "minecraft:stick", 1, 0L, 0, "", "session-1", 11L
            )
        )
        jSlotOnly.markOpMissingTimeout(slotOnlyOp.opId, 40L, "timeout")
        assertFalse(
            jSlotOnly.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L)
            )
        )
        assertEquals(1, jSlotOnly.allUnresolvedFootprints.size)

        // Non-empty cursor seen in inbound content packet MUST flag ambiguity and block clearance
        val jCur = OperationJournal()
        val curOp = jCur.beginUseItemOp("job-cur", "c1", "minecraft:overworld", "MAIN_HAND", stickBase, "session-1", 10L, 10L)
        jCur.markTransferClickIssued(curOp.opId, true)
        jCur.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "cur:dirty", 12L, 0, 1, fullSlots.values.toList(),
                "minecraft:dirt", 1, 0L, 0, "", "session-1", 11L
            )
        )
        jCur.markOpMissingTimeout(curOp.opId, 40L, "timeout")
        assertTrue(jCur.allUnresolvedFootprints.any { it.opId == curOp.opId && it.hasCursorAmbiguity })
        assertFalse(
            jCur.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L)
            )
        )

        // Non-USE_ITEM ops (TAKE, CRAFT, MENU_CLICK, USE_BLOCK) MUST stay conservative
        val jOther = OperationJournal()
        val chest = BlockPosDto(3, 64, 3)
        val takeOp = jOther.beginTransferOp("jt", "t1", OperationJournal.OpKind.TAKE, chest, 5, 27, "minecraft:stick", 1, false, 10L, 1, 0, 0, mapOf(0 to 1), mapOf(36 to 0), "minecraft:overworld", listOf(chest), 1L)
        jOther.markTransferClickIssued(takeOp.opId, true)
        jOther.markOpMissingTimeout(takeOp.opId, 40L, "timeout")
        val craftOp = jOther.beginMenuDeltaOp(OperationJournal.OpKind.CRAFT, "jc", "c1", chest, 6, 10, "minecraft:torch", 4, 10L, fullSlots, "minecraft:air", 0, "minecraft:overworld", listOf(chest), 2L)
        jOther.markTransferClickIssued(craftOp.opId, true)
        jOther.markOpMissingTimeout(craftOp.opId, 40L, "timeout")
        val mcOp = jOther.beginMenuClickOp("jm", "m1", null, 0, 0, 9, "minecraft:stick", 10L, fullSlots, "minecraft:air", 0, "minecraft:overworld", emptyList(), 0L)
        jOther.markTransferClickIssued(mcOp.opId, true)
        jOther.markOpMissingTimeout(mcOp.opId, 40L, "timeout")
        val blkOp = jOther.beginBlockOp(OperationJournal.OpKind.USE_BLOCK, "jb", "b1", "minecraft:overworld", BlockPosDto(8, 64, 8), "minecraft:lever", null, 10L)
        jOther.markTransferClickIssued(blkOp.opId, true)
        jOther.markOpMissingTimeout(blkOp.opId, 40L, "timeout")
        assertFalse(
            jOther.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L)
            )
        )
        assertEquals(setOf(takeOp.opId, craftOp.opId, mcOp.opId, blkOp.opId), jOther.allUnresolvedFootprints.map { it.opId }.toSet())

        // Ambiguous variant drift USE_ITEM MUST stay blocked
        val jAmb = OperationJournal()
        val ambOp = jAmb.beginUseItemOp("job-amb", "a1", "minecraft:overworld", "MAIN_HAND", stickBase, "session-1", 10L, 10L)
        jAmb.markTransferClickIssued(ambOp.opId, true)
        val driftedFp = PacketEvidenceBus.canonicalTagFingerprint(net.minecraft.nbt.CompoundTag().apply { putInt("k", 1) })
        jAmb.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "amb:var", 12L, 0, 1,
                fullPlayerSlots(mapOf(toolSlot to PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 0, driftedFp))).values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-1", 11L
            )
        )
        jAmb.markOpMissingTimeout(ambOp.opId, 40L, "timeout")
        assertFalse(
            jAmb.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot("minecraft:overworld", null, true, false, false, fullSlots, emptyCursor, "session-1", 11L, 12L, 45L)
            )
        )
        assertEquals(1, jAmb.allUnresolvedFootprints.size)
        // Keep compiler happy on op reference
        assertEquals(EffectsState.UNKNOWN, j.getOperation(op.opId).effects)
    }

    @Test
    fun `C1 evicting more than MAX_RETAINED settled break and place ops never lowers job budget counters`() {
        val journal = OperationJournal()
        val totalBreakOps = 270
        val totalPlaceOps = 270

        for (i in 0 until totalBreakOps) {
            val pos = BlockPosDto(i, 64, 0)
            val op = journal.beginBlockOp(
                OperationJournal.OpKind.BREAK_BLOCK, "job-evict-break", "b-$i",
                "minecraft:overworld", pos, "minecraft:oak_log", "minecraft:air", i.toLong()
            )
            journal.markBreakBudgetCounted(op.opId)
            journal.markTransferClickIssued(op.opId, true)
            journal.onEvidence(
                PacketEvidenceBus.BlockUpdateEvidence("evict-b:$i", i.toLong() + 1L, pos, "minecraft:air", "minecraft:overworld")
            )
        }
        assertEquals(totalBreakOps, journal.countBreakBudgetUsed("job-evict-break"))

        // Mixing in settled place ops for another job forces cross-job eviction of both counters
        for (i in 0 until totalPlaceOps) {
            val pos = BlockPosDto(i, 65, 2)
            val op = journal.beginBlockOp(
                OperationJournal.OpKind.PLACE_BLOCK, "job-evict-place", "p-$i",
                "minecraft:overworld", pos, "minecraft:air", "minecraft:cobblestone", (1000 + i).toLong()
            )
            journal.markPlaceBudgetCounted(op.opId)
            journal.markTransferClickIssued(op.opId, true)
            journal.onEvidence(
                PacketEvidenceBus.BlockUpdateEvidence("evict-p:$i", (1000 + i).toLong() + 1L, pos, "minecraft:cobblestone", "minecraft:overworld")
            )
        }
        assertEquals(totalBreakOps, journal.countBreakBudgetUsed("job-evict-break"))
        assertEquals(totalPlaceOps, journal.countPlaceBudgetUsed("job-evict-place"))

        // clear() resets cumulative evicted floors cleanly
        journal.clear()
        assertEquals(0, journal.countBreakBudgetUsed("job-evict-break"))
        assertEquals(0, journal.countPlaceBudgetUsed("job-evict-place"))
    }

    @Test
    fun `P0 ContainerOpenEvidence for another container or unattributed on expired op never confirms lever USE_BLOCK`() {
        val journal = OperationJournal()
        val leverPos = BlockPosDto(2, 64, 0)
        val chestBPos = BlockPosDto(-2, 64, 2)
        val op = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-lever", "u-lever",
            "minecraft:overworld", leverPos, "minecraft:lever", null,
            "Block{minecraft:lever}[powered=false]", 0L, "session-p0", 10L
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.markOpMissingTimeout(op.opId, 40L, "block_update held")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // (a) Attributed open_container packet for chest B must NOT confirm lever A
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:chestB", 45L, 1, 1L,
                "open_container:job-j3:open_b", chestBPos, "minecraft:overworld", -1, "session-p0"
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertTrue(journal.getOperation(op.opId).pendingUnknownCount > 0)
        assertTrue(journal.getAllUnresolvedFootprints().any { it.opId == op.opId })

        // (b) Unattributed ContainerOpenEvidence must NOT confirm an expired/stopped USE_BLOCK
        journal.onEvidence(
            PacketEvidenceBus.ContainerOpenEvidence(
                "open:unattributed", 46L, 2, 2L,
                null, null, "minecraft:overworld", -1, "session-p0"
            )
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertTrue(journal.getOperation(op.opId).pendingUnknownCount > 0)
        assertTrue(journal.getAllUnresolvedFootprints().any { it.opId == op.opId })
    }
}
