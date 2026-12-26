package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

class QuestBindingTest {
    @TempDir lateinit var dir: Path

    @Test fun `removing the local binding stops a pending input before any new tool call`() = changeBinding(true)
    @Test fun `a replacement owner cannot inherit work chosen for the last owner`() = changeBinding(false)

    private fun changeBinding(remove: Boolean) {
        val home = HomePaths(dir)
        val registry = OwnerRegistry(home)
        val owner = UUID.randomUUID()
        registry.bind(owner, "Test")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(registry, policy, journal, executor) { _, _ -> }
        val steps = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"walk","type":"move_to","pos":{"x":12,"y":64,"z":3}}]""").asJsonArray)
        val request = control.prepareRequest("direction", null) {
            ActionControl.preparePlan("w", "direction", "", PlanBudgetDto(5, 200, 0, 0, 0), steps, "normal", null)
        }
        val job = control.submitPrepared(request, true, null, true, false, null) { registry.isBoundOwner(owner) }
        assertTrue(job.ok(), job.message())
        var moves = 0
        control.setStepDriverForTest { _, _, _, _ ->
            moves++
            ActionExecutor.TickOutcome(StepExecutionStatus.IN_PROGRESS, "walking")
        }
        fun tick(n: Long) {
            executor.beginServerTick(n)
            control.onServerTick(null, null, "w", n, null, null)
        }
        tick(1)
        if (remove) Files.delete(home.bindingFile()) else OwnerRegistry(home).bind(UUID.randomUUID(), "Test")
        tick(2)
        assertEquals(1, moves)
        assertEquals(JobStatus.INVALIDATED, control.queryJobOffThread(job.jobId(), null)!!.status())
    }
}
