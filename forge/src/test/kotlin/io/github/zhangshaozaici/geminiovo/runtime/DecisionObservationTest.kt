package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class DecisionObservationTest {
    @TempDir lateinit var dir: Path
    private val policy = AccessPolicy()
    private val journal = OperationJournal()
    private val control by lazy {
        ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
    }

    private fun start(id: String): String {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"type":"wait","id":"waiting","ticks":30}]""").asJsonArray)
        return control.submitPlan("world", id, "private user text", PlanBudgetDto.defaults(), steps, true).jobId()
    }

    private fun read(id: String? = null) = DecisionObservation.read(id, control.decisionJob(id), true)

    @Test fun `partial transfer and dropped quantities survive interruption without implying owner receipt`() {
        val id = start("partial")
        journal.recordCompletedOp(id, "take", "take", EffectsState.CONFIRMED, 6, 4, "partial", 2, "test:a")
        journal.recordCompletedOp(id, "store", "put", EffectsState.CONFIRMED, 1, 1, "", 3, "test:a")
        journal.recordCompletedOp(id, "drop", "drop", EffectsState.CONFIRMED, 2, 2, "", 4, "test:a")
        control.triggerStop("stop", 5, null)
        val job = read()["job"] as Map<*, *>
        assertEquals(4, job["taken_count"])
        assertEquals(1, job["put_count"])
        assertEquals(2, job["dropped_count"])
        assertEquals(2, job["deficit_count"])
        assertFalse("delivery" in job)
    }

    @Test fun `a fixed plan exposes the immediate action and relevant quantities without the tail or raw goal`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"type":"deliver_to_owner","id":"deliver","item_id":"test:supply","count":6},
                {"type":"say","id":"chat","text":"hidden tail"}]""").asJsonArray)
        val id = control.submitPlan("world", "delivery", "hidden goal", PlanBudgetDto.defaults(), steps, true).jobId()
        val snapshot = DecisionObservation.read(id, control.decisionJob(id), true, emptySet(), mapOf("test:supply" to 3))
        val job = snapshot["job"] as Map<*, *>
        val step = job["step"] as? Map<*, *>
        assertEquals("deliver_to_owner", step?.get("type"))
        assertEquals("test:supply", step?.get("item_id"))
        assertEquals(6, step?.get("count"))
        assertEquals(mapOf("test:supply" to 3), snapshot["inventory_counts"])
        assertFalse(Gson().toJson(snapshot).contains("hidden"))
    }

    @Test fun `late pickup advances only the original published job while other work continues`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"send","type":"deliver_to_owner","item_id":"test:item","count":4}]""").asJsonArray)
        val id = control.submitPlan("world", "dispatch", "", PlanBudgetDto.defaults(), steps, true).jobId()
        val item = UUID.randomUUID()
        journal.beginDeliveryOp(id, "send", "test:item", 4, 3, item, 10)
        control.triggerStop("stop", 11, null)
        fun result() = read(id)["job"] as Map<*, *>
        val initial = result()
        assertEquals(3, (initial["delivery"] as? Map<*, *>)?.get("pending"))
        val next = start("continue")
        journal.onOwnerPickedUpDelivery(UUID.randomUUID(), "test:item", 1, 12)
        assertEquals(initial, result())
        journal.onOwnerPickedUpDelivery(item, "test:item", 99, 13)
        val updated = result()
        val delivery = updated["delivery"] as Map<*, *>
        assertEquals(3, delivery["received"])
        assertEquals(0, delivery["pending"])
        assertEquals("stopped", updated["status"])
        assertTrue((updated["receipt_version"] as Long) > (initial["receipt_version"] as Long))
        assertEquals(13L, updated["captured_at_tick"])
        val active = read()["job"] as Map<*, *>
        assertEquals(next, active["job_id"])
        assertFalse("delivery" in active)
    }

    @Test fun `short history cannot hide an earlier unknown effect or expose raw diagnostic details`() {
        val jobId = start("bounded")
        journal.recordCompletedOp(jobId, "first", "use_block", EffectsState.UNKNOWN, 1, 0, "private", 1)
        repeat(OperationJournal.MAX_RECENT_OPS) {
            journal.recordCompletedOp(jobId, "work", "use_block", EffectsState.CONFIRMED, 1, 1, "", 2L + it)
        }
        repeat(6) {
            journal.recordCompletedOp(jobId, "last", "take", EffectsState.UNKNOWN, 2, 0, "private", 300L + it)
        }
        control.triggerStop("private", 310, null)
        val job = read()["job"] as Map<*, *>
        assertEquals("unknown", job["effects"])
        assertEquals(true, job["history_truncated"])
        assertEquals(true, job["more_blocking"])
        assertEquals(4, (job["blocking_ops"] as List<*>).size)
        assertFalse(Gson().toJson(job).contains("private"))
    }

    @Test fun `known zero and missing inventory lead to different objective gaps and only requested counts`() {
        val args = JsonParser.parseString("""{"objective":{"inventory":{"test:a":6},"main_hand":"test:b"}}""").asJsonObject
        val objective = ServerRuntime.parseObjective(args, "minecraft:overworld")
        val plan = ActionControl.preparePlan("world", "stock", "private", PlanBudgetDto(5, 50, 1, 2, 3),
            emptyList(), "normal", objective)
        val jobId = control.submitPrepared(plan, true, null).jobId()
        val published = control.decisionJob(jobId)
        fun state(counts: Map<String, Int>?) =
            DecisionObservation.read(jobId, published, true, setOf("test:c"), counts)
        val missing = state(null)
        assertEquals("unknown", missing["inventory_state"])
        assertFalse("inventory_counts" in missing)
        assertFalse("inventory_gap" in (missing["job"] as Map<*, *>))
        val live = state(mapOf("test:a" to 4, "test:b" to 1, "test:private" to 9))
        val job = live["job"] as Map<*, *>
        assertEquals("known", live["inventory_state"])
        assertEquals(mapOf("test:a" to 4, "test:b" to 1, "test:c" to 0), live["inventory_counts"])
        assertEquals(mapOf("test:a" to 2), job["inventory_gap"])
        assertEquals(mapOf("test:a" to 6, "test:b" to 1), (job["objective"] as Map<*, *>)["inventory"])
        assertEquals(5, job["remaining_steps"])
        assertEquals(50, job["remaining_ticks"])
        assertEquals(2, job["remaining_break_budget"])
        assertEquals(3, job["remaining_place_budget"])
        assertEquals("empty", state(emptyMap())["inventory_state"])
        val denied = DecisionObservation.read(jobId, published, false, setOf("test:c"), emptyMap())
        assertEquals(mapOf("test:c" to 0), denied["inventory_counts"])
        assertFalse(Gson().toJson(denied).contains("test:a"))
    }

    @Test fun `revocation conceals step and operation details even for the last settlement`() {
        val id = start("private")
        control.triggerStop("private area", 2, null)
        val denied = DecisionObservation.read(id, control.decisionJob(id), false)
        assertEquals("unreadable", denied["job_state"])
        val job = denied["job"] as Map<*, *>
        assertEquals(setOf("job_id", "plan_rev", "receipt_version", "captured_at_tick", "status", "pause_reason"),
            job.keys)
        assertEquals("stopped", job["status"])
    }

    @Test fun `decision selection never falls back to another job and retains only the last settlement`() {
        assertEquals("idle", read()["selection"])
        assertEquals("empty", read()["job_state"])
        val old = start("first")
        assertEquals("active", read()["selection"])
        control.triggerStop("stop", 13L, null)
        val settled = read()
        assertEquals("settled", settled["selection"])
        val job = settled["job"] as Map<*, *>
        assertEquals("stopped", job["status"])
        assertEquals("owner_stopped", job["pause_reason"])
        assertEquals(13L, job["captured_at_tick"])
        assertEquals(1, job["plan_rev"])
        assertEquals(0L, job["receipt_version"])
        assertFalse(job.keys.any { it in listOf("decision_trace", "request_id", "metrics", "receipt") })
        val other = start("second")
        assertEquals("explicit", read(old)["selection"])
        assertEquals(job, read(old)["job"])
        assertEquals("stale", read("expired")["job_state"])
        assertFalse("job" in read("expired"))
        assertEquals(other, (read()["job"] as Map<*, *>)["job_id"])
        assertEquals(other, control.activeJobId)
    }

    @Test fun `MCP discovers decision reads and how to retrieve the original receipt`() {
        val tool = ServerRuntime.buildToolDefinitions().single { it["name"] == "observe" }
        val props = Gson().toJsonTree(tool["inputSchema"]).asJsonObject["properties"].asJsonObject
        assertTrue(props["scope"].asJsonObject["enum"].asJsonArray.any { it.asString == "decision" })
        assertEquals(16, props["watch_items"].asJsonObject["maxItems"].asInt)
        assertTrue(props["job_id"].asJsonObject["description"].asString.contains("decision"))
        assertTrue(tool["description"].toString().contains("plan_query"))
    }
}
