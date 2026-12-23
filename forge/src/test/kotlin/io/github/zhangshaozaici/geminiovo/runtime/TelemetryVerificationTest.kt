package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class TelemetryVerificationTest {

    private val httpClient: HttpClient = HttpClient.newHttpClient()

    private fun rpcPost(
        url: String,
        token: String,
        body: String,
        sessionId: String? = null
    ): HttpResponse<String> {
        val builder = HttpRequest.newBuilder(URI.create(url))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")
            .POST(HttpRequest.BodyPublishers.ofString(body))
        if (sessionId != null) {
            builder.header("MCP-Session-Id", sessionId)
        }
        return httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString())
    }

    private fun initSession(url: String, token: String, clientName: String, id: Int): String {
        val res = rpcPost(
            url,
            token,
            """{"jsonrpc":"2.0","id":$id,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"$clientName","version":"1.1.0"}}}"""
        )
        assertEquals(200, res.statusCode())
        val sid = res.headers().firstValue("MCP-Session-Id").orElseThrow()
        val initAck = rpcPost(url, token, """{"jsonrpc":"2.0","method":"notifications/initialized"}""", sid)
        assertEquals(202, initAck.statusCode())
        return sid
    }

    private fun callToolHttp(
        url: String,
        token: String,
        sessionId: String,
        id: Int,
        name: String,
        argsJson: String = "{}"
    ): HttpResponse<String> = rpcPost(
        url,
        token,
        """{"jsonrpc":"2.0","id":$id,"method":"tools/call","params":{"name":"$name","arguments":$argsJson}}""",
        sessionId
    )

    private fun structuredContent(res: HttpResponse<String>): JsonObject =
        JsonParser.parseString(res.body()).asJsonObject
            .getAsJsonObject("result")
            .getAsJsonObject("structuredContent")

    private fun repoRoot(): Path {
        val cwd = Paths.get("").toAbsolutePath().normalize()
        return if (Files.exists(cwd.resolve("tools/telemetry-recorder.mjs"))) cwd else cwd.parent
    }

    private fun receiptToMap(view: JobReceiptView): Map<String, Any?> {
        val m = ServerRuntime::class.java.getDeclaredMethod("receiptToMap", JobReceiptView::class.java)
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        return m.invoke(null, view) as Map<String, Any?>
    }

    private fun newBoundControl(dir: Path, journal: OperationJournal, cursor: EventCursor): ActionControl {
        val homes = HomePaths(dir)
        val owners = OwnerRegistry(homes)
        owners.bind(UUID.randomUUID(), "TestOwner")
        val policy = AccessPolicy()
        return ActionControl(owners, policy, journal, ActionExecutor(policy, journal)) { type, fields ->
            cursor.publish(type, 42L, fields)
        }
    }

    private fun buildRuntimeMetrics(
        tickMedianMs: Double?,
        tickP95Ms: Double?,
        maxStallMs: Double?,
        rawStopLatencyMs: Double,
        rawStopLatencyTicks: Long,
        agentCalls: Long,
        recorderCalls: Long,
        wakeups: Long,
        lookahead: Map<String, Any> = mapOf("attempts" to 0, "hits" to 0, "invalidations" to 0, "wasted_path_expansions" to 0)
    ): Map<String, Any?> {
        val m = ServerRuntime::class.java.getDeclaredMethod(
            "buildMetricsMap",
            java.lang.Double::class.java,
            java.lang.Double::class.java,
            java.lang.Double::class.java,
            Double::class.javaPrimitiveType,
            Long::class.javaPrimitiveType,
            Double::class.javaPrimitiveType,
            Int::class.javaPrimitiveType,
            Long::class.javaPrimitiveType,
            Long::class.javaPrimitiveType,
            Long::class.javaPrimitiveType,
            Long::class.javaPrimitiveType,
            String::class.java,
            Long::class.javaPrimitiveType,
            Map::class.java
        ).apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        return m.invoke(
            null,
            tickMedianMs,
            tickP95Ms,
            maxStallMs,
            rawStopLatencyMs,
            rawStopLatencyTicks,
            128.5,
            16,
            wakeups,
            agentCalls,
            recorderCalls,
            25L,
            "plan",
            10L,
            lookahead
        ) as Map<String, Any?>
    }

    @Test
    fun `LocalMcpEndpoint separates recorder observer calls from controller calls and blocks observer writes`(@TempDir dir: Path) {
        val cursor = EventCursor()
        val agentCalls = AtomicLong(0)
        val recorderCalls = AtomicLong(0)
        val wakeups = AtomicLong(0)
        cursor.publish("plan_completed", 15L, mapOf("job_id" to "j-1"))

        val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
            override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
            override fun callTool(toolName: String, args: JsonObject): Map<String, Any?> =
                callTool(toolName, args, false)

            override fun callTool(toolName: String, args: JsonObject, observerSession: Boolean): Map<String, Any?> {
                if (observerSession) recorderCalls.incrementAndGet() else agentCalls.incrementAndGet()
                if (toolName == "get_events") {
                    val res = ServerRuntime.dispatchGetEvents(
                        cursor,
                        args,
                        { mapOf("ok" to true) },
                        { mapOf("tick" to 15L, "stopped" to false) },
                        { null }
                    )
                    val waitMode = if (args.has("wait_mode")) args.get("wait_mode").asString else "immediate"
                    if (!observerSession && waitMode == "attention" && (res["events"] as? List<*>)?.isNotEmpty() == true) {
                        wakeups.incrementAndGet()
                    }
                    return res
                }
                if (toolName == "companion_status") {
                    return mapOf(
                        "ok" to true,
                        "owner_bound" to true,
                        "companion_present" to true,
                        "stopped" to false,
                        "metrics" to buildRuntimeMetrics(
                            tickMedianMs = null,
                            tickP95Ms = null,
                            maxStallMs = null,
                            rawStopLatencyMs = 0.0,
                            rawStopLatencyTicks = 0L,
                            agentCalls = agentCalls.get(),
                            recorderCalls = recorderCalls.get(),
                            wakeups = wakeups.get()
                        )
                    )
                }
                return mapOf("ok" to true, "tool" to toolName)
            }
        }

        val prevPort = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dispatcher, "0.1.1", HomePaths(dir))
        try {
            ep.start()
            assertTrue(LocalMcpEndpoint.isObserverClientName("geminiovo-telemetry-recorder"))
            assertFalse(LocalMcpEndpoint.isObserverClientName("agent-host"))

            val recSid = initSession(ep.url, ep.token, "geminiovo-telemetry-recorder", 1)
            val agentSid = initSession(ep.url, ep.token, "agent-host", 2)
            assertTrue(ep.isObserverSession(recSid))
            assertFalse(ep.isObserverSession(agentSid))

            // Recorder polling get_events(wait_mode=attention) must NOT bump agentCalls or wakeups
            val recEvents = callToolHttp(
                ep.url, ep.token, recSid, 3, "get_events",
                """{"after":0,"wait_s":0,"wait_mode":"attention","brief_state":true}"""
            )
            assertEquals(200, recEvents.statusCode())
            assertEquals(1L, recorderCalls.get())
            assertEquals(0L, agentCalls.get())
            assertEquals(0L, wakeups.get())

            // Recorder cannot invoke mutating tools or emergency stop
            val forbiddenWrite = callToolHttp(
                ep.url, ep.token, recSid, 4, "plan_submit",
                """{"request_id":"bad","steps":[]}"""
            )
            assertEquals(403, forbiddenWrite.statusCode())
            assertEquals("OBSERVER_READ_ONLY", structuredContent(forbiddenWrite).get("error_code").asString)

            val forbiddenStop = callToolHttp(ep.url, ep.token, recSid, 5, "stop", """{"reason":"bad"}""")
            assertEquals(403, forbiddenStop.statusCode())
            assertEquals("OBSERVER_READ_ONLY", structuredContent(forbiddenStop).get("error_code").asString)

            // Rejected 403 calls must not increment either counter
            assertEquals(1L, ep.observerToolCalls)
            assertEquals(0L, ep.controllerToolCalls)

            // Controller call increments only controller/agent counter and wakes on attention event
            val agentEvents = callToolHttp(
                ep.url, ep.token, agentSid, 6, "get_events",
                """{"after":0,"wait_s":0,"wait_mode":"attention","brief_state":true}"""
            )
            assertEquals(200, agentEvents.statusCode())
            assertEquals(1L, recorderCalls.get())
            assertEquals(1L, agentCalls.get())
            assertEquals(1L, wakeups.get())

            val statusRes = callToolHttp(ep.url, ep.token, recSid, 7, "companion_status", """{"include_metrics":true}""")
            assertEquals(200, statusRes.statusCode())
            val metrics = structuredContent(statusRes).getAsJsonObject("metrics")
            assertEquals(1L, metrics.get("mcp_roundtrips").asLong)
            assertEquals(2L, metrics.get("recorder_mcp_calls").asLong)
            assertEquals(3L, metrics.get("total_mcp_calls").asLong)
            assertEquals(1L, metrics.get("model_wakeups").asLong)
            assertTrue(metrics.get("tick_median_ms").isJsonNull, "No tick samples must serialize as null, not 0")
            assertTrue(metrics.get("stop_latency_ms").isJsonNull, "No stop sample must serialize as null, not 0")
            assertEquals("unmeasured", metrics.get("token_input").asString)
            assertEquals("unmeasured", metrics.get("token_output").asString)
            assertEquals("unmeasured", metrics.get("cache_read_tokens").asString)
            assertEquals("unmeasured", metrics.get("host_cost_usd").asString)
            assertEquals(2L, ep.observerToolCalls)
            assertEquals(1L, ep.controllerToolCalls)
        } finally {
            ep.stop()
            if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
        }
    }

    @Test
    fun `telemetry recorder consumes real LocalMcpEndpoint receipts late delivery stop latency and A-B separation`(@TempDir dir: Path) {
        val jobId = "job-real-1"
        val deliveryEntity = UUID.randomUUID()
        var receiptVersion: Long
        val harvestSummary = mapOf(
            "matched" to 5,
            "confirmed" to 4,
            "skipped" to 1,
            "remaining" to 0,
            "failed" to 0,
            "stop_reason" to "completed",
            "truncated" to false
        )

        fun runScenario(withRecorder: Boolean): Map<String, Any?> {
            val outDir = dir.resolve(if (withRecorder) "rec-on" else "rec-off")
            val homeDir = dir.resolve(if (withRecorder) "home-on" else "home-off")
            Files.createDirectories(outDir)
            Files.createDirectories(homeDir)

            val scCursor = EventCursor()
            val scJournal = OperationJournal()
            val scControl = newBoundControl(homeDir, scJournal, scCursor)
            scJournal.beginDeliveryOp(jobId, "deliver-step", "minecraft:oak_log", 4, 4, deliveryEntity, 10L)
            scJournal.onOwnerPickedUpDelivery(deliveryEntity, "minecraft:oak_log", 1, 18L)
            receiptVersion = 1L

            val agentCalls = AtomicLong(0)
            val recorderCalls = AtomicLong(0)
            val wakeups = AtomicLong(0)
            val stopIssued = AtomicInteger(0)
            val queries = AtomicInteger(0)

            val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
                override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
                override fun callTool(toolName: String, args: JsonObject): Map<String, Any?> =
                    callTool(toolName, args, false)

                override fun callTool(toolName: String, args: JsonObject, observerSession: Boolean): Map<String, Any?> {
                    if (observerSession) recorderCalls.incrementAndGet() else agentCalls.incrementAndGet()
                    return when (toolName) {
                        "get_events" -> {
                            val res = ServerRuntime.dispatchGetEvents(
                                scCursor,
                                args,
                                { mapOf("ok" to true) },
                                { mapOf("tick" to 42L, "stopped" to scControl.isStopped, "plan_rev" to 2, "receipt_version" to receiptVersion) },
                                { null }
                            )
                            val waitMode = if (args.has("wait_mode")) args.get("wait_mode").asString else "immediate"
                            if (!observerSession && waitMode == "attention" && (res["events"] as? List<*>)?.isNotEmpty() == true) {
                                wakeups.incrementAndGet()
                            }
                            res
                        }
                        "plan_query" -> {
                            val q = queries.incrementAndGet()
                            val currentReceipt = scJournal.buildJobReceipt(jobId)
                            val delivered = currentReceipt.deliveredCount()
                            linkedMapOf<String, Any?>(
                                "ok" to true,
                                "job_id" to jobId,
                                "request_id" to "req-1",
                                "world_id" to "w-1",
                                "plan_rev" to 2,
                                "status" to if (q >= 1) "completed" else "running",
                                "pause_reason" to null,
                                "captured_at_tick" to (20L + q),
                                "receipt_version" to receiptVersion,
                                "completed_steps" to 2,
                                "total_steps" to 2,
                                "delivery" to mapOf(
                                    "target" to 4,
                                    "received" to delivered,
                                    "remaining" to maxOf(0, 4 - delivered),
                                    "pending" to currentReceipt.pendingUnknownCount()
                                ),
                                "harvest" to harvestSummary,
                                "receipt" to receiptToMap(currentReceipt),
                                "decision_trace" to mapOf("kotlin_decision_count" to 3),
                                "metrics" to mapOf("task_duration_ms" to 120L)
                            )
                        }
                        "companion_status" -> mapOf(
                            "ok" to true,
                            "owner_bound" to true,
                            "companion_present" to true,
                            "stopped" to scControl.isStopped,
                            "metrics" to buildRuntimeMetrics(
                                tickMedianMs = 0.0,
                                tickP95Ms = 1.25,
                                maxStallMs = 2.5,
                                rawStopLatencyMs = scControl.lastStopLatencyMs,
                                rawStopLatencyTicks = scControl.lastStopLatencyTicks,
                                agentCalls = agentCalls.get(),
                                recorderCalls = recorderCalls.get(),
                                wakeups = wakeups.get(),
                                lookahead = mapOf("attempts" to 4, "hits" to 0, "invalidations" to 0, "wasted_path_expansions" to 0)
                            )
                        )
                        "stop" -> {
                            stopIssued.incrementAndGet()
                            val outcome = scControl.triggerStop("owner_test", 30L, null)
                            mapOf("ok" to true, "stopped" to outcome.stopped(), "stop_latency_ms" to outcome.stopLatencyMs())
                        }
                        else -> mapOf("ok" to true)
                    }
                }
            }

            val prevPort = System.getProperty("geminiovo.mcp.port")
            System.setProperty("geminiovo.mcp.port", "0")
            val ep = LocalMcpEndpoint(dispatcher, "0.1.1", HomePaths(homeDir))
            var proc: Process? = null
            try {
                ep.start()
                val epFile = homeDir.resolve("runtime-endpoint.json")
                Files.writeString(
                    epFile,
                    """{"url":"${ep.url}","token":"${ep.token}","instance_id":"inst-ab","world_id":"world-ab","mod_version":"0.1.1","forge_version":"47.4.0","kotlin_version":"1.9.25"}"""
                )
                if (withRecorder) {
                    proc = ProcessBuilder(
                        "node",
                        repoRoot().resolve("tools/telemetry-recorder.mjs").toString(),
                        "--quiet",
                        "--out", outDir.toString(),
                        "--interval", "500",
                        "--watch",
                        "--wait-timeout", "3"
                    ).apply {
                        environment()["GEMINI_OVO_FORGE_HOME"] = homeDir.toString()
                    }.start()
                    val recLog = outDir.resolve("recorder.log")
                    val deadline = System.currentTimeMillis() + 8000L
                    while (System.currentTimeMillis() < deadline) {
                        if (Files.exists(recLog) && Files.readString(recLog).contains("first_sample")) break
                        Thread.sleep(50L)
                    }
                    assertTrue(Files.exists(recLog) && Files.readString(recLog).contains("first_sample"))
                }

                // Exact same controller workload for both ON and OFF
                val agentSid = initSession(ep.url, ep.token, "agent-host", 10)
                scCursor.publish("plan_completed", 20L, mapOf("job_id" to jobId, "plan_rev" to 2, "receipt_version" to 1))
                val ev1 = callToolHttp(ep.url, ep.token, agentSid, 11, "get_events", """{"after":0,"wait_s":0,"wait_mode":"attention"}""")
                assertEquals(200, ev1.statusCode())

                if (withRecorder) {
                    val q1Deadline = System.currentTimeMillis() + 8000L
                    while (System.currentTimeMillis() < q1Deadline && queries.get() < 1) {
                        Thread.sleep(50L)
                    }
                    assertTrue(queries.get() >= 1, "Recorder must fetch initial completed receipt before late delivery")
                }

                // Late delivery arrives AFTER terminal completion and updates the SAME job
                scJournal.onOwnerPickedUpDelivery(deliveryEntity, "minecraft:oak_log", 2, 24L)
                receiptVersion = 2L
                scCursor.publish("delivery_updated", 24L, mapOf("job_id" to jobId, "target" to 4, "received" to 3, "remaining" to 1, "pending" to 1))
                scCursor.publish("late_evidence", 25L, mapOf("job_id" to jobId, "receipt_version" to 2))

                // Stop produces a real stop_latency_ms >= 0.01
                val stopRes = callToolHttp(ep.url, ep.token, agentSid, 12, "stop", """{"reason":"verify_latency"}""")
                assertEquals(200, stopRes.statusCode())

                if (withRecorder) {
                    val deadline = System.currentTimeMillis() + 8000L
                    while (System.currentTimeMillis() < deadline && queries.get() < 2) {
                        Thread.sleep(50L)
                    }
                    assertTrue(queries.get() >= 2, "Recorder must re-query job after late delivery / stop")
                    Files.deleteIfExists(epFile)
                    assertTrue(proc!!.waitFor(8, TimeUnit.SECONDS))
                    assertEquals(0, proc.exitValue())
                }

                val summaryJson = if (withRecorder) {
                    val summaryFile = Files.list(outDir).use { s -> s.filter { it.toString().endsWith(".summary.json") }.findFirst().orElseThrow() }
                    JsonParser.parseString(Files.readString(summaryFile)).asJsonObject
                } else {
                    null
                }
                val ndjsonLines = if (withRecorder) {
                    val ndFile = outDir.resolve(summaryJson!!.get("ndjson_file").asString)
                    Files.readAllLines(ndFile).map { JsonParser.parseString(it).asJsonObject }
                } else {
                    emptyList()
                }
                return mapOf(
                    "agentCalls" to agentCalls.get(),
                    "recorderCalls" to recorderCalls.get(),
                    "wakeups" to wakeups.get(),
                    "summary" to summaryJson,
                    "ndjson" to ndjsonLines,
                    "stopIssued" to stopIssued.get()
                )
            } finally {
                if (proc != null && proc.isAlive) proc.destroyForcibly()
                ep.stop()
                if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
            }
        }

        val off = runScenario(withRecorder = false)
        val on = runScenario(withRecorder = true)

        // A/B invariant: recorder does NOT alter agent roundtrips or model wakeups
        assertEquals(off["agentCalls"], on["agentCalls"])
        assertEquals(2L, on["agentCalls"])
        assertEquals(off["wakeups"], on["wakeups"])
        assertEquals(1L, on["wakeups"])
        assertEquals(0L, off["recorderCalls"])
        assertTrue((on["recorderCalls"] as Long) > 0L)

        val summary = on["summary"] as JsonObject
        assertEquals("server_separated", summary.get("mcp_roundtrip_source").asString)
        assertEquals(2L, summary.get("agent_mcp_roundtrips").asLong)
        assertEquals(on["recorderCalls"], summary.get("recorder_mcp_calls_server").asLong)
        assertEquals(1L, summary.get("model_wakeups").asLong)
        assertEquals(1, summary.get("jobs_recorded").asInt)
        assertEquals(3, summary.get("total_delivered").asInt, "Late delivery must update the same job to delivered=3")
        assertEquals(0.0, summary.getAsJsonObject("tick_ms_summary").get("median_avg").asDouble, "Valid 0.0 tick median must remain 0.0")
        assertEquals(0.0, summary.get("lookahead_hit_rate").asDouble, "0 hits out of 4 attempts must be numeric 0.0, not null")
        assertTrue(summary.get("max_stop_latency_ms").asDouble >= 0.01)
        assertEquals("unmeasured", summary.get("token_input").asString)
        assertEquals("unmeasured", summary.get("token_output").asString)
        assertEquals("unmeasured", summary.get("cache_read_tokens").asString)
        assertEquals("unmeasured", summary.get("host_cost_usd").asString)

        @Suppress("UNCHECKED_CAST")
        val ndjson = on["ndjson"] as List<JsonObject>
        val receipts = ndjson.filter { it.get("kind").asString == "job_receipt" }
        assertTrue(receipts.size >= 2)
        val lastReceipt = receipts.last()
        assertEquals(2, lastReceipt.get("plan_rev").asInt)
        assertEquals(2, lastReceipt.get("receipt_version").asInt)
        assertEquals(4, lastReceipt.getAsJsonObject("harvest_summary").get("confirmed").asInt)
        val ops = lastReceipt.getAsJsonObject("receipt").getAsJsonArray("operations")
        assertEquals(1, ops.size())
        val firstOp = ops[0].asJsonObject
        assertEquals(10L, firstOp.get("issued_at_tick").asLong)
        assertEquals(24L, firstOp.get("settled_at_tick").asLong)
        assertEquals(3, firstOp.get("delivered_count").asInt)
        assertEquals(1, firstOp.get("pending_unknown_count").asInt)
        assertFalse(firstOp.get("late_evidence_applied").asBoolean)
        assertEquals(3, lastReceipt.getAsJsonObject("delivery").get("received").asInt)
    }
}
