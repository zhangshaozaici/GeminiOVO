package io.github.zhangshaozaici.geminiovo

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.TaskMetricsView
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class McpTransportTest {
    private fun dummyDispatcher(): LocalMcpEndpoint.ToolDispatcher = object : LocalMcpEndpoint.ToolDispatcher {
        override fun listToolDefinitions(): List<Map<String, Any>> = listOf(
            mapOf("name" to "companion_status", "description" to "status", "inputSchema" to mapOf("type" to "object")),
            mapOf("name" to "say", "description" to "say", "inputSchema" to mapOf("type" to "object"))
        )

        override fun callTool(toolName: String, args: JsonObject): Map<String, Any> =
            mapOf("ok" to true, "tool" to toolName)
    }

    private data class HttpResp(val status: Int, val headers: Map<String, List<String>>, val body: String)

    private fun httpReq(
        method: String,
        url: String,
        headers: Map<String, String> = emptyMap(),
        body: String? = null
    ): HttpResp {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.instanceFollowRedirects = false
        for ((k, v) in headers) {
            conn.setRequestProperty(k, v)
        }
        if (body != null) {
            conn.doOutput = true
            OutputStreamWriter(conn.outputStream, StandardCharsets.UTF_8).use { it.write(body) }
        }
        val status = conn.responseCode
        val stream = if (status >= 400) conn.errorStream else conn.inputStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() } ?: ""
        val hdrs = conn.headerFields.filterKeys { it != null }
        conn.disconnect()
        return HttpResp(status, hdrs, text)
    }

    private fun rawTcpHttpRequest(port: Int, rawRequest: String): Pair<Int, String> {
        java.net.Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 5000
            sock.getOutputStream().write(rawRequest.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().flush()
            sock.shutdownOutput()
            val rawResp = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8).readText()
            val statusLine = rawResp.lineSequence().firstOrNull() ?: ""
            val code = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: -1
            return code to rawResp
        }
    }

    private fun headerFirst(resp: HttpResp, name: String): String? =
        resp.headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value?.firstOrNull()

    private fun sha256Base64Url(verifier: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(StandardCharsets.US_ASCII))
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
    }

    @Test
    fun `persistent mcp token survives restart and rotateToken invalidates old token`(@TempDir tempDir: Path) {
        val prevProp = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        try {
            val homes = HomePaths(tempDir)
            val ep1 = LocalMcpEndpoint(dummyDispatcher(), null, false, "0.1.0", homes)
            val t1 = ep1.token
            assertTrue(t1.length >= 32)
            assertTrue(Files.exists(homes.tokenFile()))
            assertEquals(t1, Files.readString(homes.tokenFile(), StandardCharsets.UTF_8).trim())

            val ep2 = LocalMcpEndpoint(dummyDispatcher(), null, false, "0.1.0", homes)
            assertEquals(t1, ep2.token)

            ep2.start()
            try {
                val port = ep2.port
                val rotated = ep2.rotateToken()
                assertNotEquals(t1, rotated)
                assertEquals(rotated, Files.readString(homes.tokenFile(), StandardCharsets.UTF_8).trim())

                val pingBody = """{"jsonrpc":"2.0","id":1,"method":"ping"}"""
                val oldBearer = httpReq(
                    "POST",
                    "http://127.0.0.1:$port/mcp",
                    mapOf("Authorization" to "Bearer $t1", "Content-Type" to "application/json"),
                    pingBody
                )
                assertEquals(401, oldBearer.status)

                val oldPair = httpReq(
                    "POST",
                    "http://127.0.0.1:$port/mcp/$t1",
                    mapOf("Content-Type" to "application/json"),
                    pingBody
                )
                assertEquals(401, oldPair.status)

                val newPair = httpReq(
                    "POST",
                    "http://127.0.0.1:$port/mcp/$rotated",
                    mapOf("Content-Type" to "application/json"),
                    pingBody
                )
                assertEquals(200, newPair.status)
            } finally {
                ep2.stop()
            }
        } finally {
            if (prevProp == null) System.clearProperty("geminiovo.mcp.port")
            else System.setProperty("geminiovo.mcp.port", prevProp)
        }
    }

    @Test
    fun `mcp bearer capability url notifications and single controller work across endpoints`(@TempDir tempDir: Path) {
        val prevProp = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dummyDispatcher(), null, false, "0.1.0", HomePaths(tempDir))
        ep.start()
        try {
            val port = ep.port
            val base = "http://127.0.0.1:$port"
            val initBody = """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}"""

            // /mcp without Authorization -> 401 + WWW-Authenticate
            val noAuth = httpReq("POST", "$base/mcp", mapOf("Content-Type" to "application/json"), initBody)
            assertEquals(401, noAuth.status)
            val wwwAuth = headerFirst(noAuth, "WWW-Authenticate")
            assertNotNull(wwwAuth)
            assertTrue(wwwAuth!!.contains("/.well-known/oauth-protected-resource"))

            // /mcp wrong Bearer -> 401
            val wrongBearer = httpReq(
                "POST",
                "$base/mcp",
                mapOf("Authorization" to "Bearer wrong", "Content-Type" to "application/json"),
                initBody
            )
            assertEquals(401, wrongBearer.status)

            // /mcp/<wrong> -> 401; /mcp/a/b -> 404
            val wrongPathToken = httpReq("POST", "$base/mcp/wrongtoken", mapOf("Content-Type" to "application/json"), initBody)
            assertEquals(401, wrongPathToken.status)
            val nestedPath = httpReq("POST", "$base/mcp/a/b", mapOf("Content-Type" to "application/json"), initBody)
            assertEquals(404, nestedPath.status)

            // Non-loopback Host and Origin on /mcp/<token> -> 403
            val (badHostCode, _) = rawTcpHttpRequest(
                port,
                "POST /mcp/${ep.token} HTTP/1.1\r\nHost: evil.example:$port\r\nContent-Type: application/json\r\nContent-Length: ${initBody.length}\r\n\r\n$initBody"
            )
            assertEquals(403, badHostCode)
            val (badOriginCode, _) = rawTcpHttpRequest(
                port,
                "POST /mcp/${ep.token} HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: ${initBody.length}\r\n\r\n$initBody"
            )
            assertEquals(403, badOriginCode)

            // Valid /mcp/<token> initialize + tools/list + notifications/cancelled -> 202
            val pairInit = httpReq("POST", ep.pairUrl, mapOf("Content-Type" to "application/json"), initBody)
            assertEquals(200, pairInit.status)
            val sidA = headerFirst(pairInit, "MCP-Session-Id")
            assertNotNull(sidA)

            val listRes = httpReq(
                "POST",
                ep.pairUrl,
                mapOf("Content-Type" to "application/json", "MCP-Session-Id" to sidA!!),
                """{"jsonrpc":"2.0","id":2,"method":"tools/list"}"""
            )
            assertEquals(200, listRes.status)
            assertTrue(listRes.body.contains("companion_status"))

            val notifRes = httpReq(
                "POST",
                "$base/mcp",
                mapOf("Authorization" to "Bearer ${ep.token}", "Content-Type" to "application/json"),
                """{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"1"}}"""
            )
            assertEquals(202, notifRes.status)

            // Initialize Session B on /mcp and verify 409 CONTROLLER_CONFLICT on writable tool across endpoints
            val initB = httpReq(
                "POST",
                "$base/mcp",
                mapOf("Authorization" to "Bearer ${ep.token}", "Content-Type" to "application/json"),
                initBody
            )
            assertEquals(200, initB.status)
            val sidB = headerFirst(initB, "MCP-Session-Id")!!

            val writeB = httpReq(
                "POST",
                "$base/mcp",
                mapOf(
                    "Authorization" to "Bearer ${ep.token}",
                    "MCP-Session-Id" to sidB,
                    "Content-Type" to "application/json"
                ),
                """{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"say","arguments":{"text":"hi"}}}"""
            )
            assertEquals(409, writeB.status)
            assertTrue(writeB.body.contains("CONTROLLER_CONFLICT"))

            // Helper formatting check
            val cfg = JsonParser.parseString(ep.mcpConfigJson).asJsonObject
            assertEquals("$base/mcp", cfg.getAsJsonObject("mcpServers").getAsJsonObject("geminiovo").get("url").asString)
        } finally {
            ep.stop()
            if (prevProp == null) System.clearProperty("geminiovo.mcp.port")
            else System.setProperty("geminiovo.mcp.port", prevProp)
        }
    }

    @Test
    fun `oauth 2_1 loopback flow enforces pkce s256 loopback redirects and single use codes`(@TempDir tempDir: Path) {
        val prevProp = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dummyDispatcher(), null, false, "0.1.0", HomePaths(tempDir))
        ep.start()
        try {
            val base = "http://127.0.0.1:${ep.port}"

            // 1. Discovery endpoints
            val prm = httpReq("GET", "$base/.well-known/oauth-protected-resource")
            assertEquals(200, prm.status)
            val prmJson = JsonParser.parseString(prm.body).asJsonObject
            assertEquals("$base/mcp", prmJson.get("resource").asString)
            assertEquals(base, prmJson.getAsJsonArray("authorization_servers")[0].asString)

            val prmMcp = httpReq("GET", "$base/.well-known/oauth-protected-resource/mcp")
            assertEquals(200, prmMcp.status)

            val asMeta = httpReq("GET", "$base/.well-known/oauth-authorization-server")
            assertEquals(200, asMeta.status)
            val asJson = JsonParser.parseString(asMeta.body).asJsonObject
            assertEquals("$base/oauth/authorize", asJson.get("authorization_endpoint").asString)
            assertEquals("$base/oauth/token", asJson.get("token_endpoint").asString)
            assertEquals("$base/oauth/register", asJson.get("registration_endpoint").asString)

            // 2. Dynamic client registration: reject external redirect_uri (400), accept loopback (201)
            val badReg = httpReq(
                "POST",
                "$base/oauth/register",
                mapOf("Content-Type" to "application/json"),
                """{"client_name":"Evil","redirect_uris":["https://evil.example/cb"]}"""
            )
            assertEquals(400, badReg.status)

            val loopbackCb = "http://127.0.0.1:49999/callback"
            val goodReg = httpReq(
                "POST",
                "$base/oauth/register",
                mapOf("Content-Type" to "application/json"),
                """{"client_name":"TestClient","redirect_uris":["$loopbackCb"]}"""
            )
            assertEquals(201, goodReg.status)
            val clientId = JsonParser.parseString(goodReg.body).asJsonObject.get("client_id").asString

            // Unregistered redirect_uri at /oauth/authorize -> 400 (never 302)
            val badAuthReq = httpReq(
                "GET",
                "$base/oauth/authorize?response_type=code&client_id=$clientId&redirect_uri="
                    + URLEncoder.encode("http://127.0.0.1:49999/other", StandardCharsets.UTF_8)
                    + "&code_challenge=abc&code_challenge_method=S256"
            )
            assertEquals(400, badAuthReq.status)

            // 3. Helper to run GET + POST /oauth/authorize
            fun authorizeCode(verifier: String, state: String): String {
                val challenge = sha256Base64Url(verifier)
                val authGet = httpReq(
                    "GET",
                    "$base/oauth/authorize?response_type=code&client_id="
                        + URLEncoder.encode(clientId, StandardCharsets.UTF_8)
                        + "&redirect_uri=" + URLEncoder.encode(loopbackCb, StandardCharsets.UTF_8)
                        + "&code_challenge=" + URLEncoder.encode(challenge, StandardCharsets.UTF_8)
                        + "&code_challenge_method=S256&state=" + URLEncoder.encode(state, StandardCharsets.UTF_8)
                )
                assertEquals(200, authGet.status)
                assertTrue(authGet.body.contains("TestClient"))
                val csrfMatch = Regex("""name="csrf"\s+value="([^"]+)"""").find(authGet.body)
                assertNotNull(csrfMatch)
                val csrf = csrfMatch!!.groupValues[1]

                val postBody = "csrf=${URLEncoder.encode(csrf, StandardCharsets.UTF_8)}&decision=allow"
                val authPost = httpReq(
                    "POST",
                    "$base/oauth/authorize",
                    mapOf("Content-Type" to "application/x-www-form-urlencoded"),
                    postBody
                )
                assertEquals(302, authPost.status)
                val loc = headerFirst(authPost, "Location")!!
                assertTrue(loc.startsWith("$loopbackCb?"))

                // CSRF replay must fail with 403
                val replayCsrf = httpReq(
                    "POST",
                    "$base/oauth/authorize",
                    mapOf("Content-Type" to "application/x-www-form-urlencoded"),
                    postBody
                )
                assertEquals(403, replayCsrf.status)

                val query = URI.create(loc).rawQuery
                val params = query.split("&").associate {
                    val idx = it.indexOf('=')
                    URLDecoder.decode(it.substring(0, idx), StandardCharsets.UTF_8) to
                        URLDecoder.decode(it.substring(idx + 1), StandardCharsets.UTF_8)
                }
                assertEquals(state, params["state"])
                return params["code"]!!
            }

            // 4. Wrong PKCE verifier rejected (400)
            val verifier1 = "verifier-secret-one-abcdefghijklmnopqrstuvwxyz-123456"
            val code1 = authorizeCode(verifier1, "s1")
            val badToken = httpReq(
                "POST",
                "$base/oauth/token",
                mapOf("Content-Type" to "application/x-www-form-urlencoded"),
                "grant_type=authorization_code&code=$code1&redirect_uri="
                    + URLEncoder.encode(loopbackCb, StandardCharsets.UTF_8)
                    + "&client_id=$clientId&code_verifier=wrong-verifier"
            )
            assertEquals(400, badToken.status)
            assertTrue(badToken.body.contains("invalid_grant"))

            // 5. Valid S256 verifier succeeds (200) and returns persistent token, then code replay fails (400)
            val verifier2 = "verifier-secret-two-abcdefghijklmnopqrstuvwxyz-789012"
            val code2 = authorizeCode(verifier2, "s2")
            val encodedCb = URLEncoder.encode(loopbackCb, StandardCharsets.UTF_8)
            val tokenBody = "grant_type=authorization_code&code=$code2&redirect_uri=$encodedCb&client_id=$clientId&code_verifier=$verifier2"
            val goodToken = httpReq(
                "POST",
                "$base/oauth/token",
                mapOf("Content-Type" to "application/x-www-form-urlencoded"),
                tokenBody
            )
            assertEquals(200, goodToken.status)
            val tokJson = JsonParser.parseString(goodToken.body).asJsonObject
            assertEquals(ep.token, tokJson.get("access_token").asString)
            assertEquals("Bearer", tokJson.get("token_type").asString)

            val replayCode = httpReq(
                "POST",
                "$base/oauth/token",
                mapOf("Content-Type" to "application/x-www-form-urlencoded"),
                tokenBody
            )
            assertEquals(400, replayCode.status)
            assertTrue(replayCode.body.contains("invalid_grant"))

            // 6. Access token works on /mcp
            val mcpPing = httpReq(
                "POST",
                "$base/mcp",
                mapOf(
                    "Authorization" to "Bearer ${tokJson.get("access_token").asString}",
                    "Content-Type" to "application/json"
                ),
                """{"jsonrpc":"2.0","id":9,"method":"ping"}"""
            )
            assertEquals(200, mcpPing.status)
        } finally {
            ep.stop()
            if (prevProp == null) System.clearProperty("geminiovo.mcp.port")
            else System.setProperty("geminiovo.mcp.port", prevProp)
        }
    }

    @Test
    fun `concurrent blocking get_events cannot starve control requests on 4-thread pool`(@TempDir tempDir: Path) {
        val prevProp = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val cursor = EventCursor()
        val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
            override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
            override fun callTool(toolName: String, args: JsonObject): Map<String, Any> {
                if (toolName == "get_events") {
                    val after = if (args.has("after")) args.get("after").asLong else 0L
                    val waitS = if (args.has("wait_s")) args.get("wait_s").asDouble else 0.0
                    val mode = if (args.has("wait_mode")) args.get("wait_mode").asString else "immediate"
                    val res = cursor.poll(after, waitS, mode)
                    val out = linkedMapOf<String, Any>(
                        "ok" to true,
                        "cursor" to res.cursor,
                        "events" to res.events,
                        "resync_required" to res.resyncRequired,
                        "earliest_seq" to res.earliestSeq,
                        "long_poll_busy" to res.longPollBusy
                    )
                    if (res.retryAfterMs > 0L) {
                        out["retry_after_ms"] = res.retryAfterMs
                    }
                    return out
                }
                return mapOf("ok" to true, "tool" to toolName)
            }
        }
        val ep = LocalMcpEndpoint(dispatcher, null, false, "0.1.0", HomePaths(tempDir))
        ep.start()
        val clients = Executors.newFixedThreadPool(6)
        try {
            val base = "http://127.0.0.1:${ep.port}"
            val headers = mapOf("Authorization" to "Bearer ${ep.token}", "Content-Type" to "application/json")
            val started = CountDownLatch(2)
            val pollFutures = (1..4).map { idx ->
                clients.submit<JsonObject> {
                    if (idx <= 2) started.countDown()
                    val resp = httpReq(
                        "POST",
                        "$base/mcp",
                        headers,
                        """{"jsonrpc":"2.0","id":$idx,"method":"tools/call","params":{"name":"get_events","arguments":{"after":0,"wait_s":0.35,"wait_mode":"immediate"}}}"""
                    )
                    assertEquals(200, resp.status)
                    JsonParser.parseString(resp.body).asJsonObject
                        .getAsJsonObject("result")
                        .getAsJsonObject("structuredContent")
                }
            }
            assertTrue(started.await(2, TimeUnit.SECONDS))
            Thread.sleep(60)

            val controlTools = listOf("say", "plan_query", "stop", "say", "plan_query")
            val latenciesMs = controlTools.mapIndexed { i, tool ->
                val t0 = System.nanoTime()
                val resp = httpReq(
                    "POST",
                    "$base/mcp",
                    headers,
                    """{"jsonrpc":"2.0","id":${100 + i},"method":"tools/call","params":{"name":"$tool","arguments":{"text":"hi"}}}"""
                )
                val dt = (System.nanoTime() - t0) / 1_000_000.0
                assertEquals(200, resp.status)
                dt
            }.sorted()

            val median = latenciesMs[latenciesMs.size / 2]
            val max = latenciesMs.last()
            assertTrue(median < 50.0, "Control request median too slow under blocking polls: median=${median}ms, all=$latenciesMs")
            assertTrue(max < 200.0, "Control request starved under blocking polls: max=${max}ms, all=$latenciesMs")

            val results = pollFutures.map { it.get(5, TimeUnit.SECONDS) }
            val busyCount = results.count { it.has("long_poll_busy") && it.get("long_poll_busy").asBoolean }
            assertEquals(2, busyCount, "Expected 2 of 4 concurrent blocking polls to return long_poll_busy immediately; got $results")
            results.filter { it.has("long_poll_busy") && it.get("long_poll_busy").asBoolean }.forEach {
                assertEquals(0, it.getAsJsonArray("events").size())
                assertTrue(it.has("retry_after_ms") && it.get("retry_after_ms").asLong > 0L)
            }
        } finally {
            clients.shutdownNow()
            ep.stop()
            if (prevProp == null) System.clearProperty("geminiovo.mcp.port")
            else System.setProperty("geminiovo.mcp.port", prevProp)
        }
    }

    @Test
    fun `event cursor overflow from cursor 0 sets resync_required with earliest retained seq and preserves events when busy`() {
        val cursor = EventCursor()
        for (i in 1..512) {
            cursor.publish("self_rescue", i.toLong(), mapOf("job_id" to "j1", "step" to i))
        }
        val exactFill = cursor.poll(0L, 0.0, "immediate")
        assertFalse(exactFill.resyncRequired)
        assertEquals(512, exactFill.events.size)
        assertEquals(1L, exactFill.earliestSeq)
        assertEquals(512L, exactFill.cursor)

        for (i in 513..520) {
            cursor.publish("self_rescue", i.toLong(), mapOf("job_id" to "j1", "step" to i))
        }
        val overflowFromZero = cursor.poll(0L, 0.0, "immediate")
        assertTrue(overflowFromZero.resyncRequired)
        assertEquals(512, overflowFromZero.events.size)
        assertEquals(9L, overflowFromZero.earliestSeq)
        assertEquals(9L, (overflowFromZero.events.first()["seq"] as Number).toLong())
        assertEquals(520L, overflowFromZero.cursor)

        val overflowFrom7 = cursor.poll(7L, 0.0, "immediate")
        assertTrue(overflowFrom7.resyncRequired)
        assertEquals(9L, overflowFrom7.earliestSeq)

        val exactBoundary = cursor.poll(8L, 0.0, "immediate")
        assertFalse(exactBoundary.resyncRequired)
        assertEquals(512, exactBoundary.events.size)
        assertEquals(520L, exactBoundary.cursor)

        // Attention mode with gap must return immediately without waiting
        val t0 = System.nanoTime()
        val attentionGap = cursor.poll(0L, 2.0, "attention")
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000.0
        assertTrue(attentionGap.resyncRequired)
        assertTrue(elapsedMs < 200.0, "resync_required poll must not block: ${elapsedMs}ms")

        // Stale cursor ahead of current instance resets to current cursor with resync_required
        val stale = cursor.poll(999L, 0.0, "immediate")
        assertTrue(stale.resyncRequired)
        assertEquals(0, stale.events.size)
        assertEquals(520L, stale.cursor)

        // Busy backoff retains valid caller cursor so undelivered routine events are never skipped
        val fresh = EventCursor()
        for (i in 1..5) {
            fresh.publish("self_rescue", i.toLong(), mapOf("job_id" to "j1", "step" to i))
        }
        val busy = fresh.busyResult(2L)
        assertTrue(busy.longPollBusy)
        assertFalse(busy.resyncRequired)
        assertEquals(2L, busy.cursor)
        assertTrue(busy.events.isEmpty())
        assertEquals(EventCursor.DEFAULT_RETRY_AFTER_MS, busy.retryAfterMs)
    }

    @Test
    fun `event cursor summary mode coalesces routine progress per job while preserving critical and unknown events`() {
        val cursor = EventCursor()
        cursor.publish("self_rescue", 1L, mapOf("job_id" to "j1", "done" to 1))
        cursor.publish("owner_chat", 2L, mapOf("text" to "hi"))
        cursor.publish("self_rescue", 3L, mapOf("job_id" to "j1", "effects" to "unknown"))
        cursor.publish("plan_stopped", 4L, mapOf("job_id" to "j1"))
        cursor.publish("protection_changed", 5L, mapOf("action" to "set_zone"))
        cursor.publish("plan_paused", 6L, mapOf("job_id" to "j1"))
        cursor.publish("plan_blocked", 7L, mapOf("job_id" to "j1"))
        cursor.publish("late_evidence", 8L, mapOf("job_id" to "j1"))
        cursor.publish("companion_hurt", 9L, mapOf("amount" to 2.0))
        cursor.publish("companion_died", 10L, mapOf("source" to "fall"))
        cursor.publish("custom_decision_event", 11L, mapOf("job_id" to "j1"))
        cursor.publish("self_rescue", 12L, mapOf("job_id" to "j2", "done" to 1))
        cursor.publish("self_rescue", 13L, mapOf("job_id" to "j1", "done" to 2))
        cursor.publish("self_rescue", 14L, mapOf("job_id" to "j1", "done" to 3))

        val full = cursor.poll(0L, 0.0, "immediate")
        assertEquals(14, full.events.size)
        assertEquals(14L, full.cursor)

        val summary = cursor.poll(0L, 0.0, "immediate", true)
        val seqs = summary.events.map { (it["seq"] as Number).toLong() }
        assertEquals(listOf(2L, 3L, 4L, 5L, 6L, 7L, 8L, 9L, 10L, 11L, 12L, 14L), seqs)
        assertEquals(14L, summary.cursor)
    }

    @Test
    fun `event cursor ready and resync polls bypass busy gate and stop_unlocked wakes attention poll`() {
        val cursor = EventCursor(2)
        cursor.publish("self_rescue", 1L, mapOf("job_id" to "j1", "phase" to "swim"))
        val pool = Executors.newFixedThreadPool(4)
        try {
            val blockers = (1..2).map {
                pool.submit<EventCursor.PollResult> { cursor.poll(1L, 0.6, "attention") }
            }
            Thread.sleep(60)

            // Ready immediate poll (seq 1 already present) must NOT hit long_poll_busy
            val tReady = System.nanoTime()
            val readyRes = cursor.poll(0L, 2.0, "immediate")
            val readyMs = (System.nanoTime() - tReady) / 1_000_000.0
            assertFalse(readyRes.longPollBusy)
            assertEquals(1, readyRes.events.size)
            assertTrue(readyMs < 200.0, "Ready poll must bypass busy gate: ${readyMs}ms")

            // Resync-required attention poll must NOT hit long_poll_busy
            val tResync = System.nanoTime()
            val resyncRes = cursor.poll(999L, 2.0, "attention")
            val resyncMs = (System.nanoTime() - tResync) / 1_000_000.0
            assertTrue(resyncRes.resyncRequired)
            assertFalse(resyncRes.longPollBusy)
            assertTrue(resyncMs < 200.0, "Resync poll must bypass busy gate: ${resyncMs}ms")

            // Unready blocking poll hits long_poll_busy immediately while both permits are held
            val busyRes = cursor.poll(1L, 2.0, "attention")
            assertTrue(busyRes.longPollBusy)
            assertEquals(EventCursor.DEFAULT_RETRY_AFTER_MS, busyRes.retryAfterMs)

            // Publishing stop_unlocked wakes both attention waiters promptly
            val tWake = System.nanoTime()
            cursor.publish("stop_unlocked", 2L, mapOf("source" to "owner_chat"))
            val woken = blockers.map { it.get(1, TimeUnit.SECONDS) }
            val wakeMs = (System.nanoTime() - tWake) / 1_000_000.0
            assertTrue(wakeMs < 400.0, "stop_unlocked must wake attention polls immediately: ${wakeMs}ms")
            woken.forEach {
                assertFalse(it.longPollBusy)
                assertTrue(it.events.any { ev -> ev["type"] == "stop_unlocked" })
            }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `compact tools list drops duplicate action enumerations while keeping schemas and observe actions`() {
        val tools = ServerRuntime.buildToolDefinitions()
        assertEquals(12, tools.size)
        val gson = GsonBuilder().serializeNulls().create()
        val json = gson.toJson(tools)
        val expectedTypes = ActionRegistry.allTypes().toList()
        val joined = expectedTypes.joinToString(", ")
        assertFalse(json.contains(joined), "tools/list must not repeat comma-separated 30-action list in descriptions")

        val byName = tools.associateBy { it["name"] as String }
        @Suppress("UNCHECKED_CAST")
        val observeScope = (((byName["observe"]!!["inputSchema"] as Map<String, Any>)["properties"] as Map<String, Any>)["scope"] as Map<String, Any>)["enum"] as List<String>
        assertTrue(observeScope.contains("actions"))

        @Suppress("UNCHECKED_CAST")
        val planSubmitStepEnum = (((((byName["plan_submit"]!!["inputSchema"] as Map<String, Any>)["properties"] as Map<String, Any>)["steps"] as Map<String, Any>)["items"] as Map<String, Any>)["properties"] as Map<String, Any>)["type"] as Map<String, Any>
        assertEquals(expectedTypes, planSubmitStepEnum["enum"])

        @Suppress("UNCHECKED_CAST")
        val planQueryProps = (byName["plan_query"]!!["inputSchema"] as Map<String, Any>)["properties"] as Map<String, Any>
        assertTrue(planQueryProps.containsKey("detail"))

        @Suppress("UNCHECKED_CAST")
        val getEventsProps = (byName["get_events"]!!["inputSchema"] as Map<String, Any>)["properties"] as Map<String, Any>
        assertTrue(getEventsProps.containsKey("summary"))

        assertEquals(32, expectedTypes.size)
        assertTrue(expectedTypes.contains("harvest_blocks"))
        assertTrue(expectedTypes.contains("equip_item"))
        val planSubmitDesc = byName["plan_submit"]!!["description"] as String
        assertTrue(planSubmitDesc.contains("observe(scope='actions'"))
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `parseSteps parses exact Doc 23 C2 harvest_blocks JSON including origin, 8 C1 fields, camelCase aliases, and rejects non-string block_ids`() {
        val doc23Json = """
            [
              {
                "id": "logs",
                "type": "harvest_blocks",
                "origin": {"x": 12, "y": 66, "z": -4},
                "radius": 3,
                "block_ids": ["minecraft:oak_log"],
                "order": "nearest",
                "max_blocks": 6,
                "auto_approach": true,
                "auto_equip": true,
                "skip_if_air": true
              },
              {
                "id": "logs_camel",
                "type": "harvest_blocks",
                "pos": {"x": 1, "y": 64, "z": 2},
                "origin": {"x": 9, "y": 70, "z": 9},
                "radius": 2,
                "blockIds": ["minecraft:birch_log"],
                "order": "top_down",
                "maxBlocks": 4,
                "autoApproach": false,
                "autoEquip": false,
                "skipIfAir": false,
                "onFail": "skip"
              },
              {
                "id": "logs_bad",
                "type": "harvest_blocks",
                "origin": {"x": 0, "y": 64, "z": 0},
                "radius": 2,
                "block_ids": ["minecraft:oak_log", 123],
                "max_blocks": 2,
                "on_fail": "skip"
              }
            ]
        """.trimIndent()
        val arr = JsonParser.parseString(doc23Json).asJsonArray
        val parseMethod = ServerRuntime::class.java.getDeclaredMethod("parseSteps", com.google.gson.JsonArray::class.java)
            .apply { isAccessible = true }
        val steps = parseMethod.invoke(null, arr) as List<io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto>
        assertEquals(3, steps.size)

        val logs = steps[0]
        assertEquals("logs", logs.id())
        assertEquals("harvest_blocks", logs.type())
        assertEquals(io.github.zhangshaozaici.geminiovo.model.BlockPosDto(12, 66, -4), logs.targetPos())
        assertEquals(3, logs.radius())
        assertEquals(listOf("minecraft:oak_log"), logs.blockIds())
        assertEquals("nearest", logs.order())
        assertEquals(6, logs.maxBlocks())
        assertEquals(true, logs.autoApproach())
        assertEquals(true, logs.autoEquip())
        assertEquals(true, logs.skipIfAir())
        assertNull(logs.onFail())
        assertNull(ActionRegistry.validate(logs))

        val camel = steps[1]
        assertEquals(io.github.zhangshaozaici.geminiovo.model.BlockPosDto(1, 64, 2), camel.targetPos())
        assertEquals(2, camel.radius())
        assertEquals(listOf("minecraft:birch_log"), camel.blockIds())
        assertEquals("top_down", camel.order())
        assertEquals(4, camel.maxBlocks())
        assertEquals(false, camel.autoApproach())
        assertEquals(false, camel.autoEquip())
        assertEquals(false, camel.skipIfAir())
        assertEquals("skip", camel.onFail())
        assertNull(ActionRegistry.validate(camel))

        val bad = steps[2]
        assertEquals("skip", bad.onFail())
        assertNotNull(ActionRegistry.validate(bad))
    }

    @Test
    fun `plan_query summary stays bounded, idempotent on duplicate late confirmation, and caps blocking ops at 4`() {
        fun op(idx: Int, effects: EffectsState = EffectsState.CONFIRMED, late: Boolean = false, detail: String = "ok"): OperationReceiptView =
            OperationReceiptView(
                "op-$idx", "s-$idx", "break_block", "minecraft:oak_log", 1,
                0, 0, 0, 0, if (effects == EffectsState.UNKNOWN) 1 else 0, 0,
                effects, if (effects == EffectsState.UNKNOWN) EvidenceSource.MISSING else EvidenceSource.SERVER_INBOUND_PACKET,
                late, idx.toLong(), if (effects == EffectsState.CONFIRMED) idx.toLong() + 1L else 0L, detail
            )

        fun snapshot(jobId: String, status: JobStatus, pauseReason: PauseReason?, ops: List<OperationReceiptView>): ActionControl.JobQuerySnapshot {
            val unknownCount = ops.sumOf { it.pendingUnknownCount() }
            val receipt = JobReceiptView(
                if (unknownCount > 0) EffectsState.UNKNOWN else EffectsState.CONFIRMED,
                if (unknownCount > 0) EvidenceSource.MISSING else EvidenceSource.SERVER_INBOUND_PACKET,
                0, 0, 0, 0, unknownCount, 0, ops
            )
            return ActionControl.JobQuerySnapshot(
                jobId, "req-$jobId", "w1", 1, status, pauseReason, "detail",
                receipt, DecisionTraceView("kotlin", ops.size, "rule", emptyList()),
                TaskMetricsView(1, 1, 100L, "unmeasured", "unmeasured")
            )
        }

        val gson = GsonBuilder().serializeNulls().create()
        val tracker = ServerRuntime.ReceiptVersionTracker()
        val sizes = listOf(1, 10, 55).map { n ->
            val ops = (1..n).map { op(it) }
            val snap = snapshot("j-$n", JobStatus.COMPLETED, null, ops)
            val summary = ServerRuntime.buildPlanQuerySummary(snap, tracker.versionFor(snap.jobId(), snap.receipt()))
            assertEquals("summary", summary["detail_mode"])
            assertEquals(n.toLong(), summary["receipt_version"])
            assertEquals(mapOf("confirmed" to n, "total" to n), summary["progress"])
            assertEquals(0, summary["unresolved_count"])
            assertEquals(false, summary["more_blocking"])
            assertEquals("report_result", summary["next_action"])
            gson.toJson(summary).length
        }
        assertTrue(sizes[2] - sizes[0] < 32, "55-op summary must remain bounded vs 1-op summary: sizes=$sizes")

        // Late confirmation on op-7 in 55-op job: version 55 -> 56, duplicate stays 56
        val withUnknown7 = (1..55).map { if (it == 7) op(7, EffectsState.UNKNOWN, false, "missing_block_packet") else op(it) }
        val snapBefore = snapshot("j-late", JobStatus.PAUSED, PauseReason.UNKNOWN_EFFECTS, withUnknown7)
        val vBefore = tracker.versionFor(snapBefore.jobId(), snapBefore.receipt())
        val sumBefore = ServerRuntime.buildPlanQuerySummary(snapBefore, vBefore)
        assertEquals(55L, vBefore)
        assertEquals(mapOf("confirmed" to 54, "total" to 55), sumBefore["progress"])
        assertEquals(1, sumBefore["unresolved_count"])
        assertEquals(false, sumBefore["more_blocking"])
        assertEquals("wait_for_evidence", sumBefore["next_action"])
        @Suppress("UNCHECKED_CAST")
        val blocking1 = sumBefore["blocking_ops"] as List<Map<String, Any>>
        assertEquals(listOf("op-7"), blocking1.map { it["op_id"] })

        val lateConfirmed = (1..55).map { if (it == 7) op(7, EffectsState.CONFIRMED, true, "late_packet_ok") else op(it) }
        val snapAfter1 = snapshot("j-late", JobStatus.RUNNING, null, lateConfirmed)
        val vAfter1 = tracker.versionFor(snapAfter1.jobId(), snapAfter1.receipt())
        val sumAfter1 = ServerRuntime.buildPlanQuerySummary(snapAfter1, vAfter1)
        assertEquals(56L, vAfter1)
        assertEquals(mapOf("confirmed" to 55, "total" to 55), sumAfter1["progress"])
        assertEquals(0, sumAfter1["unresolved_count"])

        // Duplicate identical late confirmation -> idempotent version
        val snapAfter2 = snapshot("j-late", JobStatus.RUNNING, null, lateConfirmed)
        val vAfter2 = tracker.versionFor(snapAfter2.jobId(), snapAfter2.receipt())
        assertEquals(56L, vAfter2)

        // 7 unresolved ops -> total=7, blocking_ops capped at 4, more_blocking=true
        val sevenUnknown = (1..55).map { if (it <= 7) op(it, EffectsState.UNKNOWN, false, "timeout_$it") else op(it) }
        val snap7 = snapshot("j-7", JobStatus.PAUSED, PauseReason.UNKNOWN_EFFECTS, sevenUnknown)
        val sum7 = ServerRuntime.buildPlanQuerySummary(snap7, tracker.versionFor(snap7.jobId(), snap7.receipt()))
        assertEquals(7, sum7["unresolved_count"])
        assertEquals(true, sum7["more_blocking"])
        @Suppress("UNCHECKED_CAST")
        val blocking7 = sum7["blocking_ops"] as List<Map<String, Any>>
        assertEquals(4, blocking7.size)
        assertEquals(listOf("op-1", "op-2", "op-3", "op-4"), blocking7.map { it["op_id"] })
    }
}
