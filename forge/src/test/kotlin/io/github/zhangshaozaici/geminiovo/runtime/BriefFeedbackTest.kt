package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.Gson
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class BriefFeedbackTest {
    private val gson = Gson()

    @Test fun `modifying a tail shares step constraints without sending the action guide twice`() {
        val tools = ServerRuntime.buildToolDefinitions().associateBy { it["name"] }
        fun steps(tool: String, key: String) =
            gson.toJsonTree(tools.getValue(tool)["inputSchema"]).asJsonObject["properties"].asJsonObject[key].asJsonObject
        val submit = steps("plan_submit", "steps")
        val tail = steps("plan_modify", "tail_steps")
        assertTrue(tail.toString().length < submit.toString().length)
        assertTrue("plan_submit" in tail["description"].asString)
        val original = submit["items"].asJsonObject
        for (property in original["properties"].asJsonObject.entrySet()) property.value.asJsonObject.remove("description")
        assertEquals(original, tail["items"])
    }

    @Test fun `handoff help declares partial quantities and the collection deadline used by the release client`() {
        for (type in listOf("drop_item", "transfer_item", "deliver_to_owner", "smelt")) {
            val help = (ActionRegistry.describeActions(type, true)["actions"] as List<*>).single() as Map<*, *>
            val optional = help["optional_params"] as List<*>
            val defaults = help["defaults"] as Map<*, *>
            assertTrue(optional.containsAll(listOf("allow_partial", "shortage_policy")), type)
            assertEquals(true, defaults["allow_partial"], type)
            assertEquals(1, defaults["count"], type)
            if (type == "deliver_to_owner") {
                assertTrue("max_wait_ticks" in optional)
                assertEquals(160, defaults["max_wait_ticks"])
            }
        }
    }

    @Test fun `tools list explains exact short help and how to expand one job after losing its response`() {
        val tools = ServerRuntime.buildToolDefinitions().associateBy { it["name"] }
        val query = tools.getValue("plan_query")
        val properties = gson.toJsonTree(query["inputSchema"]).asJsonObject["properties"].asJsonObject
        val details = properties["detail"].asJsonObject["enum"].asJsonArray.map { it.asString }
        assertTrue(details.containsAll(listOf("brief", "summary", "full")))
        assertTrue(properties.has("compact"))
        for (key in listOf("request_id", "job_id", "plan_rev", "receipt_version", "delivery.received")) {
            assertTrue(key in query["description"].toString(), key)
        }
        val observe = tools.getValue("observe")["description"].toString()
        for (key in listOf("actions", "query", "detail=summary", "detail=full")) assertTrue(key in observe, key)
    }

    @Test fun `only confirmed ordinary work can omit evidence from a compact wait`() {
        val events = EventCursor()
        val args = JsonParser.parseString("""{"compact":true,"after":0,"wait_mode":"attention","wait_s":0,
            "job_id":"task","brief_state":true}""").asJsonObject
        fun job(log: OperationJournal): Map<*, *> {
            val snap = ActionControl.JobQuerySnapshot("task", "r", "w", 3, JobStatus.COMPLETED, null, "done",
                log.buildJobReceipt("task"), null, null, 1, 1, 0, null)
            val summary = ServerRuntime.buildPlanQuerySummary(snap, 12)
            val result = ServerRuntime.dispatchGetEvents(events, args, {error("full")}, {emptyMap()}, {summary})
            assertNotNull(summary["recent_op"])
            return (result["brief_state"] as Map<*, *>)["job"] as Map<*, *>
        }
        val log = OperationJournal()
        log.recordCompletedOp("task", "choose", "select_hotbar", EffectsState.CONFIRMED, 1, 1, "verified", 1)
        val done = job(log)
        assertEquals("task", done["job_id"])
        assertEquals("completed", done["status"])
        assertEquals(3, done["plan_rev"])
        assertEquals(12L, done["receipt_version"])
        assertEquals(mapOf("confirmed" to 1, "total" to 1), done["progress"])
        assertEquals(1, done["completed_steps"])
        assertFalse(listOf("recent_op","detail","next_action","more_blocking").any { it in done })

        val partial = OperationJournal()
        partial.recordCompletedOp("task", "move", "take", EffectsState.CONFIRMED, 7, 1, "partial", 1)
        assertEquals("inspect_receipt", job(partial)["next_action"])
        assertEquals(6, job(partial)["deficit_count"])
        val accepted = OperationJournal()
        accepted.recordCompletedOp("task", "click", "use_block", EffectsState.NONE, 1, 0, "no change", 1)
        assertEquals("inspect_receipt", job(accepted)["next_action"])
        assertEquals("none", (job(accepted)["recent_op"] as Map<*, *>)["effects"])
        val unresolved = OperationJournal()
        unresolved.recordCompletedOp("task", "click", "use_block", EffectsState.UNKNOWN, 1, 0, "unknown", 1)
        assertEquals("wait_for_evidence", job(unresolved)["next_action"])
        assertEquals("unknown", job(unresolved)["effects"])
        val pending = OperationJournal()
        pending.beginDeliveryOp("task", "give", "test:a", 3, 3, UUID.randomUUID(), 1)
        assertEquals("wait_for_evidence", job(pending)["next_action"])
        assertEquals(0, (job(pending)["delivery"] as Map<*, *>)["received"])
    }

    @Test fun `both waits distinguish unverified clicks and missing stock from receipt by the owner`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"click","type":"use_block","pos":{"x":1,"y":64,"z":0}},
             {"id":"move","type":"transfer_item","item_id":"test:a","count":6},
             {"id":"send","type":"deliver_to_owner","item_id":"test:a","count":4,"allow_partial":false}]
        """).asJsonArray)
        val id = control.submitPlan("world", "mixed", "", PlanBudgetDto.defaults(), steps, true).jobId()
        val item = UUID.randomUUID()
        journal.recordCompletedOp(id, "click", "use_block", EffectsState.NONE, 1, 0, "accepted", 2)
        journal.recordCompletedOp(id, "move", "take", EffectsState.CONFIRMED, 6, 4, "short", 3, "test:a")
        journal.recordSupply(id, SupplyProgress("move", "take", "test:a", 6, 4, "capacity_short"))
        journal.beginDeliveryOp(id, "send", "test:a", 4, 3, item, 4)
        control.triggerStop("stop", 5, null)
        val cursor = EventCursor()
        cursor.publish("owner_chat", 6, mapOf("text" to "stop"))
        val args = JsonParser.parseString("""{"compact":true,"after":0,"wait_mode":"attention","wait_s":1,
            "job_id":"$id","watch_items":["test:a"],"brief_state":true}""").asJsonObject
        val stock = mapOf<String, Any>("inventory_counts" to mapOf("test:a" to 16),
            "main_counts" to mapOf("test:a" to 1), "free_slots" to 1)
        for (received in listOf(0, 2)) {
            if (received > 0) journal.onOwnerPickedUpDelivery(item, "test:a", received, 7)
            val snapshot = control.queryJobOffThread(id, null)!!
            val summary = ServerRuntime.buildPlanQuerySummary(snapshot, snapshot.receiptVersion())
            val decision = DecisionObservation.read(id, snapshot, true)["job"] as Map<*, *>
            val submit = ServerRuntime.dispatchPlanSubmit(cursor, args, false, {summary}, {stock}, {summary})
            val wait = ServerRuntime.dispatchGetEvents(cursor, args, {error("full state")}, {stock}, {summary})
            for (response in listOf(submit, wait)) {
                assertEquals("owner_chat", ((response["events"] as List<*>).single() as Map<*, *>)["type"])
                val brief = response["brief_state"] as Map<*, *>
                val job = brief["job"] as Map<*, *>
                assertEquals("stopped", job["status"])
                assertEquals(mapOf("test:a" to 1), brief["inventory_counts"])
                assertEquals(1, job["no_effect_count"])
                assertEquals("click", (job["last_no_effect"] as Map<*, *>)["step_id"])
                assertEquals(snapshot.receipt().takenCount(), job["taken_count"])
                assertEquals(snapshot.receipt().deficitCount(), job["deficit_count"])
                assertEquals(2, (job["supply"] as Map<*, *>)["remaining"])
                assertEquals(received, (job["delivery"] as Map<*, *>)["received"])
                assertEquals(3 - received, (job["delivery"] as Map<*, *>)["pending"])
                for (key in listOf("job_id", "plan_rev", "receipt_version", "requirements", "supply", "delivery")) {
                    assertNotNull(decision[key], key)
                    assertEquals(decision[key], job[key], key)
                }
            }
        }
    }

    @Test fun `exact short help gives submission parameters and permissions without loading every example`(@TempDir dir: Path) {
        fun help(type: String, short: Boolean) =
            (ActionRegistry.describeActions(type, short)["actions"] as List<*>).single() as Map<*, *>
        val place = help(" PLACE_BLOCK ", true)
        assertEquals(listOf("pos"), place["required_params"])
        assertEquals(true, place["requires_place_budget"])
        assertEquals(false, (place["defaults"] as Map<*, *>)["allow_place"])
        assertEquals(false, (place["defaults"] as Map<*, *>)["allow_clear"])
        assertEquals("release", (help("use_block", true)["defaults"] as Map<*, *>)["end_mode"])
        val index = ActionRegistry.describeActions(null, true)["actions"] as List<*>
        for (entry in index) {
            val type = (entry as Map<*, *>)["type"] as String
            val short = help(type, true)
            val full = help(type, false)
            for (key in listOf("required_params", "optional_params", "defaults", "requires_place_budget", "requires_break_budget")) {
                assertEquals(full[key], short[key], "$type $key")
            }
            assertFalse("example" in short || "example" in entry)
            assertTrue(gson.toJson(short).length < gson.toJson(full).length, type)
            val policy = AccessPolicy()
            val journal = OperationJournal()
            val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
            val steps = ServerRuntime.parseSteps(gson.toJsonTree(listOf(full["example"])).asJsonArray)
            val accepted = control.submitPlan("world", type, "", PlanBudgetDto(32, 400, 8, 8, 8), steps, true)
            assertTrue(accepted.ok(), "$type ${accepted.message()}")
        }
    }
}
