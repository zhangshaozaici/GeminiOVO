package io.github.zhangshaozaici.geminiovo.runtime

import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import java.util.UUID

class TransferSettlementTest {
    @Test fun `confirmed items retain their direct evidence even when the rest of the click is unknown`() {
        val log = OperationJournal()
        log.recordCompletedOp("job", "move", "take", EffectsState.UNKNOWN, 32, 3, "", 1, "test:a")
        val result = log.buildJobReceipt("job")
        assertEquals(EffectsState.UNKNOWN, result.effects())
        assertEquals(EvidenceSource.SERVER_DIRECT, result.evidenceSource())
        assertEquals(3, result.takenCount())
        assertEquals(29, result.deficitCount())
        assertEquals(0, result.deliveredCount())
    }

    @Test fun `inspect a settled transfer unless some other effect or owner pickup still needs evidence`() {
        for (direction in listOf("take", "put")) {
            val log = OperationJournal()
            fun next(status: JobStatus): Any? {
                val snap = ActionControl.JobQuerySnapshot("job", "r", "world", 1, status, null, "",
                    log.buildJobReceipt("job"), null, null, 0, 1, 0, null)
                return ServerRuntime.buildPlanQuerySummary(snap, 1)["next_action"]
            }
            log.recordCompletedOp("job", "move", direction, EffectsState.UNKNOWN, 32, 3, "", 1, "test:a")
            assertEquals("inspect_menu", next(JobStatus.FAILED))
            assertEquals("inspect_menu", next(JobStatus.PAUSED))
            assertEquals("inspect_menu", next(JobStatus.STOPPED))
            val item = UUID.randomUUID()
            log.beginDeliveryOp("job", "give", "test:a", 3, 3, item, 2)
            assertEquals("wait_for_evidence", next(JobStatus.FAILED))
            log.onOwnerPickedUpDelivery(item, "test:a", 3, 3)
            assertEquals("inspect_menu", next(JobStatus.FAILED))
            log.recordCompletedOp("job", "world", "use_block", EffectsState.UNKNOWN, 1, 0, "", 4)
            assertEquals("wait_for_evidence", next(JobStatus.FAILED))
        }
    }
}
