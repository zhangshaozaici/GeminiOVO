package io.github.zhangshaozaici.geminiovo.mcp

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SessionHandoffTest {
    private val http = HttpClient.newHttpClient()
    private val events = EventCursor()
    @Volatile private var owner = UUID.randomUUID()
    private val polling = CountDownLatch(1)
    private val queued = CountDownLatch(1)
    private val execute = CountDownLatch(1)
    @Volatile private var now = 0L
    private val endpoint = LocalMcpEndpoint(object : LocalMcpEndpoint.ToolDispatcher {
        override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
        override fun boundOwner() = owner
        override fun callTool(toolName: String, args: JsonObject, call: McpSessions.Call): Map<String, Any> {
            if (toolName == "get_events") {
                polling.countDown()
                val result = events.poll(0, args["wait_s"]?.asDouble ?: 0.0, args["wait_mode"]?.asString ?: "immediate",
                    false, null, call::verify)
                return mapOf("ok" to true, "events" to result.events())
            }
            if (toolName == "stop" && args["reason"]?.asString == "delayed") {
                queued.countDown()
                assertTrue(execute.await(3, TimeUnit.SECONDS))
                return call.onGameThread { callTool(toolName, args) }
            }
            return callTool(toolName, args)
        }
        override fun callTool(toolName: String, args: JsonObject): Map<String, Any> {
            if (toolName == "stop") events.publish("plan_stopped", 1, emptyMap())
            return mapOf("ok" to true)
        }
    }, "test", null) { now }

    @BeforeEach fun start() {
        val old = System.setProperty("geminiovo.mcp.port", "0")
        try {
            endpoint.start()
        } finally {
            if (old == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", old)
        }
    }

    @AfterEach fun stop() = endpoint.stop()

    private fun request(session: String?, body: String?): HttpResponse<String> {
        val builder = HttpRequest.newBuilder(URI.create(endpoint.url)).timeout(Duration.ofSeconds(5))
            .header("Authorization", "Bearer ${endpoint.token}").header("Content-Type", "application/json")
        if (session != null) builder.header("MCP-Session-Id", session)
        if (body == null) builder.DELETE() else builder.POST(HttpRequest.BodyPublishers.ofString(body))
        return http.send(builder.build(), HttpResponse.BodyHandlers.ofString())
    }

    private fun initialize(params: String = "{}") = request(null,
        """{"jsonrpc":"2.0","id":1,"method":"initialize","params":$params}"""
    ).headers().firstValue("MCP-Session-Id").orElseThrow()

    private fun call(session: String?, tool: String, args: String = "{}") = request(session,
        """{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"$tool","arguments":$args}}""")

    private fun HttpResponse<String>.payload() = JsonParser.parseString(body()).asJsonObject
        .getAsJsonObject("result").getAsJsonObject("structuredContent")

    @Test fun `a released or competing client cannot stop the current controller`() {
        val first = initialize()
        val next = initialize()
        assertEquals(200, call(first, "companion_join").statusCode())
        assertEquals(409, call(next, "stop").statusCode())
        assertEquals(204, request(first, null).statusCode())
        assertEquals(200, call(next, "companion_status").statusCode())
        assertEquals(200, call(next, "companion_join").statusCode())
        assertEquals(404, call(first, "stop").statusCode())
        assertEquals(200, call(next, "stop").statusCode())
        assertEquals(1, call(next, "get_events").payload().getAsJsonArray("events").size())
    }

    @Test fun `independent authenticated emergency stop never takes the control slot`() {
        assertEquals(200, call(null, "stop").statusCode())
        val current = initialize()
        assertEquals(200, call(current, "companion_join").statusCode())
        assertEquals(200, call(null, "stop").statusCode())
        assertEquals(200, call(current, "say").statusCode())
        assertEquals(2, call(current, "get_events").payload().getAsJsonArray("events").size())
    }

    @Test fun `a client must reconcile after release even if it read status while the former writer was active`() {
        val first = initialize()
        val next = initialize()
        assertEquals(200, call(first, "companion_join").statusCode())
        val before = call(next, "companion_status").payload()
        assertEquals(409, call(next, "say").statusCode())
        assertEquals(204, request(first, null).statusCode())
        val unverified = call(next, "say")
        assertEquals(409, unverified.statusCode())
        assertEquals("SESSION_CHECK_REQUIRED", unverified.payload()["error_code"].asString)
        val after = call(next, "companion_status").payload()
        assertTrue(after["control_generation"].asLong > before["control_generation"].asLong)
        assertEquals(200, call(next, "say").statusCode())
        assertTrue(call(next, "companion_status").payload()["controller"].asBoolean)
        assertEquals(404, call(first, "say").statusCode())
    }

    @Test fun `a disconnected controller expires and late packets cannot renew it`() {
        val lost = initialize()
        assertEquals(200, call(lost, "companion_join").statusCode())
        now += Duration.ofSeconds(60).toNanos()
        val live = initialize()
        assertEquals(409, call(live, "say").statusCode())
        now += Duration.ofSeconds(61).toNanos()
        val fresh = initialize()
        assertEquals(409, call(fresh, "say").statusCode())
        val status = call(fresh, "companion_status").payload()
        assertEquals(200, call(fresh, "say").statusCode())
        assertEquals(404, call(lost, "companion_status").statusCode())
        assertEquals(404, call(lost, "stop").statusCode())
        assertEquals(409, call(live, "say").statusCode())
        assertTrue(status["controller_lease_ms"].asLong in 46_000L..120_000L)
        assertTrue(call(live, "companion_status").payload()["controller_retry_ms"].asLong > 0)
    }

    @Test fun `reinitialize releases just its own connection and discards an outstanding poll`() {
        val old = initialize()
        assertEquals(200, call(old, "companion_join").statusCode())
        val late = CompletableFuture.supplyAsync {
            call(old, "get_events", """{"wait_s":4,"wait_mode":"attention"}""")
        }
        assertTrue(polling.await(2, TimeUnit.SECONDS))
        val next = request(old, """{"jsonrpc":"2.0","id":3,"method":"initialize"}""")
            .headers().firstValue("MCP-Session-Id").orElseThrow()
        assertEquals(404, call(old, "say").statusCode())
        assertEquals(409, call(next, "say").statusCode())
        assertEquals(200, call(next, "companion_status").statusCode())
        assertEquals(200, call(next, "say").statusCode())
        assertEquals(200, call(next, "stop").statusCode())
        assertEquals(404, late.get(2, TimeUnit.SECONDS).statusCode())
    }

    @Test fun `a read only client cannot request initiative or stop but sees the same unconsumed events`() {
        val observer = initialize("""{"read_only":true}""")
        assertEquals(403, call(observer, "get_events", """{"wait_mode":"initiative"}""").statusCode())
        assertEquals(403, call(observer, "companion_join").statusCode())
        val writer = initialize()
        assertEquals(200, call(writer, "companion_join").statusCode())
        assertEquals(403, call(observer, "stop").statusCode())
        assertEquals(200, call(writer, "stop").statusCode())
        val observed = call(observer, "get_events").payload().getAsJsonArray("events")
        assertEquals(1, observed.size())
        assertEquals(observed, call(writer, "get_events").payload().getAsJsonArray("events"))
        assertEquals(409, call(initialize(), "get_events", """{"wait_mode":"initiative"}""").statusCode())
        assertEquals(400, call(null, "get_events", """{"wait_mode":"initiative"}""").statusCode())
    }

    @Test fun `rotation while a stop is queued fences the original request before any effect`() {
        val first = initialize()
        assertEquals(200, call(first, "companion_join").statusCode())
        val late = CompletableFuture.supplyAsync {
            call(first, "stop", """{"reason":"delayed"}""")
        }
        assertTrue(queued.await(2, TimeUnit.SECONDS))
        endpoint.rotateToken()
        val fresh = initialize()
        assertEquals(200, call(fresh, "companion_status").statusCode())
        assertEquals(200, call(fresh, "companion_join").statusCode())
        execute.countDown()
        assertEquals(404, late.get(2, TimeUnit.SECONDS).statusCode())
        assertEquals(0, call(fresh, "get_events").payload().getAsJsonArray("events").size())
    }

    @Test fun `changing the local owner invalidates both reader and writer associations`() {
        val old = initialize()
        val reader = initialize("""{"read_only":true}""")
        assertEquals(200, call(old, "companion_join").statusCode())
        owner = UUID.randomUUID()
        assertEquals(404, call(old, "stop").statusCode())
        assertEquals(404, call(reader, "get_events").statusCode())
        val fresh = initialize()
        assertEquals(409, call(fresh, "say").statusCode())
        assertEquals(200, call(fresh, "companion_status").statusCode())
        assertEquals(200, call(fresh, "say").statusCode())
        assertEquals(0, call(fresh, "get_events").payload().getAsJsonArray("events").size())
    }

    @Test fun `abandoned sessions stay bounded without evicting the writer`() {
        val active = initialize()
        assertEquals(200, call(active, "companion_join").statusCode())
        val oldest = initialize()
        repeat(80) { initialize() }
        assertEquals(404, call(oldest, "companion_status").statusCode())
        assertEquals(200, call(active, "say").statusCode())
        repeat(80) { assertEquals(204, request(initialize(), null).statusCode()) }
        assertEquals(200, call(active, "stop").statusCode())
    }

    @Test fun `disconnect releases an in flight poll even when no events arrive`() {
        val old = initialize()
        val late = CompletableFuture.supplyAsync {
            call(old, "get_events", """{"wait_s":45,"wait_mode":"attention"}""")
        }
        assertTrue(polling.await(2, TimeUnit.SECONDS))
        assertEquals(204, request(old, null).statusCode())
        assertEquals(404, late.get(2, TimeUnit.SECONDS).statusCode())
    }

    @Test fun `ping renews only a still live session and expired transport requests are identifiable`() {
        val current = initialize()
        val ping = """{"jsonrpc":"2.0","id":7,"method":"ping"}"""
        assertEquals(200, call(current, "companion_join").statusCode())
        now += Duration.ofSeconds(80).toNanos()
        assertEquals(200, request(current, ping).statusCode())
        now += Duration.ofSeconds(80).toNanos()
        assertEquals(200, call(current, "say").statusCode())
        now += Duration.ofSeconds(121).toNanos()
        assertEquals(404, request(current, ping).statusCode())
        assertEquals(404, request(current, """{"jsonrpc":"2.0","id":8,"method":"tools/list"}""").statusCode())
    }
}
