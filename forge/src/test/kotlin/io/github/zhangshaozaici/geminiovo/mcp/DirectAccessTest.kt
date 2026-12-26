package io.github.zhangshaozaici.geminiovo.mcp

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration

class DirectAccessTest {
    private val http = HttpClient.newHttpClient()
    private val endpoint = LocalMcpEndpoint(object : LocalMcpEndpoint.ToolDispatcher {
        override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
        override fun callTool(toolName: String, args: JsonObject): Map<String, Any> {
            if (args.has("dimension")) return mapOf("ok" to false, "error_code" to "INVALID_PARAMS",
                "message" to "Unknown dimension: ${args["dimension"].asString}")
            error("Unexpected upstream failure: $args")
        }
    }, "test")

    @BeforeEach fun start() {
        val old = System.setProperty("geminiovo.mcp.port", "0")
        try {
            endpoint.start()
        } finally {
            if (old == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", old)
        }
    }

    @AfterEach fun stop() = endpoint.stop()

    private fun post(method: String, session: String? = null, params: String = "{}"): HttpResponse<String> {
        val builder = HttpRequest.newBuilder(URI.create(endpoint.pairUrl)).timeout(Duration.ofSeconds(5))
            .header("Content-Type", "application/json")
        if (session != null) builder.header("MCP-Session-Id", session)
        val rpc = """{"jsonrpc":"2.0","id":3,"method":"$method","params":$params}"""
        return http.send(builder.POST(HttpRequest.BodyPublishers.ofString(rpc)).build(), HttpResponse.BodyHandlers.ofString())
    }

    @Test fun `unexpected errors never disclose pairing credentials or private request bodies`() {
        val session = post("initialize").headers().firstValue("MCP-Session-Id").orElseThrow()
        val failure = post("tools/call", session,
            """{"name":"observe","arguments":{"query":"private-query","config":${endpoint.mcpConfigJson},"url":"${endpoint.pairUrl}"}}""")
        assertEquals(500, failure.statusCode())
        assertEquals("INTERNAL_ERROR", JsonParser.parseString(failure.body()).asJsonObject["error_code"].asString)
        assertFalse(listOf("private-query", "mcpServers", "Authorization", "/mcp/", endpoint.token).any(failure.body()::contains))
    }

    @Test fun `protocol and tool rejections keep error codes without echoing sensitive values`() {
        val session = post("initialize").headers().firstValue("MCP-Session-Id").orElseThrow()
        val unknown = post(endpoint.pairUrl, session)
        val invalid = post("tools/call", session,
            """{"name":"observe","arguments":{"dimension":"${endpoint.token}"}}""")
        assertEquals(-32601, JsonParser.parseString(unknown.body()).asJsonObject.getAsJsonObject("error")["code"].asInt)
        assertTrue(invalid.body().contains("INVALID_PARAMS"))
        assertFalse(listOf(unknown, invalid).any { it.body().contains(endpoint.token) })
    }

    @Test fun `pairing and initialization guide a new client through discovery before a join`() {
        val guidance = JsonParser.parseString(post("initialize").body()).asJsonObject.getAsJsonObject("result")["instructions"].asString
        assertTrue("tools/list" in guidance && "scope=actions" in guidance && "scope=decision" in guidance)
        assertFalse(endpoint.token in guidance)
        for (prompt in listOf(guidance, ServerRuntime.buildAttachedAgentPrompt(), ServerRuntime.buildFirstConnectAgentPrompt(endpoint.pairUrl))) {
            val status = prompt.indexOf("companion_status")
            assertTrue(status >= 0 && status < prompt.indexOf("companion_join"))
            assertTrue("plan_query" in prompt && "stop" in prompt)
        }
    }
}
