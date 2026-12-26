package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class NavigationReceiptTest {
    @Test fun `installing a route does not inspect future goals before a budget decision`() {
        val policy = AccessPolicy()
        val follower = ActionExecutor(policy, OperationJournal()).idleFollower()
        var available: Int? = null
        follower.setWriteContext(policy, true, { checkNotNull(available) }, null,
            true, { checkNotNull(available) }, null, null)
        available = 1
        assertEquals(1, follower.remainingBreakBudget)
        available = 0
        assertEquals(0, follower.remainingPlaceBudget)
    }

    @Test fun `navigation counts outlive recent operations and unknown charges reduce the actual balance`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"cross","type":"move_to","pos":{"x":4,"y":65,"z":0},"allow_place":true,"allow_clear":true}]
        """).asJsonArray)
        val job = control.submitPlan("world", "cross", "", PlanBudgetDto(1, 200, 0, 2, 3), steps, true).jobId()
        fun summary() = ServerRuntime.buildPlanQuerySummary(control.queryJob(job, null), 1)
        assertFalse(summary().containsKey("navigation"))
        journal.recordCompletedOp(job, "cross", "path_scaffold", EffectsState.CONFIRMED, 1, 1, "", 1)
        journal.recordPlaceUsed(job, 1)
        journal.recordCompletedOp(job, "cross", "path_clear", EffectsState.CONFIRMED, 1, 1, "", 2)
        journal.recordBreakUsed(job, 1)
        repeat(100) { journal.recordCompletedOp(job, "cross", "path_door", EffectsState.CONFIRMED, 1, 1, "", 3L+it) }
        journal.recordCompletedOp(job, "cross", "path_scaffold", EffectsState.UNKNOWN, 1, 0, "", 103)
        journal.recordPlaceUsed(job, 1)
        control.triggerStop("stop", 104, null)
        val result = summary()
        assertEquals("stopped", result["status"])
        assertEquals(mapOf("path_clear" to 1, "path_scaffold" to 1), result["navigation"])
        assertEquals(1, result["remaining_break_budget"])
        assertEquals(1, result["remaining_place_budget"])
    }
}
