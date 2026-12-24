package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalTargetEvalResult
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchSpec
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalBlockSnapshot
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus.*
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class LocalConditionTest : ActionControl.LocalWatchProbe {
    @TempDir lateinit var home: Path
    private val actions = mutableListOf<String>()
    private val reads = mutableListOf<LocalWatchSpec>()
    private var status: WatchEvalStatus = MATCHED
    private val control by lazy {
        val owners = OwnerRegistry(HomePaths(home)).also { it.bind(UUID.randomUUID(), "Alice") }
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        ActionControl(owners, policy, journal, executor) { _, _ -> }.also {
            it.setLocalWatchProbeForTest(this)
            it.setStepDriverForTest { _, _, step, _ ->
                actions += step!!.id()
                status = NOT_MATCHED
                executor.clearStep(null, false)
                ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "ok", null)
            }
        }
    }

    override fun currentDimension() = "minecraft:overworld"
    override fun policyVersion() = 1L
    private fun read(spec: LocalWatchSpec, type: String, budget: Int): LocalTargetEvalResult {
        assertEquals(type, spec.wakeType())
        assertTrue(budget > 0)
        reads += spec
        return LocalTargetEvalResult(status, null, "probe", 1, status == UNKNOWN, 0, 0, null, null)
    }
    override fun evaluateBlock(spec: LocalWatchSpec, previous: LocalBlockSnapshot?, dirtyChunks: Set<Long>?,
        dirtyPositions: Set<BlockPosDto>?, tick: Long, maxCellsBudget: Int) = read(spec, "block_present", maxCellsBudget)
    override fun evaluateDrop(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int) =
        read(spec, "drop_present", maxEntitiesBudget)
    override fun evaluateEntity(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int) =
        read(spec, "entity_present", maxEntitiesBudget)

    private val block = """"pos":{"x":0,"y":63,"z":0},"block_ids":["minecraft:stone"]"""
    private fun branch(condition: String, scope: String) =
        """{"id":"b","type":"branch","condition":"$condition",$scope,
           "then_steps":[{"id":"yes","type":"say","text":"yes"}],"else_steps":[{"id":"no","type":"say","text":"no"}]}"""
    private fun submit(json: String, id: String = "r", budget: Int = 16) =
        control.submitPlan("world", id, "local", PlanBudgetDto(budget, 100, 4, 0, 0),
            ServerRuntime.parseSteps(JsonParser.parseString("[$json]").asJsonArray), true)
    private fun tick(t: Long = 1) = control.onServerTick(null, null, "world", t, null, null)

    @Test fun `branch reads this step's scope and dispatches the chosen arm in the same tick`() {
        assertTrue(submit(branch("block_present", block)).ok())
        tick()
        assertEquals(listOf("yes"), actions)
        assertEquals(setOf("minecraft:stone"), reads.single().blockIds())
        assertEquals(0, reads.single().radius())
        assertEquals(0, control.activeLocalWatchCount)
    }

    @Test fun `negated entity absence and a new loop iteration use fresh facts`() {
        val loop = """{"id":"l","type":"loop","condition":"drop_present","item_id":"minecraft:coal","radius":3,
            "max_iterations":4,"body_steps":[{"id":"collect","type":"collect_drops","radius":3}]}"""
        val branch = branch("!entity_present", """"entity_type":"minecraft:pig"""")
        val job = submit("$loop,$branch")
        assertTrue(job.ok(), job.message())
        for (t in 1L..5L) tick(t)
        assertEquals(listOf("collect", "yes"), actions)
        assertEquals(listOf("minecraft:coal", "minecraft:coal", null), reads.map { it.itemId() })
        assertEquals("minecraft:pig", reads.last().entityType())
        assertEquals(JobStatus.COMPLETED, control.queryJob(job.jobId(), null)!!.status())
        assertEquals(0, control.activeLocalWatchCount)
    }

    @Test fun `unknown including negated unknown pauses with the reason and never selects either arm`() {
        status = UNKNOWN
        val job = submit(branch("!block_present", block))
        tick()
        val paused = control.queryJob(job.jobId(), null)!!
        assertEquals(PauseReason.UNKNOWN_EFFECTS, paused.pauseReason())
        assertTrue(paused.detail().contains("truncated"), paused.detail())
        assertEquals(0, control.activeLocalWatchCount)
        assertTrue(actions.isEmpty())
    }

    @Test fun `a confirmed miss selects else but a dimension mismatch cannot become a miss`() {
        status = NOT_MATCHED
        assertTrue(submit(branch("block_present", block)).ok())
        tick()
        assertEquals(listOf("no"), actions)
        val wrong = submit(branch("!block_present", "$block,\"dimension_id\":\"minecraft:the_nether\""), "wrong")
        tick(2)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, control.queryJob(wrong.jobId(), null)!!.pauseReason())
        assertEquals(listOf("no"), actions)
        assertEquals(1, reads.size)
    }

    @Test fun `nested guards share one tick budget without confusing a deferred read with absence`() {
        control.setLocalWatchMaxCellsPerTick(1)
        val inner = branch("block_present", block)
        assertTrue(submit("""{"id":"outer","type":"branch","condition":"block_present",$block,"then_steps":[$inner]}""").ok())
        tick()
        assertTrue(actions.isEmpty())
        assertEquals(1, reads.size)
        tick(2)
        assertEquals(listOf("yes"), actions)
        assertEquals(2, reads.size)
    }

    @Test fun `invalid or change based conditions fail before any step runs`() {
        for (step in listOf(branch("block_changed", block), branch("!block_present", "$block,\"radius\":9"),
            branch("entity_present", """"radius":4"""), branch("drop_present", """"radius":17"""),
            branch("!drop_present:minecraft:coal", """"radius":1"""))) {
            assertFalse(submit(step).ok(), step)
        }
        assertTrue(reads.isEmpty())
    }

    @Test fun `stop cancels the read and the next branch still respects action budgets`() {
        assertTrue(submit(branch("block_present", block)).ok())
        control.triggerStop("stop", 1, null)
        tick(2)
        assertTrue(reads.isEmpty())
        val job = submit(branch("block_present", block), "fresh", 1)
        assertTrue(job.ok(), job.message())
        tick(3)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, control.queryJob(job.jobId(), null)!!.pauseReason())
        assertTrue(actions.isEmpty())
    }
}
