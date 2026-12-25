package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.WorldActionHandler
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.*
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class TaskFeedbackTest {
    @Test fun `the plugin can discover both sides of a compact continuation`() {
        val tools = ServerRuntime.buildToolDefinitions().associateBy { it["name"] }
        for (tool in listOf("plan_submit", "get_events")) {
            val schema = tools.getValue(tool)["inputSchema"] as Map<*, *>
            val props = schema["properties"] as Map<*, *>
            assertTrue("want_delta" in props, tool)
            if (tool == "get_events") assertTrue("base_id" in props)
        }
        val skill = java.nio.file.Files.readString(Path.of("../plugin/skills/play-minecraft/SKILL.md"))
        val samples = Regex("""(?s)```json\s*(.*?)\s*```""").findAll(skill)
            .map { JsonParser.parseString(it.groupValues[1]).asJsonObject }
        assertTrue(samples.any { it.has("steps") && it["want_delta"]?.asBoolean == true &&
            it["compact"]?.asBoolean == true && it["wait_s"].asDouble > 0 && it.has("watch_items") })
    }

    @Test fun `bad baseline parameters cannot fail after accepting a write`() {
        val cursor = EventCursor()
        for (bad in listOf("""{"want_delta":null}""", """{"want_delta":"true"}""",
            """{"want_delta":true}""", """{"compact":true,"base_id":"previous"}""")) {
            val args = JsonParser.parseString(bad).asJsonObject
            val rejected = ServerRuntime.dispatchPlanSubmit(cursor, args, false, {error("already admitted")}, {emptyMap()}, {null})
            assertEquals("INVALID_PARAMS", rejected["error_code"])
        }
        for (bad in listOf("""{"compact":true,"base_id":[]}""", """{"compact":true,"want_delta":true}""")) {
            val rejected = ServerRuntime.dispatchGetEvents(cursor, JsonParser.parseString(bad).asJsonObject,
                {emptyMap()}, {emptyMap()}, {null})
            assertEquals("INVALID_PARAMS", rejected["error_code"])
        }
    }

    @Test fun `on a matching baseline only the changed receipt fields travel with a late delivery`() {
        val store = ObservationStore()
        val scope = ObservationStore.DeltaScopeIdentity("instance","world","dim","brief","j","o","c",store.currentVersion(),"")
        fun read(received: Int, tick: Long, base: String? = null, identity: ObservationStore.DeltaScopeIdentity = scope) =
            store.encodeIncrementalResponse(identity, tick, base, true, mapOf(
                "ok" to true, "inventory_counts" to mapOf("minecraft:stone" to 3),
                "job" to mapOf("job_id" to "j", "plan_rev" to 2, "status" to "paused", "receipt_version" to received,
                    "step_id" to "give", "detail" to "Waiting for remaining delivery", "completed_steps" to 8,
                    "delivery" to mapOf("received" to received, "target" to 9))))
        val first = read(1, 20)
        val id = first["snapshot_id"] as String
        val next = read(2, 21, id)
        assertEquals("delta", next["mode"])
        val changedJob = (next["deltas"] as? Map<*, *>)?.get("job") as? Map<*, *>
        assertEquals(setOf("receipt_version", "delivery"), (changedJob?.get("patch") as? Map<*, *>)?.keys)
        assertEquals(ObservationStore.applyIncrementalResponse(null, read(2, 21)),
            ObservationStore.applyIncrementalResponse(first, next))
        val later = read(3, 22)
        assertThrows(IllegalArgumentException::class.java) { ObservationStore.applyIncrementalResponse(later, next) }
        assertEquals("full", read(2, 19, id)["mode"])
        assertEquals("full", read(2, 6021, id)["mode"])
        val other = ObservationStore.DeltaScopeIdentity("other","world","dim","brief","j","o","c",store.currentVersion(),"")
        assertEquals("full", read(2, 21, id, other)["mode"])
    }

    @Test fun `native acceptance alone cannot stand in for a verified change`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"click","type":"use_block","pos":{"x":1,"y":64,"z":0}}]
        """).asJsonArray)
        for ((result, expected) in listOf(Status.OK to "accepted", Status.COMPLETED_ACTION to "confirmed",
            Status.UNKNOWN_EFFECT to "unknown", Status.PROTECTION_DENIED to "not_issued")) {
            val policy = AccessPolicy()
            val journal = OperationJournal()
            val executor = ActionExecutor(policy, journal)
            val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
            var issued = 0
            control.setStepDriverForTest { _, _, _, tick ->
                issued++
                WorldActionHandler.settleUseBlockResult(executor, null, ActionResult(result, "", null, null), tick)
            }
            val job = control.submitPlan("w", "click", "", PlanBudgetDto.defaults(), steps, true)
            assertTrue(job.ok(), job.message())
            for (tick in 1L..5L) {
                executor.beginServerTick(tick)
                control.onServerTick(null, null, "w", tick, null, null)
            }
            val snap = control.queryJobOffThread(job.jobId(), null)!!
            val summary = ServerRuntime.buildPlanQuerySummary(snap, snap.receiptVersion())
            assertEquals(1, issued)
            val input = summary["step_input"] as Map<*, *>
            assertEquals(expected, input["state"])
            assertEquals("click", input["step_id"])
            if (expected == "unknown") {
                assertEquals("wait_for_evidence", summary["next_action"])
                assertEquals("click", ((summary["blocking_ops"] as List<*>).single() as Map<*, *>)["step_id"])
            }
        }
    }

    @Test fun `occupied second target has no input and cannot inherit the first write`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"row","for_each_pos":{"start":{"x":1,"y":64,"z":0},"stride":{"x":1,"y":0,"z":0},"count":3},
              "body_steps":[{"type":"place_block","item_id":"minecraft:stone"}]}]
        """).asJsonArray)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        control.setStepDriverForTest { job, _, step, tick ->
            executor.clearStep(null)
            when (step!!.id()) {
                "row_1_1" -> {
                    journal.recordPlaceUsed(job, 1)
                    val op = journal.recordCompletedOp(job, step.id(), step.type(), EffectsState.CONFIRMED, 1, 1, "placed", tick)
                    ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "placed", op)
                }
                "row_2_1" -> ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "Placement target occupied")
                else -> error("tail should not run")
            }
        }
        val job = control.submitPlan("w", "blocked", "", PlanBudgetDto(3, 40, 1, 0, 3), steps, true)
        assertTrue(job.ok(), job.message())
        for (tick in 1L..4L) {
            executor.beginServerTick(tick)
            control.onServerTick(null, null, "w", tick, null, null)
        }
        val snap = control.queryJobOffThread(job.jobId(), null)!!
        val summary = ServerRuntime.buildPlanQuerySummary(snap, snap.receiptVersion())
        assertEquals("failed", summary["status"])
        assertEquals("row_2_1", summary["step_id"])
        assertEquals(job.jobId(), summary["job_id"])
        assertEquals(1, summary["completed_steps"])
        assertEquals("row_1_1", (summary["recent_op"] as Map<*, *>)["step_id"])
        val current = summary["step_input"] as Map<*, *>
        assertEquals("not_issued", current["state"])
        assertEquals(mapOf("x" to 2, "y" to 64, "z" to 0), current["pos"])
        assertEquals("minecraft:stone", current["expected_item"])
        assertFalse("op_id" in current)
        assertEquals(1, summary["unattempted_steps"])
    }
}
