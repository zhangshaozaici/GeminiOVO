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
}
