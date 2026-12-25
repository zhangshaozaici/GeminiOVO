package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.PositionSets
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory.Scope
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class SpatialIsolationTest {
    @Test fun `a branch or loop cannot supply a write for a generated batch ID`() {
        for (step in listOf(
            """"type":"branch","condition":"drop_present","then_steps"""",
            """"type":"loop","condition":"drop_present","max_iterations":1,"body_steps""""
        )) {
            fun steps(id: String) = ServerRuntime.parseSteps(JsonParser.parseString("""
              [{"id":"first",$step:[{"id":"$id","type":"break_block","pos":{"x":1,"y":65,"z":3}}]},
               {"id":"row","for_each_pos":[{"x":1,"y":65,"z":3}],"body_steps":[{"type":"look_at"}]}]
            """).asJsonArray)
            assertEquals(2, steps("other").size)
            assertThrows(IllegalArgumentException::class.java) { steps("row_1_1") }
        }
    }

    @Test fun `a batch cannot cross dimensions or owners while waiting to issue`(@TempDir dir: Path) {
        for (changedOwner in listOf(true, false)) {
            val owners = OwnerRegistry(HomePaths(dir))
            owners.bind(UUID.randomUUID(), "owner")
            val scope = Scope("world", UUID.randomUUID(), owners.ownerUuid,
                if (changedOwner) "minecraft:overworld" else "minecraft:the_nether")
            val policy = AccessPolicy()
            val journal = OperationJournal()
            val executor = ActionExecutor(policy, journal)
            val control = ActionControl(owners, policy, journal, executor) { _, _ -> }
            val calls = mutableListOf<String>()
            control.setStepDriverForTest { _, _, step, _ ->
                calls.add(step!!.id())
                executor.clearStep(null)
                ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "clicked")
            }
            val input = JsonParser.parseString("""
              [{"id":"row","for_each_pos":[{"x":0,"y":50,"z":1}],"body_steps":[{"type":"use_block","empty_hand":true}]}]
            """).asJsonArray
            val batches = mutableListOf<PositionSets.Batch>()
            val request = control.prepareRequest("click", null) {
                val steps = ServerRuntime.parseSteps(PositionBatch.expand(input, batches, control::findPositionSet))
                ActionControl.preparePlan("world", "click", "", PlanBudgetDto.defaults(), steps, null, null)
            }
            val result = control.submitPrepared(request, true, null, true, true, PositionSets(scope, batches))
            assertTrue(result.ok(), result.message())
            if (changedOwner) owners.bind(UUID.randomUUID(), "another")
            executor.beginServerTick(1)
            control.onServerTick(null, null, "world", 1, null, null)
            assertTrue(calls.isEmpty(), "issued $calls after scope change")
            assertEquals(JobStatus.INVALIDATED, control.queryJobOffThread(result.jobId(), null)!!.status())
        }
    }
}
