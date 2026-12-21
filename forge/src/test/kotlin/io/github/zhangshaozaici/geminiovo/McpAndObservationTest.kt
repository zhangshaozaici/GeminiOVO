package io.github.zhangshaozaici.geminiovo

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.SchematicMenuCell
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.SharedConstants
import net.minecraft.core.Direction
import net.minecraft.world.Container
import net.minecraft.world.entity.player.Player
import net.minecraft.world.item.ItemStack
import net.minecraftforge.items.IItemHandler
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.function.Function

class McpAndObservationTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMc() {
            SharedConstants.tryDetectVersion()
        }
    }

    private fun dummyDispatcher() = object : LocalMcpEndpoint.ToolDispatcher {
        override fun listToolDefinitions(): List<Map<String, Any>> = ServerRuntime.buildToolDefinitions()
        override fun callTool(toolName: String, args: JsonObject): Map<String, Any> =
            mapOf("ok" to true, "tool" to toolName)
    }

    private fun rpcPost(url: String, token: String, body: String): HttpResponse<String> {
        val req = HttpRequest.newBuilder(URI.create(url))
            .header("Content-Type", "application/json")
            .header("Authorization", "Bearer $token")
            .POST(HttpRequest.BodyPublishers.ofString(body))
            .build()
        return HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
    }

    @Test
    fun `LocalMcpEndpoint persists rotates token and serves compact tools list`(@TempDir dir: Path) {
        val homes = HomePaths(dir)
        val prevPort = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        try {
            val ep1 = LocalMcpEndpoint(dummyDispatcher(), "0.1.0", homes)
            val tok1 = ep1.token
            val ep2 = LocalMcpEndpoint(dummyDispatcher(), "0.1.0", homes)
            assertEquals(tok1, ep2.token, "Token must persist across restarts")

            ep2.start()
            try {
                val res = rpcPost(ep2.url, tok1, """{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}""")
                assertEquals(200, res.statusCode())
                val tools = JsonParser.parseString(res.body()).asJsonObject
                    .getAsJsonObject("result").getAsJsonArray("tools")
                assertTrue(tools.size() >= 6)
                assertTrue(res.body().length < 24_000, "tools/list payload should stay compact")

                val tok2 = ep2.rotateToken()
                assertNotEquals(tok1, tok2)
                assertEquals(401, rpcPost(ep2.url, tok1, """{"jsonrpc":"2.0","id":2,"method":"ping"}""").statusCode())
                assertEquals(200, rpcPost(ep2.url, tok2, """{"jsonrpc":"2.0","id":3,"method":"ping"}""").statusCode())
            } finally {
                ep2.stop()
            }
        } finally {
            if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
        }
    }

    @Test
    fun `concurrent blocking get_events cannot starve control requests`(@TempDir dir: Path) {
        val entered = CountDownLatch(2)
        val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
            override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
            override fun callTool(toolName: String, args: JsonObject): Map<String, Any> {
                if (toolName == "get_events") {
                    entered.countDown()
                    Thread.sleep(300)
                    return mapOf("ok" to true, "tool" to toolName)
                }
                return mapOf("ok" to true, "tool" to toolName)
            }
        }
        val prevPort = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dispatcher, "0.1.0", HomePaths(dir))
        try {
            ep.start()
            val f1 = CompletableFuture.supplyAsync {
                rpcPost(ep.url, ep.token, """{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_events","arguments":{"wait_s":0.3}}}""")
            }
            val f2 = CompletableFuture.supplyAsync {
                rpcPost(ep.url, ep.token, """{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_events","arguments":{"wait_s":0.3}}}""")
            }
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            val startNs = System.nanoTime()
            val statusRes = rpcPost(ep.url, ep.token, """{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"companion_status","arguments":{}}}""")
            val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
            assertEquals(200, statusRes.statusCode())
            assertTrue(elapsedMs < 250L, "Control request starved behind blocking get_events (${elapsedMs}ms)")
            assertEquals(200, f1.get(3, TimeUnit.SECONDS).statusCode())
            assertEquals(200, f2.get(3, TimeUnit.SECONDS).statusCode())
        } finally {
            ep.stop()
            if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
        }
    }

    @Test
    fun `EventCursor coalesces summary progress detects overflow resync and wakes on stop_unlocked`() {
        val cursor = EventCursor()
        cursor.publish("self_rescue", 1L, mapOf("job_id" to "j1", "note" to "first"))
        cursor.publish("self_rescue", 2L, mapOf("job_id" to "j1", "note" to "latest"))
        cursor.publish("stop_unlocked", 3L, mapOf("source" to "owner_in_game"))

        val summarized = cursor.poll(0L, 0.0, "immediate", true)
        assertEquals(2, summarized.events().size)
        assertEquals("latest", summarized.events()[0]["note"])
        assertEquals("stop_unlocked", summarized.events()[1]["type"])

        val wake = cursor.poll(2L, 0.2, "attention", false)
        assertEquals(1, wake.events().size)
        assertEquals("stop_unlocked", wake.events()[0]["type"])

        repeat(EventCursor.MAX_BUFFER + 10) { i ->
            cursor.publish("tick_note", 10L + i, mapOf("i" to i))
        }
        val resync = cursor.poll(1L, 0.0, "immediate", false)
        assertTrue(resync.resyncRequired())
    }

    @Test
    fun `ServerRuntime parseSteps parses harvest_blocks allow_place and rejects bad types`() {
        val arr = JsonParser.parseString(
            """[
              {"id":"h1","type":"harvest_blocks","pos":{"x":1,"y":64,"z":2},"radius":4,"block_ids":["minecraft:oak_log"],"max_blocks":8,"order":"top_down"},
              {"id":"m1","type":"move_to","pos":{"x":5,"y":64,"z":5},"allow_place":true},
              {"id":"e1","type":"equip_item","item_tag":"#minecraft:axes","slot":"mainhand"}
            ]"""
        ).asJsonArray
        val parseMethod = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val steps = parseMethod.invoke(null, arr) as List<PlanStepDto>
        assertEquals(3, steps.size)
        assertEquals("harvest_blocks", steps[0].type())
        assertEquals("top_down", steps[0].order())
        assertEquals(true, steps[1].allowPlace())
        assertEquals("#minecraft:axes", steps[2].itemTag())
        assertNull(PlanEngine.validateSteps(steps))

        val bad = JsonParser.parseString("""[{"id":"bad","type":"not_a_real_action"}]""").asJsonArray
        @Suppress("UNCHECKED_CAST")
        val badSteps = parseMethod.invoke(null, bad) as List<PlanStepDto>
        assertNotNull(PlanEngine.validateSteps(badSteps))
    }

    @Test
    fun `WorldObservation selects read-only IItemHandler with Container fallback and masks privacy`() {
        fun readOnlyHandler(limits: IntArray) = object : IItemHandler {
            override fun getSlots(): Int = limits.size
            override fun getStackInSlot(slot: Int): ItemStack = ItemStack.EMPTY
            override fun insertItem(slot: Int, stack: ItemStack, simulate: Boolean): ItemStack =
                throw AssertionError("Read-only observation must not call insertItem")
            override fun extractItem(slot: Int, amount: Int, simulate: Boolean): ItemStack =
                throw AssertionError("Read-only observation must not call extractItem")
            override fun getSlotLimit(slot: Int): Int = limits[slot]
            override fun isItemValid(slot: Int, stack: ItemStack): Boolean = false
        }

        val selectMethod = WorldObservation::class.java.getDeclaredMethod(
            "selectStorage", Function::class.java, Container::class.java
        ).apply { isAccessible = true }
        val maxLimitMethod = WorldObservation::class.java.getDeclaredMethod(
            "maxSlotLimit", IItemHandler::class.java
        ).apply { isAccessible = true }

        val nullHandler = readOnlyHandler(intArrayOf(64, 2048))
        val zeroHandler = readOnlyHandler(IntArray(0))
        val fallback = object : Container {
            override fun clearContent() {}
            override fun getContainerSize(): Int = 9
            override fun isEmpty(): Boolean = true
            override fun getItem(slot: Int): ItemStack = throw AssertionError("Unused in selectStorage")
            override fun removeItem(slot: Int, amount: Int): ItemStack = throw AssertionError("Read-only")
            override fun removeItemNoUpdate(slot: Int): ItemStack = throw AssertionError("Read-only")
            override fun setItem(slot: Int, stack: ItemStack) = throw AssertionError("Read-only")
            override fun setChanged() = throw AssertionError("Read-only")
            override fun stillValid(player: Player): Boolean = true
        }

        val pickedHandler = selectMethod.invoke(null, Function<Direction?, IItemHandler?> { s -> if (s == null) nullHandler else null }, fallback)
        val handlerSource = pickedHandler.javaClass.getDeclaredMethod("capabilitySource").apply { isAccessible = true }.invoke(pickedHandler)
        assertEquals("item_handler", handlerSource)
        assertEquals(2048, maxLimitMethod.invoke(null, nullHandler))

        val pickedContainer = selectMethod.invoke(null, Function<Direction?, IItemHandler?> { zeroHandler }, fallback)
        val containerSource = pickedContainer.javaClass.getDeclaredMethod("capabilitySource").apply { isAccessible = true }.invoke(pickedContainer)
        assertEquals("container", containerSource)

        assertEquals("PRIVATE", WorldObservation.maskProtectedCell(true, "CONTAINER"))
        assertEquals("CONTAINER", WorldObservation.maskProtectedCell(false, "CONTAINER"))
        val cells = listOf(SchematicMenuCell(0, "container", "minecraft:diamond", 3, true, true))
        assertEquals("PRIVATE", WorldObservation.formatMenuAscii(cells, true))
        assertTrue(WorldObservation.formatMenuAscii(cells, false).contains("diamondx3"))
    }

    @Test
    fun `PacketEvidenceBus tracks open menus monotonically and compares SlotItemSnapshot`() {
        val bus = PacketEvidenceBus()
        val firstSession = bus.connectionSessionId
        assertFalse(bus.matchesOpenMenu(null, 1, 1L))

        val gen1 = bus.onMenuOpened(7, BlockPosDto(3, 64, 3), "minecraft:overworld")
        assertTrue(gen1 > 0L)
        assertEquals(7, bus.openContainerId)
        assertEquals(BlockPosDto(3, 64, 3), bus.openContainerPos)
        assertEquals("minecraft:overworld", bus.openContainerDimension)

        bus.onMenuClosed()
        assertEquals(0, bus.openContainerId)
        assertNull(bus.openContainerPos)

        bus.resetSession()
        assertNotEquals(firstSession, bus.connectionSessionId)
        val gen2 = bus.onMenuOpened(8, BlockPosDto(4, 64, 4), "minecraft:the_nether")
        assertTrue(gen2 > gen1, "menuGeneration must remain monotonic across session resets")

        val snapA = PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1, 10, "sha256:abc")
        val snapSame = PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1, 10, "sha256:abc")
        val snapOtherDmg = PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1, 11, "sha256:abc")
        val snapNoMeta = PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:iron_pickaxe", 1)
        assertTrue(snapA.matchesComparable(snapSame))
        assertTrue(snapA.matchesComparable(snapNoMeta))
        assertFalse(snapA.matchesComparable(snapOtherDmg))
    }
}
