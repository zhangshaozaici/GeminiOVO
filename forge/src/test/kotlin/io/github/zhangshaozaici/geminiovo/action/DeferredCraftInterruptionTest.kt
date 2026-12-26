package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting.*
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup.LookupResult
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class DeferredCraftInterruptionTest {
    @TempDir lateinit var dir: Path

    @Test fun `a direction change settles earlier output separately from the batch in the grid`() = interrupt(false)
    @Test fun `stop keeps the original receipt without claiming or retrying a deferred result`() = interrupt(true)

    private fun interrupt(stop: Boolean) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        val output = "minecraft:oak_planks"
        val step = PlanStepDto("work", "craft", null, null, null, null, output, 16, null,
            null, null, null, null, null, null, null, null, null, null)
        val request = control.prepareRequest("craft-request", null) {
            ActionControl.preparePlan("w", "craft-request", "", PlanBudgetDto(5, 200, 0, 0, 0),
                listOf(step), "normal", null)
        }
        var needed = true
        val job = control.submitPrepared(request, true, null, true, false, null) { needed }
        assertTrue(job.ok(), job.message())
        var inputs = 0
        control.setStepDriverForTest { _, _, _, _ ->
            inputs++
            val lookup = LookupResult(true, output, "crafting", output, 16, 4, true, emptyList(), "", true, null, 0, 0f)
            val before = MenuSnapshot(3, 2, mapOf(2 to SlotItemSnapshot(2, output, 5, 0, "")),
                mapOf(2 to true), "minecraft:air", 0, SlotItemSnapshot(-1, "minecraft:air", 0, 0, ""), 1, 1, emptyMap())
            val prepared = CraftPrepareResult(ResultStatus.ISSUED, "", lookup, null, null, true, 3, 2, 1, before)
            // Two verified quick moves. The third batch is in the grid. The fourth was never started.
            executor.stepState.pendingCraft = PendingCraftState(prepared, intArrayOf(1), 1, 1, 0, 2, 2, 3, null, 8)
            ActionExecutor.TickOutcome(StepExecutionStatus.IN_PROGRESS, "awaiting preview")
        }
        fun tick(n: Long) {
            executor.beginServerTick(n)
            control.onServerTick(null, null, "w", n, null, null)
        }
        tick(1)
        if (stop) control.triggerStop("stop", 2, null) else needed = false
        tick(2)
        tick(3)
        assertEquals(1, inputs)
        val end = control.queryJobOffThread(job.jobId(), null)!!
        assertEquals(if (stop) JobStatus.STOPPED else JobStatus.INVALIDATED, end.status())
        assertEquals(0, end.completedSteps())
        val ops = end.receipt().operations()
        assertEquals(listOf(EffectsState.CONFIRMED to 8, EffectsState.UNKNOWN to 4),
            ops.map { it.effects() to it.requestedCount() })
        assertTrue(ops.all { it.stepId() == "work" && it.itemId() == output && it.kind() == "craft" })
    }
}
