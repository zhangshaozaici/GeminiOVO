package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.UUID

class InventoryTest {
    private val iron = "minecraft:iron_ingot"

    private fun stoppedTake(): OperationJournal = OperationJournal().apply {
        val op = beginTransferOp("job", "take", OperationJournal.OpKind.TAKE, BlockPosDto(2, 64, 0),
            7, 27, iron, 10, true, 1L, 10, 0, 0, mapOf(0 to 10), mapOf(27 to 0, 28 to 0))
        markTransferClickIssued(op.opId, true)
        markJobInFlightStopped("job", 2L)
    }

    private fun update(slot: Int, count: Int) = PacketEvidenceBus.ContainerSlotPacketEvidence(
        "slot-$slot", 3L, 7, slot + 1, slot, if (count == 0) "minecraft:air" else iron, count
    )

    @Test
    fun `late destination without source cannot clear unknown effects`() {
        val journal = stoppedTake()
        val destination = update(27, 2)
        repeat(2) { journal.onEvidence(destination) }
        journal.reconcileAtTick(4L)
        val receipt = journal.buildJobReceipt("job")
        assertEquals(EffectsState.UNKNOWN, receipt.effects, "A one-sided packet is not a transfer receipt")
        assertTrue(receipt.pendingUnknownCount > 0)
        assertTrue(iron in journal.allUnresolvedItems)
    }

    @Test
    fun `late split transfers settle once independent of packet order`() {
        val source = update(0, 0)
        val a = update(27, 2)
        val b = update(28, 8)
        val outcomes = listOf(listOf(a, b, source), listOf(source, a, b), listOf(b, source, a)).map { packets ->
            val journal = stoppedTake()
            packets.forEach { journal.onEvidence(it) }
            journal.reconcileAtTick(4L)
            packets.forEach { journal.onEvidence(it) }
            journal.reconcileAtTick(5L)
            val result = journal.buildJobReceipt("job")
            Triple(result.effects, result.takenCount, result.pendingUnknownCount)
        }
        assertEquals(List(3) { Triple(EffectsState.CONFIRMED, 10, 0) }, outcomes,
            "The same 2+8 pickup must reconcile once for every arrival order")
    }


    @Test
    fun `operation journal separates dropped from delivered and ignores third party theft`() {
        val journal = OperationJournal()
        val entityUuid = UUID.randomUUID()
        val op = journal.beginDeliveryOp(
            "job-del", "deliver", "minecraft:iron_ingot", 10, 200L,
            10, 0, mapOf(9 to 10)
        )
        journal.registerThrownEntity(op.opId, entityUuid, 10)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence(
                "slot:2:0:1:9", 201L, 0, 1, 9, "minecraft:air", 0
            )
        )
        journal.recordThirdPartyPickupSteal(entityUuid, 10)
        journal.recordTrackedEntityVanished(entityUuid)
        journal.markDeliveryUnconfirmed(op.opId, 205L, "stolen", false)

        val receipt = journal.buildJobReceipt("job-del")
        assertEquals(10, receipt.droppedCount)
        assertEquals(0, receipt.deliveredCount)
    }

    @Test
    fun `operation journal verifies split take and put, reversed packets, and packet-only interference`() {
        val journal = OperationJournal()
        // Split PUT 2 + 8 across two player slots with reversed packet arrival (player loss arrives before container gain)
        val putOp = journal.beginTransferOp(
            "job-put", "put", OperationJournal.OpKind.PUT, BlockPosDto(2, 64, 0),
            9, 27, "minecraft:iron_ingot", 10, false, 10L,
            0, 10, 0,
            mapOf(0 to 0, 5 to 0),
            mapOf(27 to 2, 32 to 8)
        )
        journal.markTransferClickIssued(putOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p:1", 10L, 9, 1, 27, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p:2", 10L, 9, 1, 32, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p:3", 10L, 9, 1, 0, "minecraft:iron_ingot", 2))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p:4", 10L, 9, 1, 5, "minecraft:iron_ingot", 8))
        val putReceipt = journal.buildJobReceipt("job-put")
        assertEquals(EffectsState.CONFIRMED, putReceipt.effects)
        assertEquals(10, putReceipt.putCount)
        assertEquals(0, putReceipt.deficitCount)

        // Pure packet-only third-party interference on TAKE (container loses 7 while companion gains 2; NO harness hint!)
        val takeOp = journal.beginTransferOp(
            "job-take-amb", "take", OperationJournal.OpKind.TAKE, BlockPosDto(3, 64, 0),
            10, 27, "minecraft:iron_ingot", 64, true, 20L,
            64, 0, 0,
            mapOf(0 to 64),
            mapOf(27 to 0)
        )
        journal.markTransferClickIssued(takeOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("t:1", 20L, 10, 1, 0, "minecraft:iron_ingot", 57))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("t:2", 20L, 10, 1, 27, "minecraft:iron_ingot", 2))
        journal.reconcileAtTick(21L)
        val takeReceipt = journal.buildJobReceipt("job-take-amb")
        assertEquals(EffectsState.UNKNOWN, takeReceipt.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, takeReceipt.evidenceSource)
        assertEquals(2, takeReceipt.takenCount)
        assertEquals(5, takeReceipt.pendingUnknownCount)
    }

    @Test
    fun `operation journal strictly caps delivery attribution to thrown amount`() {
        val journal = OperationJournal()
        val ent = UUID.randomUUID()
        val op = journal.beginDeliveryOp("job-cap", "del", "minecraft:iron_ingot", 10, 50L, 2, 0, mapOf(9 to 2))
        journal.registerThrownEntity(op.opId, ent, 2)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("d:1", 50L, 0, 1, 9, "minecraft:air", 0))
        // Even if owner's total count jumped by 10 (e.g., 8 from another source), credit at most 2
        journal.onEvidence(PacketEvidenceBus.DeliveryAttributionEvidence("d:2", 51L, op.opId, UUID.randomUUID(), ent, "minecraft:iron_ingot", 2, 10))
        val receipt = journal.buildJobReceipt("job-cap")
        assertEquals(2, receipt.droppedCount)
        assertEquals(2, receipt.deliveredCount)
        assertEquals(8, receipt.deficitCount)
    }

    @Test
    fun `operation journal stops matching stale stopped ops and ignores containerId 0 packets for transfer ops`() {
        val journal = OperationJournal()
        var lateEvents = 0
        journal.addLateEvidenceListener { lateEvents++ }

        // A: Active TAKE (menuContainerId=7, containerSlotCount=27) MUST ignore containerId=0 slot & content packets
        val takeA = journal.beginTransferOp(
            "job-a", "take", OperationJournal.OpKind.TAKE, BlockPosDto(2, 64, 0),
            7, 27, "minecraft:iron_ingot", 4, false, 10L,
            4, 0, 0,
            mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(takeA.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("spur:slot:0:9", 10L, 0, 1, 9, "minecraft:iron_ingot", 64))
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "spur:content:0", 10L, 0, 1,
                listOf(PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:iron_ingot", 64)),
                "minecraft:air", 0
            )
        )
        assertEquals(0, journal.getOperation(takeA.opId).takenCount)
        assertFalse(journal.getOperation(takeA.opId).settled)

        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("real:7:0", 11L, 7, 2, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("real:7:27", 11L, 7, 2, 27, "minecraft:iron_ingot", 4))
        val receiptA = journal.buildJobReceipt("job-a")
        assertEquals(EffectsState.CONFIRMED, receiptA.effects)
        assertEquals(4, receiptA.takenCount)
        assertEquals(0, receiptA.deficitCount)

        // B: Stopped TAKE accepts late confirmation once, then ignores subsequent packets on same menuContainerId
        val takeB = journal.beginTransferOp(
            "job-b", "take", OperationJournal.OpKind.TAKE, BlockPosDto(3, 64, 0),
            7, 27, "minecraft:iron_ingot", 10, true, 20L,
            10, 0, 0,
            mapOf(0 to 10), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(takeB.opId, true)
        journal.markJobInFlightStopped("job-b", 21L)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:0", 22L, 7, 2, 0, "minecraft:iron_ingot", 8))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:27", 22L, 7, 3, 27, "minecraft:iron_ingot", 2))
        journal.reconcileAtTick(23L)
        assertEquals(2, journal.getOperation(takeB.opId).takenCount)
        assertEquals(1, lateEvents)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("unrelated:7:27", 30L, 7, 4, 27, "minecraft:iron_ingot", 9))
        assertEquals(2, journal.getOperation(takeB.opId).takenCount)
        assertEquals(1, lateEvents)

        // C: Stopped DROP on containerId=0 stops receiving packets once a newer DROP begins
        val dropOld = journal.beginDropOp("job-drop-old", "d1", "minecraft:diamond", 4, 40L, 4, mapOf(9 to 4))
        journal.markTransferClickIssued(dropOld.opId, true)
        journal.markJobInFlightStopped("job-drop-old", 41L)

        val dropNew = journal.beginDropOp("job-drop-new", "d2", "minecraft:diamond", 4, 50L, 4, mapOf(9 to 4))
        journal.markTransferClickIssued(dropNew.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("drop:0:9", 51L, 0, 5, 9, "minecraft:air", 0))
        assertEquals(0, journal.getOperation(dropOld.opId).droppedCount)
        assertEquals(1, lateEvents)
        assertEquals(4, journal.getOperation(dropNew.opId).droppedCount)
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(dropNew.opId).effects)
    }

    @Test
    fun `operation journal preserves larger delivery deficit alongside smaller take deficit`() {
        val journal = OperationJournal()
        val takeOp = journal.beginTransferOp(
            "job-mix", "take", OperationJournal.OpKind.TAKE, BlockPosDto(2, 64, 0),
            5, 27, "minecraft:iron_ingot", 5, true, 10L,
            5, 0, 0,
            mapOf(0 to 5), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(takeOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("m:1", 10L, 5, 1, 0, "minecraft:iron_ingot", 1))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("m:2", 10L, 5, 1, 27, "minecraft:iron_ingot", 4))
        journal.reconcileAtTick(11L)

        val ent = UUID.randomUUID()
        val delOp = journal.beginDeliveryOp("job-mix", "del", "minecraft:iron_ingot", 10, 12L, 4, 0, mapOf(9 to 4))
        journal.registerThrownEntity(delOp.opId, ent, 2)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("m:3", 12L, 0, 1, 9, "minecraft:iron_ingot", 2))
        journal.onEvidence(PacketEvidenceBus.DeliveryAttributionEvidence("m:4", 13L, delOp.opId, UUID.randomUUID(), ent, "minecraft:iron_ingot", 2, 2))
        journal.markDeliveryUnconfirmed(delOp.opId, 14L, "partial", false)

        val receipt = journal.buildJobReceipt("job-mix")
        assertEquals(4, receipt.takenCount)
        assertEquals(2, receipt.deliveredCount)
        assertEquals(8, receipt.deficitCount)
    }

    @Test
    fun `four-packet multi-source multi-dest split take and put settle once across packet orders and replays`() {
        val takeOrders = listOf(
            listOf(0, 1, 2, 3),
            listOf(3, 2, 1, 0),
            listOf(2, 0, 3, 1),
            listOf(1, 3, 0, 2)
        )
        for ((idx, order) in takeOrders.withIndex()) {
            val journal = OperationJournal()
            val op = journal.beginTransferOp(
                "job-t4-$idx", "take", OperationJournal.OpKind.TAKE, BlockPosDto(1, 64, 1),
                11, 27, iron, 10, true, 1L,
                10, 0, 0,
                mapOf(0 to 4, 1 to 6),
                mapOf(27 to 0, 28 to 0)
            )
            journal.markTransferClickIssued(op.opId, true)
            val packets = listOf(
                PacketEvidenceBus.ContainerSlotPacketEvidence("t4:s0", 2L, 11, 1, 0, "minecraft:air", 0),
                PacketEvidenceBus.ContainerSlotPacketEvidence("t4:s1", 2L, 11, 1, 1, "minecraft:air", 0),
                PacketEvidenceBus.ContainerSlotPacketEvidence("t4:d27", 2L, 11, 1, 27, iron, 3),
                PacketEvidenceBus.ContainerSlotPacketEvidence("t4:d28", 2L, 11, 1, 28, iron, 7)
            )
            order.forEach { journal.onEvidence(packets[it]) }
            journal.reconcileAtTick(3L)
            order.forEach { journal.onEvidence(packets[it]) }
            journal.reconcileAtTick(4L)
            val r = journal.buildJobReceipt("job-t4-$idx")
            assertEquals(EffectsState.CONFIRMED, r.effects, "TAKE order $order failed")
            assertEquals(10, r.takenCount)
            assertEquals(0, r.deficitCount)
            assertEquals(0, r.pendingUnknownCount)
        }

        for ((idx, order) in takeOrders.withIndex()) {
            val journal = OperationJournal()
            val op = journal.beginTransferOp(
                "job-p4-$idx", "put", OperationJournal.OpKind.PUT, BlockPosDto(1, 64, 2),
                12, 27, iron, 10, true, 1L,
                0, 10, 0,
                mapOf(0 to 0, 1 to 0),
                mapOf(27 to 3, 28 to 7)
            )
            journal.markTransferClickIssued(op.opId, true)
            val packets = listOf(
                PacketEvidenceBus.ContainerSlotPacketEvidence("p4:s27", 2L, 12, 1, 27, "minecraft:air", 0),
                PacketEvidenceBus.ContainerSlotPacketEvidence("p4:s28", 2L, 12, 1, 28, "minecraft:air", 0),
                PacketEvidenceBus.ContainerSlotPacketEvidence("p4:d0", 2L, 12, 1, 0, iron, 4),
                PacketEvidenceBus.ContainerSlotPacketEvidence("p4:d1", 2L, 12, 1, 1, iron, 6)
            )
            order.forEach { journal.onEvidence(packets[it]) }
            journal.reconcileAtTick(3L)
            order.forEach { journal.onEvidence(packets[it]) }
            journal.reconcileAtTick(4L)
            val r = journal.buildJobReceipt("job-p4-$idx")
            assertEquals(EffectsState.CONFIRMED, r.effects, "PUT order $order failed")
            assertEquals(10, r.putCount)
            assertEquals(0, r.deficitCount)
            assertEquals(0, r.pendingUnknownCount)
        }
    }

    @Test
    fun `one-sided put stays unknown and subscribed until matching source arrives`() {
        val journal = OperationJournal()
        val op = journal.beginTransferOp(
            "job-put-1side", "put", OperationJournal.OpKind.PUT, BlockPosDto(4, 64, 0),
            8, 27, iron, 6, true, 1L,
            0, 6, 0,
            mapOf(0 to 0), mapOf(27 to 6)
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p1:dst", 2L, 8, 1, 0, iron, 6))
        journal.reconcileAtTick(3L)
        var rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.MISSING, rec.evidenceSource)
        assertEquals(0, rec.putCount)
        assertFalse(rec.settled)
        assertTrue(rec.acceptsContainerSync)

        // Matching source arrives later and resolves the still-subscribed op
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p1:src", 4L, 8, 2, 27, "minecraft:air", 0))
        rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(6, rec.putCount)
        assertEquals(0, rec.pendingUnknownCount)
        assertTrue(rec.settled)
    }

    @Test
    fun `transient cursor settles confirmed when cleared while leftover cursor stays ambiguous`() {
        val journal = OperationJournal()
        val op = journal.beginTransferOp(
            "job-cur-ok", "take", OperationJournal.OpKind.TAKE, BlockPosDto(5, 64, 0),
            9, 27, iron, 4, true, 1L,
            4, 0, 0,
            mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cur:src", 2L, 9, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cur:hold", 2L, -1, 1, -1, iron, 4))
        journal.reconcileAtTick(3L)
        var rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, rec.evidenceSource)
        assertFalse(rec.settled)

        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cur:dst", 4L, 9, 2, 27, iron, 4))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cur:clear", 4L, -1, 2, -1, "minecraft:air", 0))
        rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec.evidenceSource)
        assertEquals(4, rec.takenCount)
        assertEquals(0, rec.pendingUnknownCount)
        assertFalse(rec.thirdPartyInterference)
        assertTrue(rec.settled)

        val leftover = journal.beginTransferOp(
            "job-cur-left", "take", OperationJournal.OpKind.TAKE, BlockPosDto(5, 64, 1),
            10, 27, iron, 4, true, 10L,
            4, 0, 0,
            mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(leftover.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("left:src", 11L, 10, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("left:dst", 11L, 10, 1, 27, iron, 2))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("left:cur", 11L, -1, 1, -1, iron, 2))
        journal.reconcileAtTick(12L)
        val leftRec = journal.getOperation(leftover.opId)
        assertEquals(EffectsState.UNKNOWN, leftRec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, leftRec.evidenceSource)
        assertEquals(2, leftRec.takenCount)
        assertEquals(4, leftRec.pendingUnknownCount)
        assertFalse(leftRec.settled)
    }

    @Test
    fun `per-slot stale stateId including 15-bit wraparound is ignored while cross-slot lower stateId is accepted`() {
        val journal = OperationJournal()
        val op = journal.beginTransferOp(
            "job-stateid", "take", OperationJournal.OpKind.TAKE, BlockPosDto(6, 64, 0),
            13, 27, iron, 4, true, 1L,
            4, 0, 0,
            mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op.opId, true)
        // Slot 0 advances 32767 -> 0 (wraparound forward); stale 32767 must be ignored
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("sid:0:32767", 2L, 13, 32767, 0, iron, 3))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("sid:0:0", 2L, 13, 0, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("sid:0:stale-wrap", 2L, 13, 32767, 0, iron, 4))
        // Cross-slot 27 has no prior stateId, so lower stateId=2 MUST be accepted
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("sid:27:2", 2L, 13, 2, 27, iron, 4))
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(4, rec.takenCount)
        assertEquals(0, rec.pendingUnknownCount)
    }

    @Test
    fun `stopped op from menu generation A ignores container and cursor packets from menu generation B`() {
        val journal = OperationJournal()
        val opA = journal.beginTransferOp(
            "job-gen-a", "take", OperationJournal.OpKind.TAKE, BlockPosDto(7, 64, 0),
            7, 27, iron, 4, true, 1L,
            4, 0, 0,
            mapOf(0 to 4), mapOf(27 to 0),
            "minecraft:overworld", listOf(BlockPosDto(7, 64, 0)), 1L
        )
        journal.markTransferClickIssued(opA.opId, true)
        journal.markJobInFlightStopped("job-gen-a", 2L)

        // Menu B reuses containerId=7 with menuGeneration=2L and also sends cursor packet with menuGeneration=2L
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("genB:0", 3L, 7, 1, 0, "minecraft:air", 0, 2L))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("genB:27", 3L, 7, 1, 27, iron, 4, 2L))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("genB:cur", 3L, -1, 1, -1, iron, 4, 2L))
        journal.reconcileAtTick(4L)
        var rec = journal.getOperation(opA.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(0, rec.takenCount)
        assertEquals(0, rec.packetCarriedCount)
        assertFalse(rec.settled)

        // Cursor packet with generation 0 (no menu open) is also ignored by menuGeneration=1 op
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("gen0:cur", 5L, -1, 2, -1, iron, 3, 0L))
        assertEquals(0, journal.getOperation(opA.opId).packetCarriedCount)

        // Matching menuGeneration=1L packets confirm opA
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("genA:0", 6L, 7, 3, 0, "minecraft:air", 0, 1L))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("genA:27", 6L, 7, 3, 27, iron, 4, 1L))
        rec = journal.getOperation(opA.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(4, rec.takenCount)
        assertTrue(rec.settled)
    }

    @Test
    fun `over-request conserved transfer stays unknown ambiguous`() {
        val journal = OperationJournal()
        val op = journal.beginTransferOp(
            "job-over", "take", OperationJournal.OpKind.TAKE, BlockPosDto(8, 64, 0),
            14, 27, iron, 2, true, 1L,
            10, 0, 0,
            mapOf(0 to 10), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("ov:src", 2L, 14, 1, 0, iron, 3))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("ov:dst", 2L, 14, 1, 27, iron, 7))
        journal.reconcileAtTick(3L)
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.UNKNOWN, rec.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, rec.evidenceSource)
        assertEquals(2, rec.takenCount)
        assertEquals(5, rec.pendingUnknownCount)
        assertFalse(rec.settled)
    }

    @Test
    fun `capacity-limited transfer moving 2 of 64 requested confirms taken=2 deficit=62 for normal and late ops`() {
        val journal = OperationJournal()
        val normalOp = journal.beginTransferOp(
            "job-cap-normal", "take", OperationJournal.OpKind.TAKE, BlockPosDto(9, 64, 0),
            15, 27, iron, 64, true, 1L,
            64, 0, 0,
            mapOf(0 to 64), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(normalOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cn:src", 2L, 15, 1, 0, iron, 62))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cn:dst", 2L, 15, 1, 27, iron, 2))
        journal.reconcileAtTick(3L)
        val normalRec = journal.getOperation(normalOp.opId)
        assertEquals(EffectsState.CONFIRMED, normalRec.effects)
        assertEquals(2, normalRec.takenCount)
        assertEquals(62, normalRec.deficitCount)
        assertEquals(0, normalRec.pendingUnknownCount)
        assertTrue(normalRec.settled)

        var lateEvents = 0
        journal.addLateEvidenceListener { lateEvents++ }
        val lateOp = journal.beginTransferOp(
            "job-cap-late", "take", OperationJournal.OpKind.TAKE, BlockPosDto(9, 64, 1),
            16, 27, iron, 64, true, 10L,
            64, 0, 0,
            mapOf(0 to 64), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(lateOp.opId, true)
        journal.markOpMissingTimeout(lateOp.opId, 11L, "timeout")
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cl:src", 12L, 16, 1, 0, iron, 62))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cl:dst", 12L, 16, 1, 27, iron, 2))
        journal.reconcileAtTick(13L)
        val lateRec = journal.getOperation(lateOp.opId)
        assertEquals(EffectsState.CONFIRMED, lateRec.effects)
        assertEquals(2, lateRec.takenCount)
        assertEquals(62, lateRec.deficitCount)
        assertEquals(0, lateRec.pendingUnknownCount)
        assertTrue(lateRec.settled)
        assertEquals(1, lateEvents)
    }

    @Test
    fun `split-slot drop counts both slots after reconcileAtTick`() {
        val journal = OperationJournal()
        val dropOp = journal.beginDropOp("job-drop-split", "drop", iron, 10, 1L, 10, mapOf(9 to 4, 10 to 6))
        journal.markTransferClickIssued(dropOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("ds:9", 2L, 0, 1, 9, "minecraft:air", 0))
        // Partial drop must stay unsettled until tick boundary
        assertFalse(journal.getOperation(dropOp.opId).settled)
        assertEquals(4, journal.getOperation(dropOp.opId).droppedCount)

        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("ds:10", 2L, 0, 2, 10, iron, 3))
        assertFalse(journal.getOperation(dropOp.opId).settled)
        assertEquals(7, journal.getOperation(dropOp.opId).droppedCount)

        journal.reconcileAtTick(3L)
        val rec = journal.getOperation(dropOp.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(7, rec.droppedCount)
        assertEquals(3, rec.deficitCount)
        assertEquals(0, rec.pendingUnknownCount)
        assertTrue(rec.settled)
    }

    @Test
    fun `R2 supersedeStoppedSyncOps preserves unresolved stopped ops for different generation, slot, or item`() {
        val journal = OperationJournal()
        val chestA = BlockPosDto(2, 64, 0)
        val chestB = BlockPosDto(8, 64, 0)

        // Different menu generation on same containerId must NOT unsubscribe old stopped TAKE
        val gen1Take = journal.beginTransferOp(
            "job-g1", "take", OperationJournal.OpKind.TAKE, chestA,
            7, 27, iron, 4, true, 1L,
            4, 0, 0, mapOf(0 to 4), mapOf(27 to 0),
            "minecraft:overworld", listOf(chestA), 1L
        )
        journal.markTransferClickIssued(gen1Take.opId, true)
        journal.markJobInFlightStopped("job-g1", 2L)

        journal.beginTransferOp(
            "job-g2", "take", OperationJournal.OpKind.TAKE, chestB,
            7, 27, iron, 4, true, 3L,
            4, 0, 0, mapOf(0 to 4), mapOf(27 to 0),
            "minecraft:overworld", listOf(chestB), 2L
        )
        assertTrue(journal.getOperation(gen1Take.opId).acceptsContainerSync, "gen1 TAKE must stay subscribed when gen2 starts")

        // Different slot (offhand 45 vs player inventory drop) must NOT unsubscribe stopped USE_ITEM
        val offhandUse = journal.beginUseItemOp("job-offhand", "u1", "minecraft:overworld", "minecraft:bucket", 45, 1, 10L)
        journal.markTransferClickIssued(offhandUse.opId, true)
        journal.markJobInFlightStopped("job-offhand", 11L)

        journal.beginDropOp("job-dirt-drop", "d1", "minecraft:dirt", 1, 12L, 1, mapOf(9 to 1))
        assertTrue(journal.getOperation(offhandUse.opId).acceptsContainerSync, "stopped offhand USE_ITEM must stay subscribed on dirt DROP")
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("off:45", 13L, 0, 2, 45, "minecraft:water_bucket", 1))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(offhandUse.opId).effects)
        assertTrue(journal.getOperation(offhandUse.opId).lateEvidenceApplied)

        // Different slot menu_click on same menu must NOT unsubscribe old stopped menu_click
        val mc0 = journal.beginMenuClickOp(
            "job-mc0", "c0", chestA, 9, 27, 0, iron, 20L,
            mapOf(0 to PacketEvidenceBus.SlotItemSnapshot(0, iron, 2)), "minecraft:air", 0,
            "minecraft:overworld", listOf(chestA), 5L
        )
        journal.markTransferClickIssued(mc0.opId, true)
        journal.markJobInFlightStopped("job-mc0", 21L)

        journal.beginMenuClickOp(
            "job-mc1", "c1", chestA, 9, 27, 1, "minecraft:gold_ingot", 22L,
            mapOf(1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:gold_ingot", 2)), "minecraft:air", 0,
            "minecraft:overworld", listOf(chestA), 5L
        )
        assertTrue(journal.getOperation(mc0.opId).acceptsContainerSync, "stopped menu_click on slot 0 must stay subscribed when slot 1 starts")
    }
}
