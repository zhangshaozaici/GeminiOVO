package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PlanRoundTripTest {
    @Test
    fun `a single submit can opt into waiting without guessing the harvest and budget fields`() {
        val tools = JsonParser.parseString(com.google.gson.Gson().toJson(ServerRuntime.buildToolDefinitions())).asJsonArray
        val submit = tools.single { it.asJsonObject["name"].asString == "plan_submit" }.asJsonObject
        val props = submit.getAsJsonObject("inputSchema").getAsJsonObject("properties")
        assertTrue(props.has("wait_s"), "plan_submit must support waiting for its own outcome")
        assertTrue(props.has("after"))
        assertTrue(props["budget"].asJsonObject["properties"].asJsonObject.has("break_budget"))
        val step = props["steps"].asJsonObject["items"].asJsonObject["properties"].asJsonObject
        assertTrue(step.has("max_blocks"))
        assertEquals(listOf("fail", "skip"), step["on_fail"].asJsonObject["enum"].asJsonArray.map { it.asString })
    }

    @Test
    fun `a summary reports the actual blocker without fetching a full trace`() {
        val job = ActionControl.JobQuerySnapshot("abc", "req", "world", 1, JobStatus.BLOCKED, PauseReason.PATH_BLOCKED,
            "No reachable face", JobReceiptView.empty(), null, null, 1, 3, 0, null)
        val summary = ServerRuntime.buildPlanQuerySummary(job, 4)
        assertEquals("No reachable face", summary["detail"])
        assertEquals("resolve_blocker", summary["next_action"])
        assertFalse(summary.containsKey("decision_trace"))
    }

    private val cursor = EventCursor(1)
    private fun accepted(status: String = "queued") = mapOf<String, Any>(
        "ok" to true, "job_id" to "mine", "status" to status, "plan_rev" to 1, "request_id" to "r1"
    )

    private fun call(args: String, gameThread: Boolean = false, submit: () -> Map<String, Any> = { accepted() }) =
        ServerRuntime.dispatchPlanSubmit(cursor, JsonParser.parseString(args).asJsonObject, gameThread, submit,
            { mapOf("inventory_counts" to mapOf("minecraft:stone" to 42)) },
            { jobId -> accepted(if (cursor.currentCursor() == 2L) "completed" else "running") + ("job_id" to jobId) })

    @Test
    fun `no race between submit and wait and no unrelated wake or lost event`() {
        val ready = CountDownLatch(1)
        val reply = CompletableFuture.supplyAsync {
            call("""{"wait_s":5,"after":0}""") {
                cursor.publish("plan_paused", 1, mapOf("job_id" to "prior"))
                ready.countDown()
                accepted()
            }
        }
        assertTrue(ready.await(2, TimeUnit.SECONDS))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { reply.get(80, TimeUnit.MILLISECONDS) }
        cursor.publish("plan_completed", 2, mapOf("job_id" to "mine"))
        val result = reply.get(2, TimeUnit.SECONDS)
        assertEquals(2L, result["cursor"])
        assertEquals(2, (result["events"] as List<*>).size)
        assertEquals("completed", result["status"])
        val brief = result["brief_state"] as Map<*, *>
        assertEquals("mine", (brief["job"] as Map<*, *>)["job_id"])
        assertTrue(brief.containsKey("inventory_counts"))
    }

    @Test
    fun `owner interrupts a submit and completion inside submit cannot be missed`() {
        for (kind in listOf("owner_chat", "plan_stopped", "companion_died", "plan_blocked")) {
            val result = CompletableFuture.supplyAsync {
                call("""{"wait_s":5}""") {
                    cursor.publish(kind, 12, mapOf("job_id" to if (kind == "plan_blocked") "mine" else "other"))
                    accepted()
                }
            }.get(2, TimeUnit.SECONDS)
            assertEquals(cursor.currentCursor(), result["cursor"])
            assertEquals(kind, ((result["events"] as List<*>).single() as Map<*, *>)["type"])
        }
    }

    @Test
    fun `errors never wait and invalid wait options never submit`() {
        for (args in listOf("""{"wait_s":-1}""", """{"wait_s":46}""", """{"wait_s":"45"}""", """{"after":0.5}""")) {
            assertEquals("INVALID_PARAMS", call(args) { error("must validate before issuing any action") }["error_code"])
        }
        val error = mapOf<String, Any>("ok" to false, "error_code" to "INVALID_PARAMS")
        assertSame(error, call("""{"wait_s":45}""") { error })
        assertEquals(accepted(), call("{}"))
        assertEquals(accepted(), call("""{"wait_s":0}"""))
    }

    @Test
    fun `timeout is a snapshot and never implies completion or resubmission`() {
        var calls = 0
        val result = call("""{"wait_s":0.01}""") { calls++; accepted() }
        assertEquals(1, calls)
        assertEquals("running", result["status"])
        assertTrue(result.containsKey("brief_state"))
        assertTrue((result["events"] as List<*>).isEmpty())
        CompletableFuture.supplyAsync { call("""{"wait_s":45}""", gameThread = true) }.get(2, TimeUnit.SECONDS)
        CompletableFuture.supplyAsync {
            call("""{"wait_s":45}""") { accepted("completed") + ("deduplicated" to true) }
        }.get(2, TimeUnit.SECONDS)
    }

    @Test
    fun `pollForJob ignores unrelated job delivery and late evidence while delivering all events up to cursor`() {
        val c = EventCursor(1)
        val waiter = CompletableFuture.supplyAsync { c.pollForJob(0L, 5.0, "job-A") }
        Thread.sleep(25)
        c.publish("delivery_updated", 1L, mapOf("job_id" to "job-B", "received" to 1, "remaining" to 1))
        c.publish("late_evidence", 2L, mapOf("job_id" to "job-B", "detail" to "late B"))
        c.publish("plan_completed", 3L, mapOf("job_id" to "job-B"))
        c.publish("plan_paused", 4L, mapOf("job_id" to "job-B"))
        c.publish("plan_blocked", 5L, mapOf("job_id" to "job-B"))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { waiter.get(80, TimeUnit.MILLISECONDS) }

        c.publish("delivery_updated", 6L, mapOf("job_id" to "job-A", "received" to 2, "remaining" to 0))
        val woken = waiter.get(2, TimeUnit.SECONDS)
        assertEquals(6L, woken.cursor())
        assertTrue(woken.events().any { it["type"] == "late_evidence" && it["job_id"] == "job-B" })
        assertTrue(woken.events().any { it["type"] == "delivery_updated" && it["job_id"] == "job-A" })

        for (wakeSpec in listOf(
            "late_evidence" to mapOf("job_id" to "job-A"),
            "plan_stopped" to mapOf("job_id" to "job-B"),
            "owner_chat" to mapOf("text" to "stop please")
        )) {
            val base = c.currentCursor()
            val f = CompletableFuture.supplyAsync { c.pollForJob(base, 5.0, "job-A") }
            Thread.sleep(20)
            c.publish(wakeSpec.first, 10L, wakeSpec.second)
            val res = f.get(2, TimeUnit.SECONDS)
            assertEquals(base + 1L, res.cursor())
            assertEquals(wakeSpec.first, res.events().single()["type"])
        }
    }

    @Test
    fun `partial delivery of the waited job stays local until settlement while urgent events still wake`() {
        val c = EventCursor(2)
        val waiter = CompletableFuture.supplyAsync { c.pollForJob(0L, 5.0, "job-A") }
        Thread.sleep(25)
        c.publish("delivery_updated", 1L, mapOf("job_id" to "job-A", "received" to 1, "remaining" to 3))
        c.publish("self_rescue", 2L, mapOf("job_id" to "job-A", "kind" to "retreat_hazard"))
        c.publish("delivery_updated", 3L, mapOf("job_id" to "job-A", "received" to 2, "remaining" to 2))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { waiter.get(120, TimeUnit.MILLISECONDS) }
        c.publish("plan_completed", 4L, mapOf("job_id" to "job-A", "status" to "completed"))
        val settled = waiter.get(2, TimeUnit.SECONDS)
        assertEquals(4L, settled.cursor())
        val types = settled.events().map { it["type"] }
        assertEquals(listOf("self_rescue", "delivery_updated", "plan_completed"), types)
        assertEquals(2, settled.events()[1]["remaining"], "latest partial delivery is carried with the settlement, not lost")

        // A late pickup after the job settled is the delivery settlement itself and wakes.
        val late = CompletableFuture.supplyAsync { c.pollForJob(4L, 5.0, "job-A") }
        Thread.sleep(20)
        c.publish("delivery_updated", 5L, mapOf("job_id" to "job-A", "received" to 3, "remaining" to 1))
        assertEquals(5L, late.get(2, TimeUnit.SECONDS).cursor())

        // An unscoped attention wait also keeps mid-job partial progress local but wakes on full delivery.
        val global = CompletableFuture.supplyAsync { c.poll(5L, 5.0, "attention", true) }
        Thread.sleep(20)
        c.publish("delivery_updated", 6L, mapOf("job_id" to "job-C", "received" to 1, "remaining" to 4))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { global.get(100, TimeUnit.MILLISECONDS) }
        c.publish("delivery_updated", 7L, mapOf("job_id" to "job-C", "received" to 5, "remaining" to 0))
        val full = global.get(2, TimeUnit.SECONDS)
        assertEquals(7L, full.cursor())
        assertEquals(0, full.events().single()["remaining"])

        for ((type, fields) in listOf(
            "companion_hurt" to mapOf<String, Any>("source" to "zombie", "health" to 4.0),
            "companion_died" to mapOf<String, Any>("cause" to "lava"),
            "protection_changed" to mapOf<String, Any>("action" to "set_zone"),
            "self_rescue" to mapOf<String, Any>("job_id" to "job-B", "requires_decision" to true),
            "plan_failed" to mapOf<String, Any>("job_id" to "job-A")
        )) {
            val base = c.currentCursor()
            val f = CompletableFuture.supplyAsync { c.pollForJob(base, 5.0, "job-A") }
            Thread.sleep(20)
            c.publish("plan_completed", 8L, mapOf("job_id" to "job-B"))
            assertThrows(java.util.concurrent.TimeoutException::class.java) { f.get(60, TimeUnit.MILLISECONDS) }
            c.publish(type, 9L, fields)
            val res = f.get(2, TimeUnit.SECONDS)
            assertEquals(base + 2L, res.cursor(), type)
            assertEquals(listOf("plan_completed", type), res.events().map { it["type"] }, type)
        }
    }

    private fun events(
        c: EventCursor, json: String, lookups: MutableList<String> = mutableListOf()
    ): Map<String, Any?> = ServerRuntime.dispatchGetEvents(
        c, JsonParser.parseString(json).asJsonObject,
        { mapOf("full" to true) },
        { mapOf("world_id" to "w1") },
        { id -> lookups += id; mapOf("job_id" to id, "status" to "running", "plan_rev" to 3) }
    )

    @Test
    fun `get_events job_id scopes the wake and always reports the waited job`() {
        val tools = JsonParser.parseString(com.google.gson.Gson().toJson(ServerRuntime.buildToolDefinitions())).asJsonArray
        val def = tools.single { it.asJsonObject["name"].asString == "get_events" }.asJsonObject
        assertEquals("string", def.getAsJsonObject("inputSchema").getAsJsonObject("properties")
            .getAsJsonObject("job_id")["type"].asString)

        val c = EventCursor(2)
        c.publish("owner_chat", 1L, mapOf("text" to "old"))
        val scoped = CompletableFuture.supplyAsync {
            events(c, """{"after":1,"wait_s":5,"wait_mode":"attention","summary":true,"brief_state":true,"job_id":"job-A"}""")
        }
        Thread.sleep(25)
        c.publish("plan_completed", 2L, mapOf("job_id" to "job-B"))
        c.publish("delivery_updated", 3L, mapOf("job_id" to "job-A", "received" to 1, "remaining" to 2))
        assertThrows(java.util.concurrent.TimeoutException::class.java) { scoped.get(100, TimeUnit.MILLISECONDS) }
        c.publish("plan_blocked", 4L, mapOf("job_id" to "job-A"))
        val woken = scoped.get(2, TimeUnit.SECONDS)
        assertEquals(4L, woken["cursor"])
        assertEquals(listOf("plan_completed", "delivery_updated", "plan_blocked"),
            (woken["events"] as List<*>).map { (it as Map<*, *>)["type"] })
        assertEquals("job-A", ((woken["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["job_id"])

        // An ordinary timeout is a read-only snapshot of the waited job.
        val lookups = mutableListOf<String>()
        val before = c.currentCursor()
        val timedOut = events(c, """{"after":$before,"wait_s":0.05,"wait_mode":"attention","brief_state":true,"job_id":"job-A"}""", lookups)
        assertEquals(before, timedOut["cursor"])
        assertTrue((timedOut["events"] as List<*>).isEmpty())
        assertEquals("running", ((timedOut["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["status"])
        assertEquals(listOf("job-A"), lookups)
        assertEquals(before, c.currentCursor(), "a timeout publishes nothing")

        assertEquals("INVALID_PARAMS", events(c, """{"wait_mode":"attention","job_id":7}""")["error_code"])

        c.clear()
        val resync = events(c, """{"after":0,"wait_s":5,"wait_mode":"attention","brief_state":true,"job_id":"job-A"}""")
        assertEquals(true, resync["resync_required"])
        assertEquals(c.currentCursor(), resync["cursor"])
        assertEquals("job-A", ((resync["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["job_id"])
    }

    @Test
    fun `decision-required self_rescue attaches brief_state like any attention event`() {
        val c = EventCursor(1)
        c.publish("self_rescue", 1L, mapOf("job_id" to "job-A", "kind" to "retreat_hazard"))
        val routine = events(c, """{"after":0,"wait_mode":"attention","brief_state":true}""")
        assertFalse(routine.containsKey("brief_state"))
        c.publish("self_rescue", 2L, mapOf("job_id" to "job-A", "kind" to "stuck", "requires_decision" to true))
        val decision = events(c, """{"after":1,"wait_mode":"attention","brief_state":true}""")
        assertEquals("job-A", ((decision["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["job_id"])
    }

    @Test
    fun `a split submit reports the pre-submission cursor so a later wait loses nothing`() {
        cursor.publish("owner_chat", 1L, mapOf("text" to "before"))
        val result = call("""{"wait_s":0,"report_cursor":true}""") {
            cursor.publish("plan_queued", 2L, mapOf("job_id" to "mine"))
            accepted()
        }
        assertEquals(1L, result["submit_cursor"])
        assertEquals("queued", result["status"])
        assertEquals(7L, call("""{"wait_s":0,"after":7,"report_cursor":true}""")["submit_cursor"])
        val rejected = mapOf<String, Any>("ok" to false, "error_code" to "WORLD_NOT_READY")
        assertSame(rejected, call("""{"wait_s":0,"report_cursor":true}""") { rejected })
    }

    @Test
    fun `split wait continuation avoids double-counting wakeups and roundtrips while keeping direct HTTP compatibility`() {
        val c = EventCursor(1)
        c.publish("plan_completed", 1L, mapOf("job_id" to "job-A"))

        val contArgs = JsonParser.parseString(
            """{"after":0,"wait_s":0,"wait_mode":"attention","job_id":"job-A","continuation":true}"""
        ).asJsonObject
        val directArgs = JsonParser.parseString(
            """{"after":0,"wait_s":0,"wait_mode":"attention","job_id":"job-A"}"""
        ).asJsonObject

        assertTrue(ServerRuntime.isSplitWaitContinuationCall("get_events", contArgs, false))
        assertFalse(ServerRuntime.isSplitWaitContinuationCall("get_events", contArgs, true))
        assertFalse(ServerRuntime.isSplitWaitContinuationCall("get_events", directArgs, false))
        assertFalse(ServerRuntime.isSplitWaitContinuationCall("plan_submit", contArgs, false))

        val contRes = events(c, contArgs.toString())
        assertEquals(true, contRes["ok"])
        assertFalse(ServerRuntime.shouldIncrementModelWakeupForGetEvents(contArgs, contRes))
        val directRes = events(c, directArgs.toString())
        assertEquals(true, directRes["ok"])
        assertTrue(ServerRuntime.shouldIncrementModelWakeupForGetEvents(directArgs, directRes))

        // Invalid continuation shapes must not bypass roundtrip counting or dispatch validation.
        for (bad in listOf(
            """{"wait_mode":"attention","job_id":"job-A","continuation":"yes"}""",
            """{"wait_mode":"attention","continuation":true}""",
            """{"wait_mode":"immediate","job_id":"job-A","continuation":true}"""
        )) {
            val badObj = JsonParser.parseString(bad).asJsonObject
            assertFalse(ServerRuntime.isSplitWaitContinuationCall("get_events", badObj, false), bad)
            assertEquals("INVALID_PARAMS", events(c, bad)["error_code"], bad)
        }

        val metrics = ServerRuntime.buildMetricsMap(
            1.0, 2.0, 3.0, 0.0, 0L, 64.0, 8,
            1L, 4L, 2L, 1L, 100L, "plan", 10L, mapOf<String, Any>()
        )
        assertEquals(1L, metrics["model_wakeups"])
        assertEquals(4L, metrics["mcp_roundtrips"])
        assertEquals(1L, metrics["split_wait_http_calls"])
        assertEquals(5L, metrics["controller_http_requests"])
        assertEquals(6L, metrics["total_mcp_calls"])
    }

    @Test
    fun `mid-job partial delivery does not spuriously attach brief_state on non-attention polls`() {
        val c = EventCursor(1)
        c.publish("delivery_updated", 1L, mapOf("job_id" to "job-A", "received" to 1, "remaining" to 3))
        assertFalse(c.isWakeEvent("delivery_updated", mapOf("job_id" to "job-A", "received" to 1, "remaining" to 3)))
        val partialPoll = events(c, """{"after":0,"wait_mode":"immediate","brief_state":true}""")
        assertFalse(partialPoll.containsKey("brief_state"), "mid-job partial delivery must not trigger brief_state")

        // When combined with another job's settlement, brief_state selects the actual woken job, not job-A.
        c.publish("plan_completed", 2L, mapOf("job_id" to "job-B"))
        val combined = events(c, """{"after":0,"wait_mode":"immediate","brief_state":true}""")
        assertEquals("job-B", ((combined["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["job_id"])

        // Once job-A settles, a late partial delivery for job-A IS a wake event and attaches brief_state.
        c.publish("plan_completed", 3L, mapOf("job_id" to "job-A"))
        c.publish("delivery_updated", 4L, mapOf("job_id" to "job-A", "received" to 2, "remaining" to 2))
        val settled = events(c, """{"after":3,"wait_mode":"immediate","brief_state":true}""")
        assertEquals("job-A", ((settled["brief_state"] as Map<*, *>)["job"] as Map<*, *>)["job_id"])
    }
}
