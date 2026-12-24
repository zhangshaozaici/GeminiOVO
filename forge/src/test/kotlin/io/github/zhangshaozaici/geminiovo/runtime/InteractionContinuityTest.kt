package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import java.nio.file.Path
import org.junit.jupiter.api.io.TempDir
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class InteractionContinuityTest {
    @Test
    fun `only inward input can counter an impulse`() {
        assertTrue(AutonomousInputState.countersImpulse(0.0, -0.4, 0.0, 0.28))
        assertTrue(AutonomousInputState.countersImpulse(0.3, 0.3, -0.2, -0.2))
        assertFalse(AutonomousInputState.countersImpulse(0.0, -0.4, 0.0, -0.28))
        assertFalse(AutonomousInputState.countersImpulse(0.0, -0.4, 0.28, 0.02))
        assertFalse(AutonomousInputState.countersImpulse(0.0, 0.0, 0.28, 0.02))
    }

    @Test
    fun `world interruption publishes the final snapshot of each job before waking readers`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val cursor = EventCursor()
        val invalidated = mutableListOf<String>()
        lateinit var control: ActionControl
        control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { type, fields ->
            val event = cursor.publish(type, 12, fields)
            if (event.type() == "plan_invalidated") {
                val job = fields["job_id"] as String
                assertEquals(JobStatus.INVALIDATED, control.queryJobOffThread(job, null)?.status())
                assertNull(control.activeJobId)
                invalidated.add(job)
            }
        }
        val parse = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        val steps = parse.invoke(null, JsonParser.parseString("""[{"id":"a","type":"wait","ticks":15}]""").asJsonArray) as List<*>
        val ids = (1..2).map {
            val sub = control.submitPlan("world", "waiting-$it", "wait", PlanBudgetDto.defaults(),
                listOf(steps.single() as PlanStepDto), true)
            assertTrue(sub.ok())
            sub.jobId()
        }
        control.onWorldInterrupted(12, null)
        control.onWorldInterrupted(13, null)
        assertEquals(ids.sorted(), invalidated.sorted())
    }

    @Test
    fun `every settled status wakes the matching job exactly once with its actual outcome`() {
        val cursor = EventCursor()
        for (status in JobStatus.values()) {
            if (!status.isSettled) {
                assertThrows(IllegalStateException::class.java) { status.settlementEvent() }
                continue
            }
            val job = status.wire()
            val before = cursor.currentCursor()
            val type = if (status == JobStatus.INVALIDATED) "plan_stopped" else status.settlementEvent()
            cursor.publish(type, 5, mapOf("job_id" to job, "status" to job))
            val events = cursor.pollForJob(before, 0.0, job).events()
            assertEquals("plan_$job", events.single()["type"])
            assertTrue(EventCursor.isAttentionType("plan_$job"))
            assertTrue(cursor.isWakeEvent("delivery_updated", mapOf("job_id" to job, "remaining" to 1)))
        }
        assertEquals("plan_failed", cursor.publish("plan_paused", 9, mapOf("status" to "failed")).type())
        assertEquals("plan_stopped", cursor.publish("plan_stopped", 10, emptyMap()).type())
    }

    @Test
    fun `block use duration survives real parsing and cannot silently become sustained item use`() {
        val parse = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        fun step(ticks: Int, end: String): PlanStepDto {
            val json = """[{"id":"press","type":"use_block","pos":{"x":2,"y":65,"z":0},
                "sneak":true,"use_ticks":$ticks,"end_mode":"$end"}]"""
            val result = parse.invoke(null, JsonParser.parseString(json).asJsonArray) as List<*>
            return ActionRegistry.canonicalizeDefaults(result.single() as PlanStepDto)
        }
        val valid = step(8, "release")
        assertNull(PlanEngine.validateSteps(listOf(valid)))
        assertEquals(8, valid.useTicks())
        assertEquals(true, valid.rawExtras()["sneak"])
        assertNotNull(PlanEngine.validateSteps(listOf(step(-1, "release"))))
        assertNotNull(PlanEngine.validateSteps(listOf(step(8, "hold"))))
    }
}
