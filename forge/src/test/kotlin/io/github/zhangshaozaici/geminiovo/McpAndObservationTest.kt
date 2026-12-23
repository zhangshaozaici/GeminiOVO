package io.github.zhangshaozaici.geminiovo

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ItemView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.perception.EnvironmentMemory
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.BlockScanEntry
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.BlockScanGrid
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.ReloadScopedCache
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.SchematicMenuCell
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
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
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.function.BiFunction
import java.util.function.Function
import kotlin.math.sqrt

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

    @Test
    fun `pairing prompts separate attached vs first connect and GET returns 405 hint`(@TempDir dir: Path) {
        val prevPort = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dummyDispatcher(), "0.1.0", HomePaths(dir))
        try {
            ep.start()
            val getReq = HttpRequest.newBuilder(URI.create(ep.pairUrl)).GET().build()
            val getRes = HttpClient.newHttpClient().send(getReq, HttpResponse.BodyHandlers.ofString())
            assertEquals(405, getRes.statusCode())
            val body = JsonParser.parseString(getRes.body()).asJsonObject
            assertEquals("METHOD_NOT_ALLOWED", body.get("error_code").asString)
            assertTrue(body.get("message").asString.contains("POST"))

            val attached = ServerRuntime.buildAttachedAgentPrompt()
            assertTrue(attached.contains("companion_join"))
            assertTrue(attached.contains("companion_status"))
            assertFalse(attached.contains("http://"))
            assertFalse(attached.contains(ep.token))

            val firstConnect = ServerRuntime.buildFirstConnectAgentPrompt(ep.pairUrl)
            assertTrue(firstConnect.contains(ep.pairUrl))
            assertTrue(firstConnect.contains("initialize"))
            assertTrue(firstConnect.contains("MCP-Session-Id"))
        } finally {
            ep.stop()
            if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
        }
    }

    @Test
    fun `WorldObservation optimized block scan preserves nearest ordering truncation unloaded chunks and privacy while skipping sections`() {
        class SyntheticSection(
            val airOnly: Boolean,
            val paletteContainsTarget: Boolean,
            val matches: Map<Triple<Int, Int, Int>, String> = emptyMap()
        ) {
            var cellReads: Int = 0
        }

        class SyntheticChunk(val sections: Array<SyntheticSection?>)

        fun buildGrid(
            loadedChunks: Map<Pair<Int, Int>, SyntheticChunk>,
            protectedPositions: Set<BlockPosDto> = emptySet()
        ): BlockScanGrid<SyntheticChunk, SyntheticSection> = object : BlockScanGrid<SyntheticChunk, SyntheticSection> {
            override fun minBuildHeight(): Int = 0
            override fun maxBuildHeight(): Int = 128
            override fun getLoadedChunk(cx: Int, cz: Int): SyntheticChunk? = loadedChunks[cx to cz]
            override fun sectionCount(chunk: SyntheticChunk): Int = chunk.sections.size
            override fun sectionIndex(chunk: SyntheticChunk, y: Int): Int = y shr 4
            override fun sectionBaseY(chunk: SyntheticChunk, sectionIndex: Int): Int = sectionIndex shl 4
            override fun getSection(chunk: SyntheticChunk, sectionIndex: Int): SyntheticSection? =
                if (sectionIndex in chunk.sections.indices) chunk.sections[sectionIndex] else null
            override fun isSectionSkipped(section: SyntheticSection): Boolean =
                section.airOnly || !section.paletteContainsTarget
            override fun matchingBlockIdAt(section: SyntheticSection, localX: Int, localY: Int, localZ: Int): String? {
                section.cellReads++
                return section.matches[Triple(localX, localY, localZ)]
            }
            override fun isProtected(x: Int, y: Int, z: Int, blockId: String): Boolean =
                BlockPosDto(x, y, z) in protectedPositions
            override fun hasNoProtections(): Boolean = protectedPositions.isEmpty()
        }

        fun makeChunk(vararg entries: Pair<Int, SyntheticSection>): SyntheticChunk {
            val sections = arrayOfNulls<SyntheticSection>(8)
            for (i in sections.indices) {
                sections[i] = SyntheticSection(airOnly = true, paletteContainsTarget = false)
            }
            for ((idx, sec) in entries) {
                sections[idx] = sec
            }
            return SyntheticChunk(sections)
        }

        fun bruteForceOracle(
            loadedChunks: Map<Pair<Int, Int>, SyntheticChunk>,
            center: BlockPosDto,
            radius: Int,
            vRadius: Int,
            limit: Int,
            protectedPositions: Set<BlockPosDto> = emptySet()
        ): WorldObservation.BlockScanResult {
            val minY = maxOf(0, center.y() - vRadius)
            val maxY = minOf(127, center.y() + vRadius)
            val minCx = (center.x() - radius) shr 4
            val maxCx = (center.x() + radius) shr 4
            val minCz = (center.z() - radius) shr 4
            val maxCz = (center.z() + radius) shr 4
            var scanned = 0
            var unloaded = 0
            var skippedProt = 0
            val found = mutableListOf<BlockScanEntry>()
            for (cx in minCx..maxCx) {
                for (cz in minCz..maxCz) {
                    val chunk = loadedChunks[cx to cz]
                    if (chunk == null) {
                        unloaded++
                        continue
                    }
                    scanned++
                    val x0 = maxOf(center.x() - radius, cx shl 4)
                    val x1 = minOf(center.x() + radius, (cx shl 4) + 15)
                    val z0 = maxOf(center.z() - radius, cz shl 4)
                    val z1 = minOf(center.z() + radius, (cz shl 4) + 15)
                    for (x in x0..x1) {
                        for (z in z0..z1) {
                            for (y in minY..maxY) {
                                val sec = chunk.sections[y shr 4] ?: continue
                                val id = sec.matches[Triple(x and 15, y and 15, z and 15)] ?: continue
                                val dto = BlockPosDto(x, y, z)
                                if (dto in protectedPositions) {
                                    skippedProt++
                                    continue
                                }
                                val dx = (x - center.x()).toDouble()
                                val dy = (y - center.y()).toDouble()
                                val dz = (z - center.z()).toDouble()
                                found += BlockScanEntry(dto, id, "minecraft:overworld", sqrt(dx * dx + dy * dy + dz * dz))
                            }
                        }
                    }
                }
            }
            found.sortWith(
                compareBy<BlockScanEntry> { it.distance() }
                    .thenBy { it.pos().x() }
                    .thenBy { it.pos().y() }
                    .thenBy { it.pos().z() }
            )
            val truncated = found.size > limit
            val capped = if (truncated) found.take(limit) else found
            return WorldObservation.BlockScanResult(
                center, radius, vRadius, "minecraft:overworld", "minecraft:diamond_ore", null,
                scanned, unloaded, skippedProt, truncated, capped
            )
        }

        // Case A: section palette skipping + distance-pruned far chunk + exact tie-breaking + unloaded chunks
        val unmatchedStoneSection = SyntheticSection(airOnly = false, paletteContainsTarget = false)
        val centerSection = SyntheticSection(
            airOnly = false,
            paletteContainsTarget = true,
            matches = mapOf(
                Triple(5, 0, 4) to "minecraft:diamond_ore", // (5,64,4) dist=1
                Triple(3, 0, 4) to "minecraft:diamond_ore", // (3,64,4) dist=1 (tie-break winner!)
                Triple(4, 0, 5) to "minecraft:diamond_ore", // (4,64,5) dist=1
                Triple(4, 1, 4) to "minecraft:diamond_ore", // (4,65,4) dist=1
                Triple(4, 0, 3) to "minecraft:diamond_ore"  // (4,64,3) dist=1
            )
        )
        val farPrunedSection = SyntheticSection(
            airOnly = false,
            paletteContainsTarget = true,
            matches = mapOf(Triple(4, 0, 4) to "minecraft:diamond_ore") // (20,64,4) dist=16
        )
        val loaded = mapOf(
            (0 to 0) to makeChunk(3 to unmatchedStoneSection, 4 to centerSection),
            (1 to 0) to makeChunk(4 to farPrunedSection)
            // Other neighbor chunks like (-1,0), (0,1), (1,1) are intentionally unloaded!
        )
        val center = BlockPosDto(4, 64, 4)
        val expectedTrunc = bruteForceOracle(loaded, center, radius = 16, vRadius = 16, limit = 3)
        val actualTrunc = WorldObservation.scanBlocksWithGrid(
            buildGrid(loaded), center, 16, 16, "minecraft:overworld", "minecraft:diamond_ore", null, 3
        )
        assertEquals(expectedTrunc, actualTrunc)
        assertTrue(actualTrunc.truncated())
        assertTrue(actualTrunc.skippedUnloadedChunks() > 0)
        assertEquals(0, unmatchedStoneSection.cellReads, "Palette-unmatched section must incur zero per-block reads")
        assertEquals(0, farPrunedSection.cellReads, "Farther section beyond worstDist after truncation must be pruned")

        // Case B: exact boundary limit == total matches -> truncated must be false and far match included
        val farSectionB = SyntheticSection(
            airOnly = false,
            paletteContainsTarget = true,
            matches = mapOf(Triple(4, 0, 4) to "minecraft:diamond_ore")
        )
        val loadedB = mapOf(
            (0 to 0) to makeChunk(4 to centerSection),
            (1 to 0) to makeChunk(4 to farSectionB)
        )
        val actualAll = WorldObservation.scanBlocksWithGrid(
            buildGrid(loadedB), center, 16, 16, "minecraft:overworld", "minecraft:diamond_ore", null, 6
        )
        assertEquals(bruteForceOracle(loadedB, center, 16, 16, 6), actualAll)
        assertFalse(actualAll.truncated())
        assertEquals(6, actualAll.blocks().size)
        assertTrue(actualAll.blocks().any { it.pos() == BlockPosDto(20, 64, 4) })

        // Case C: protections active -> skippedProtected must remain exact (including far chunk)
        val protectedSet = setOf(BlockPosDto(3, 64, 4), BlockPosDto(20, 64, 4))
        val expectedProt = bruteForceOracle(loadedB, center, 16, 16, 2, protectedSet)
        val actualProt = WorldObservation.scanBlocksWithGrid(
            buildGrid(loadedB, protectedSet), center, 16, 16, "minecraft:overworld", "minecraft:diamond_ore", null, 2
        )
        assertEquals(expectedProt, actualProt)
        assertEquals(2, actualProt.skippedProtected())
        assertTrue(actualProt.blocks().none { it.pos() in protectedSet })

        // Case D: nearer block across chunk boundary is never missed even when origin chunk already exceeds limit
        val edgeOriginSec = SyntheticSection(
            airOnly = false,
            paletteContainsTarget = true,
            matches = mapOf(
                Triple(2, 0, 4) to "minecraft:diamond_ore",
                Triple(3, 0, 4) to "minecraft:diamond_ore",
                Triple(4, 0, 4) to "minecraft:diamond_ore"
            )
        )
        val edgeNeighborSec = SyntheticSection(
            airOnly = false,
            paletteContainsTarget = true,
            matches = mapOf(Triple(0, 0, 4) to "minecraft:diamond_ore") // (16,64,4) dist=1 from (15,64,4)
        )
        val edgeLoaded = mapOf(
            (0 to 0) to makeChunk(4 to edgeOriginSec),
            (1 to 0) to makeChunk(4 to edgeNeighborSec)
        )
        val edgeCenter = BlockPosDto(15, 64, 4)
        val actualEdge = WorldObservation.scanBlocksWithGrid(
            buildGrid(edgeLoaded), edgeCenter, 16, 4, "minecraft:overworld", "minecraft:diamond_ore", null, 2
        )
        assertEquals(bruteForceOracle(edgeLoaded, edgeCenter, 16, 4, 2), actualEdge)
        assertEquals(BlockPosDto(16, 64, 4), actualEdge.blocks()[0].pos())
    }

    @Test
    fun `ObservationStore same-tick cache reuses immutable reads and invalidates on write protection memory or tick change`() {
        val policy = AccessPolicy()
        val store = ObservationStore()
        val memory = EnvironmentMemory(policy)
        policy.addChangeListener(store::invalidateAll)

        val center = BlockPosDto(4, 64, 4)
        val defaultBlocksArgs = JsonParser.parseString("""{"scope":"blocks","item_filter":" Minecraft:Oak_Log ","tag":"#minecraft:logs"}""").asJsonObject
        val explicitBlocksArgs = JsonParser.parseString(
            """{"scope":"blocks","radius":8,"vertical_radius":8,"limit":32,"item_filter":"minecraft:oak_log","tag":"minecraft:logs"}"""
        ).asJsonObject
        val normKeyA = ServerRuntime.normalizeObserveQueryKey("blocks", defaultBlocksArgs, center, null, null, null, memory.revision())
        val normKeyB = ServerRuntime.normalizeObserveQueryKey("blocks", explicitBlocksArgs, center, null, null, null, memory.revision())
        assertEquals(normKeyA, normKeyB, "Equivalent normalized blocks queries must share cache key")

        val memAllDims = ServerRuntime.normalizeObserveQueryKey("memory", JsonObject(), center, null, null, null, memory.revision())
        val memOverworld = ServerRuntime.normalizeObserveQueryKey("memory", JsonObject(), center, "minecraft:overworld", null, null, memory.revision())
        assertNotEquals(memAllDims, memOverworld, "Null dimension vs explicit dimension memory query must not collide")

        val loads = AtomicInteger(0)
        fun key(tick: Long, params: String = normKeyA, stamp: String = "sv=${store.currentVersion()}") =
            ObservationStore.ReadCacheKey(tick, "w1", "minecraft:overworld", "blocks", params, stamp, store.currentSameTickEpoch())

        val k1 = key(10L)
        val r1 = store.getOrComputeSameTickRead(k1) {
            val n = loads.incrementAndGet()
            mapOf("ok" to true, "load" to n, "items" to mutableListOf("a"))
        }
        val r2 = store.getOrComputeSameTickRead(k1) {
            val n = loads.incrementAndGet()
            mapOf("ok" to true, "load" to n, "items" to mutableListOf("b"))
        }
        assertEquals(1, loads.get(), "Identical same-tick read should reuse cached result")
        assertEquals(1, r2["load"])
        assertThrows(UnsupportedOperationException::class.java) {
            @Suppress("UNCHECKED_CAST")
            (r1 as MutableMap<String, Any>)["tamper"] = true
        }
        assertThrows(UnsupportedOperationException::class.java) {
            @Suppress("UNCHECKED_CAST")
            (r1["items"] as MutableList<String>).add("tamper")
        }

        // Write invalidation on the SAME tick must force a fresh read immediately
        store.invalidateSameTickReads()
        assertNull(store.getSameTickRead(k1))
        val r3 = store.getOrComputeSameTickRead(key(10L)) {
            val n = loads.incrementAndGet()
            mapOf("ok" to true, "load" to n)
        }
        assertEquals(2, loads.get())
        assertEquals(2, r3["load"])

        // AccessPolicy mutation on the SAME tick invalidates via listener -> store.invalidateAll()
        val kBeforeProt = key(10L)
        policy.setPrivateChest("minecraft:overworld", BlockPosDto(2, 64, 2))
        assertNull(store.getSameTickRead(kBeforeProt))
        val r4 = store.getOrComputeSameTickRead(key(10L)) {
            val n = loads.incrementAndGet()
            mapOf("ok" to true, "load" to n)
        }
        assertEquals(3, loads.get())
        assertEquals(3, r4["load"])

        // EnvironmentMemory update on the SAME tick changes memory revision key
        val memRevBefore = memory.revision()
        memory.recordObservedContainer(
            "minecraft:overworld", "", BlockPosDto(5, 64, 5), "minecraft:chest",
            listOf(ItemView(0, "minecraft:iron_ingot", 4, 64, 0, 0, "")), 10L
        )
        assertTrue(memory.revision() > memRevBefore)
        val memKeyBefore = ServerRuntime.normalizeObserveQueryKey("memory", JsonObject(), center, null, null, null, memRevBefore)
        val memKeyAfter = ServerRuntime.normalizeObserveQueryKey("memory", JsonObject(), center, null, null, null, memory.revision())
        assertNotEquals(memKeyBefore, memKeyAfter)

        // Tick advance invalidates previous tick entry
        val kTick10 = key(10L)
        val kTick11 = key(11L)
        val r5 = store.getOrComputeSameTickRead(kTick11) {
            val n = loads.incrementAndGet()
            mapOf("ok" to true, "load" to n)
        }
        assertEquals(4, loads.get())
        assertEquals(4, r5["load"])
        assertNull(store.getSameTickRead(kTick10))

        // Error responses (ok = false) must never be cached
        val errKey = key(11L, params = "err_case")
        store.getOrComputeSameTickRead(errKey) { mapOf("ok" to false, "error_code" to "INVALID_PARAMS") }
        assertNull(store.getSameTickRead(errKey))
    }

    @Test
    fun `WorldObservation reload-scoped static index cache reuses within epoch and invalidates on reload or server change`() {
        val cache = ReloadScopedCache<String>()
        val serverA = Any()
        val serverB = Any()
        val resources1 = Any()
        val resources2 = Any()
        val recipes1 = Any()
        val recipes2 = Any()
        val reg1 = Any()
        val builds = AtomicInteger(0)

        val v1 = cache.getOrBuild(serverA, resources1, recipes1, reg1) { "epoch-${builds.incrementAndGet()}" }
        val v2 = cache.getOrBuild(serverA, resources1, recipes1, reg1) { "epoch-${builds.incrementAndGet()}" }
        assertEquals("epoch-1", v1)
        assertEquals("epoch-1", v2)
        assertEquals(1, builds.get())

        // Datapack reload replaces ReloadableResources -> rebuilds immediately
        val v3 = cache.getOrBuild(serverA, resources2, recipes1, reg1) { "epoch-${builds.incrementAndGet()}" }
        assertEquals("epoch-2", v3)
        assertEquals(2, builds.get())

        // RecipeManager replacement -> rebuilds immediately
        val v4 = cache.getOrBuild(serverA, resources2, recipes2, reg1) { "epoch-${builds.incrementAndGet()}" }
        assertEquals("epoch-3", v4)
        assertEquals(3, builds.get())

        // Server instance swap -> rebuilds immediately
        val v5 = cache.getOrBuild(serverB, resources2, recipes2, reg1) { "epoch-${builds.incrementAndGet()}" }
        assertEquals("epoch-4", v5)
        assertEquals(4, builds.get())

        // Explicit invalidation (e.g. ServerRuntime.stop) -> rebuilds on next access
        cache.invalidate()
        val v6 = cache.getOrBuild(serverB, resources2, recipes2, reg1) { "epoch-${builds.incrementAndGet()}" }
        assertEquals("epoch-5", v6)
        assertEquals(5, builds.get())
    }

    @Test
    fun `live container and menu observe scopes bypass same-tick cache and palette enforces zone and private container protection`() {
        assertFalse(ServerRuntime.shouldCacheSameTickObserveScope("container"))
        assertFalse(ServerRuntime.shouldCacheSameTickObserveScope("menu"))
        assertTrue(ServerRuntime.shouldCacheSameTickObserveScope("blocks"))
        assertTrue(ServerRuntime.shouldCacheSameTickObserveScope("world"))
        assertTrue(ServerRuntime.shouldCacheSameTickObserveScope("catalog"))
        assertTrue(ServerRuntime.shouldCacheSameTickObserveScope("recipes"))

        val policy = AccessPolicy()
        policy.setZone("home", "minecraft:overworld", BlockPosDto(0, 60, 0), BlockPosDto(10, 70, 10))
        policy.setPrivateChest("minecraft:overworld", BlockPosDto(20, 64, 20))
        val snap = policy.snapshotModifyForDimension("minecraft:overworld")

        val paletteCheck = WorldObservation::class.java.getDeclaredMethod(
            "isPaletteBlockProtected",
            AccessPolicy.DimensionModifySnapshot::class.java,
            Int::class.javaPrimitiveType,
            Int::class.javaPrimitiveType,
            Int::class.javaPrimitiveType,
            Boolean::class.javaPrimitiveType,
            java.util.function.BooleanSupplier::class.java
        ).apply { isAccessible = true }

        // Non-chest block inside protection zone must be hidden
        assertEquals(true, paletteCheck.invoke(null, snap, 5, 64, 5, false, java.util.function.BooleanSupplier { true }))
        // Private non-chest container (e.g. barrel/shulker) must be hidden
        assertEquals(true, paletteCheck.invoke(null, snap, 20, 64, 20, false, java.util.function.BooleanSupplier { true }))
        // Double-chest partner not directly in snapshot is still hidden when container access is denied
        assertEquals(true, paletteCheck.invoke(null, snap, 21, 64, 20, true, java.util.function.BooleanSupplier { false }))
        // Unprotected exposed block remains visible
        assertEquals(false, paletteCheck.invoke(null, snap, 30, 64, 30, false, java.util.function.BooleanSupplier { true }))
    }

    @Test
    fun `ServerRuntime parseSteps forwards blank end_mode for validation and preserves cancel_on_end and release aliases`() {
        val parseMethod = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        val blankModeArr = JsonParser.parseString(
            """[{"id":"u1","type":"use_item","hand":"off_hand","end_mode":"   "}]"""
        ).asJsonArray
        @Suppress("UNCHECKED_CAST")
        val blankSteps = parseMethod.invoke(null, blankModeArr) as List<PlanStepDto>
        assertEquals("", blankSteps[0].rawExtras()["end_mode"])
        assertNotNull(PlanEngine.validateSteps(blankSteps))

        val aliasArr = JsonParser.parseString(
            """[
              {"id":"u2","type":"use_item","hand":"main_hand","use_ticks":20,"cancel_on_end":true},
              {"id":"u3","type":"use_item","hand":"main_hand","use_ticks":20,"release":false}
            ]"""
        ).asJsonArray
        @Suppress("UNCHECKED_CAST")
        val aliasSteps = parseMethod.invoke(null, aliasArr) as List<PlanStepDto>
        assertEquals(true, aliasSteps[0].rawExtras()["cancel_on_end"])
        assertEquals(false, aliasSteps[1].rawExtras()["release"])
        assertNull(PlanEngine.validateSteps(aliasSteps))
    }

    @Test
    fun `ActionRegistry examples declare all keys and pass parse canonicalize validate`() {
        val gson = Gson()
        val parseMethod = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }

        @Suppress("UNCHECKED_CAST")
        fun allowedKeysOf(type: String): Set<String> {
            val entry = (ActionRegistry.describeActions(type)["actions"] as List<Map<String, Any?>>).single()
            val keys = mutableSetOf("id", "type")
            for (req in entry["required_params"] as List<String>) {
                keys.addAll(req.split("|"))
            }
            keys.addAll(entry["optional_params"] as List<String>)
            keys.addAll((entry["defaults"] as Map<String, Any?>).keys)
            return keys
        }

        fun checkExampleKeys(example: Map<String, Any?>) {
            val type = example["type"] as String
            val allowed = allowedKeysOf(type)
            val undeclared = example.keys.filterNot { it in allowed }
            assertTrue(undeclared.isEmpty(), "Action '$type' example has undeclared params: $undeclared (allowed=$allowed)")
            for (listKey in listOf("then_steps", "else_steps", "body_steps")) {
                val nested = example[listKey] as? List<*> ?: continue
                for (child in nested) {
                    @Suppress("UNCHECKED_CAST")
                    checkExampleKeys(child as Map<String, Any?>)
                }
            }
        }

        @Suppress("UNCHECKED_CAST")
        val allEntries = ActionRegistry.describeActions(null)["actions"] as List<Map<String, Any?>>
        assertEquals(ActionRegistry.allTypes().size, allEntries.size)
        for (entry in allEntries) {
            val type = entry["type"] as String
            @Suppress("UNCHECKED_CAST")
            val example = entry["example"] as Map<String, Any?>
            checkExampleKeys(example)
            val arr = gson.toJsonTree(listOf(example)).asJsonArray
            @Suppress("UNCHECKED_CAST")
            val parsed = (parseMethod.invoke(null, arr) as List<PlanStepDto>).map { ActionRegistry.canonicalizeDefaults(it) }
            assertNull(PlanEngine.validateSteps(parsed), "Action '$type' example failed validation: ${PlanEngine.validateSteps(parsed)}")
        }

        @Suppress("UNCHECKED_CAST")
        val followEntry = (ActionRegistry.describeActions("follow")["actions"] as List<Map<String, Any?>>).single()
        @Suppress("UNCHECKED_CAST")
        val followOpt = followEntry["optional_params"] as List<String>
        assertTrue(followOpt.containsAll(listOf("max_wait_ticks", "ticks", "sprint")))

        fun validateJson(json: String): String? {
            val arr = JsonParser.parseString(json).asJsonArray
            @Suppress("UNCHECKED_CAST")
            val parsed = (parseMethod.invoke(null, arr) as List<PlanStepDto>).map { ActionRegistry.canonicalizeDefaults(it) }
            return PlanEngine.validateSteps(parsed)
        }

        val harvestCountErr = validateJson(
            """[{"id":"h1","type":"harvest_blocks","pos":{"x":0,"y":64,"z":0},"radius":3,"block_ids":["minecraft:oak_log"],"max_blocks":4,"count":4}]"""
        )
        assertEquals("harvest_blocks step 'h1' does not accept 'count'; use 'max_blocks' (1..64) instead", harvestCountErr)

        assertNotNull(validateJson("""[{"id":"l1","type":"look_at"}]"""))
        assertNull(validateJson("""[{"id":"l2","type":"look_at","from_step_ref":"s0.pos"}]"""))
        assertNotNull(validateJson("""[{"id":"m1","type":"move_to"}]"""))
        assertNull(validateJson("""[{"id":"m2","type":"move_to","from_step_ref":"s0.pos"}]"""))
        assertNotNull(validateJson("""[{"id":"o1","type":"open_container"}]"""))
        assertNull(validateJson("""[{"id":"o2","type":"open_container","from_step_ref":"s0.pos"}]"""))
        assertNotNull(validateJson("""[{"id":"s1","type":"say"}]"""))
        assertNotNull(validateJson("""[{"id":"s2","type":"say","text":"   "}]"""))
        assertNotNull(validateJson("""[{"id":"b1","type":"branch","then_steps":[{"id":"s","type":"say","text":"ok"}]}]"""))
        assertNotNull(validateJson("""[{"id":"b2","type":"branch","condition":"owner_present"}]"""))
        assertNull(validateJson("""[{"id":"b3","type":"branch","condition":"owner_present","else_steps":[{"id":"w","type":"wait"}]}]"""))
        assertNotNull(validateJson("""[{"id":"w1","type":"wait","max_wait_ticks":-1}]"""))
        val waitArr = JsonParser.parseString("""[{"id":"w2","type":"wait","max_wait_ticks":20}]""").asJsonArray
        @Suppress("UNCHECKED_CAST")
        val waitStep = ActionRegistry.canonicalizeDefaults((parseMethod.invoke(null, waitArr) as List<PlanStepDto>).single())
        assertNull(PlanEngine.validateSteps(listOf(waitStep)))
        assertEquals(20, PlanEngine.resolveWaitHardCapTicks(waitStep))
    }

    @Test
    fun `EventCursor attention index wakes after 399 routine events preserves monotonic clear and coalesces delivery_updated`() {
        assertTrue(EventCursor.isAttentionType("delivery_updated"))
        assertFalse(EventCursor.isAttentionType("tick_note"))

        val cursor = EventCursor()
        val waiter = CompletableFuture.supplyAsync { cursor.poll(0L, 5.0, "attention", false) }
        Thread.sleep(30)
        repeat(399) { i -> cursor.publish("tick_note", i.toLong(), mapOf("i" to i)) }
        assertFalse(waiter.isDone, "Non-attention events must not wake attention poll")
        cursor.publish("owner_chat", 400L, mapOf("text" to "hi"))
        val woken = waiter.get(2, TimeUnit.SECONDS)
        assertEquals(400L, woken.cursor())
        assertEquals(400, woken.events().size)
        assertEquals("owner_chat", woken.events().last()["type"])

        cursor.clear()
        assertEquals(400L, cursor.currentCursor(), "clear() must preserve monotonic cursor")
        assertTrue(cursor.poll(0L, 0.0, "immediate", false).resyncRequired())
        assertTrue(cursor.poll(400L, 0.05, "attention", false).events().isEmpty())
        val afterClear = cursor.publish("owner_chat", 401L, mapOf("text" to "after"))
        assertEquals(401L, afterClear.seq())
        val wokenAfterClear = cursor.poll(400L, 0.2, "attention", false)
        assertEquals(401L, wokenAfterClear.cursor())
        assertEquals(1, wokenAfterClear.events().size)

        cursor.publish("delivery_updated", 402L, mapOf("job_id" to "jA", "received" to 2, "remaining" to 2))
        cursor.publish("delivery_updated", 403L, mapOf("job_id" to "jB", "received" to 1, "remaining" to 2))
        cursor.publish("delivery_updated", 404L, mapOf("job_id" to "jA", "received" to 4, "remaining" to 0))
        val delivered = cursor.poll(401L, 0.2, "attention", false)
        assertEquals(404L, delivered.cursor())
        assertEquals(2, delivered.events().size)
        assertEquals("jB", delivered.events()[0]["job_id"])
        assertEquals("jA", delivered.events()[1]["job_id"])
        assertEquals(4, delivered.events()[1]["received"])
        assertEquals(0, delivered.events()[1]["remaining"])
    }

    @Test
    fun `get_events exposes brief_state rejects full_state conflict before waiting and omits on timeout or busy`() {
        @Suppress("UNCHECKED_CAST")
        val getEventsDef = ServerRuntime.buildToolDefinitions().single { it["name"] == "get_events" }
        @Suppress("UNCHECKED_CAST")
        val props = (getEventsDef["inputSchema"] as Map<String, Any?>)["properties"] as Map<String, Any?>
        assertEquals(mapOf("type" to "boolean"), props["brief_state"])

        val dispatch = ServerRuntime::class.java.getDeclaredMethod(
            "dispatchGetEvents",
            EventCursor::class.java,
            JsonObject::class.java,
            java.util.function.Supplier::class.java,
            java.util.function.Supplier::class.java,
            java.util.function.Function::class.java
        ).apply { isAccessible = true }

        fun invoke(cursor: EventCursor, json: String, jobLookup: (String) -> Map<String, Any?>? = { null }): Map<String, Any?> {
            @Suppress("UNCHECKED_CAST")
            return dispatch.invoke(
                null,
                cursor,
                JsonParser.parseString(json).asJsonObject,
                java.util.function.Supplier<Map<String, Any?>> { mapOf("full" to true) },
                java.util.function.Supplier<Map<String, Any?>> { mapOf("world_id" to "w1", "stopped" to false) },
                java.util.function.Function<String, Map<String, Any?>?> { id -> jobLookup(id) }
            ) as Map<String, Any?>
        }

        val cursor = EventCursor(1)
        val t0 = System.nanoTime()
        val conflict = invoke(cursor, """{"brief_state":true,"full_state":true,"wait_s":30.0}""")
        val conflictMs = (System.nanoTime() - t0) / 1_000_000L
        assertEquals(false, conflict["ok"])
        assertEquals("INVALID_PARAMS", conflict["error_code"])
        assertTrue(conflictMs < 500L, "Conflict must fail before waiting (${conflictMs}ms)")

        val timedOut = invoke(cursor, """{"after":0,"wait_mode":"attention","wait_s":0.05,"brief_state":true}""")
        assertEquals(true, timedOut["ok"])
        assertFalse(timedOut.containsKey("brief_state"))

        val holdStart = CountDownLatch(1)
        val holder = CompletableFuture.supplyAsync {
            holdStart.countDown()
            cursor.poll(0L, 0.4, "attention", false)
        }
        assertTrue(holdStart.await(1, TimeUnit.SECONDS))
        Thread.sleep(30)
        val busy = invoke(cursor, """{"after":0,"wait_mode":"attention","wait_s":0.5,"brief_state":true}""")
        assertEquals(true, busy["long_poll_busy"])
        assertFalse(busy.containsKey("brief_state"))
        holder.get(2, TimeUnit.SECONDS)

        cursor.publish("delivery_updated", 10L, mapOf("job_id" to "job-a", "received" to 2, "remaining" to 2))
        val woken = invoke(cursor, """{"after":0,"wait_mode":"attention","wait_s":0.0,"brief_state":true}""") { id ->
            mapOf("job_id" to id, "status" to "running")
        }
        @Suppress("UNCHECKED_CAST")
        val brief = woken["brief_state"] as Map<String, Any?>
        assertEquals("w1", brief["world_id"])
        @Suppress("UNCHECKED_CAST")
        assertEquals("job-a", (brief["job"] as Map<String, Any?>)["job_id"])

        cursor.clear()
        val resync = invoke(cursor, """{"after":0,"wait_mode":"attention","wait_s":0.0,"brief_state":true}""")
        assertEquals(true, resync["resync_required"])
        assertTrue(resync.containsKey("brief_state"))
    }

    @Test
    fun `LazyMetricsCache caches per sample version and matches reference median and p95`() {
        val cacheClass = ServerRuntime::class.java.declaredClasses.single { it.simpleName == "LazyMetricsCache" }
        val ctor = cacheClass.getDeclaredConstructor().apply { isAccessible = true }
        val record = cacheClass.getDeclaredMethod("record", Double::class.javaPrimitiveType).apply { isAccessible = true }
        val getOrBuild = cacheClass.getDeclaredMethod("getOrBuild", java.util.function.BiFunction::class.java)
            .apply { isAccessible = true }
        val quantilesMethod = ServerRuntime::class.java.getDeclaredMethod("computeTickQuantiles", DoubleArray::class.java)
            .apply { isAccessible = true }

        val cache = ctor.newInstance()
        val samples = DoubleArray(200) { i -> ((i * 73) % 200) * 0.25 }
        for (v in samples) {
            record.invoke(cache, v)
        }
        val ref = samples.copyOf().also { it.sort() }
        val expectedMedian = ref[ref.size / 2]
        val expectedP95 = maxOf(expectedMedian, ref[minOf(ref.size - 1, kotlin.math.ceil(ref.size * 0.95).toInt() - 1)])

        val builds = AtomicInteger(0)
        val builder = java.util.function.BiFunction<DoubleArray, Double, Map<String, Any>> { copy, max ->
            builds.incrementAndGet()
            val q = quantilesMethod.invoke(null, copy) as DoubleArray
            mapOf("median" to q[0], "p95" to q[1], "max" to max)
        }
        @Suppress("UNCHECKED_CAST")
        val first = getOrBuild.invoke(cache, builder) as Map<String, Any>
        @Suppress("UNCHECKED_CAST")
        val second = getOrBuild.invoke(cache, builder) as Map<String, Any>
        assertEquals(1, builds.get(), "Unchanged sample version must reuse cached metrics")
        assertEquals(expectedMedian, first["median"])
        assertEquals(expectedP95, first["p95"])
        assertEquals(first, second)

        record.invoke(cache, 99.5)
        @Suppress("UNCHECKED_CAST")
        val third = getOrBuild.invoke(cache, builder) as Map<String, Any>
        assertEquals(2, builds.get())
        assertEquals(99.5, third["max"])
    }

    @Test
    fun `LoadedChunkCache queries at most 4 chunks across radius-8 corner sphere and caches absent chunks`() {
        val loaderCalls = AtomicInteger(0)
        val loadedChunks = mapOf((0 to 0) to "c00", (-1 to 0) to "cm10")
        val cache = WorldObservation.LoadedChunkCache(BiFunction<Int, Int, String?> { cx, cz ->
            loaderCalls.incrementAndGet()
            loadedChunks[cx to cz]
        })

        var probes = 0
        var absentHits = 0
        for (dy in -8..8) {
            for (dx in -8..8) {
                for (dz in -8..8) {
                    if (dx * dx + dy * dy + dz * dz > 64) continue
                    probes++
                    val c = cache.getLoadedChunk(dx shr 4, dz shr 4)
                    if (c == null) absentHits++
                }
            }
        }
        assertEquals(2109, probes)
        assertTrue(absentHits > 0)
        assertEquals(4, loaderCalls.get())
        assertEquals(4, cache.cachedChunkCount())
        assertNull(cache.getLoadedChunk(-1, -1))
        assertEquals("c00", cache.getLoadedChunk(0, 0))
        assertEquals(4, loaderCalls.get(), "Cached loaded and absent chunks must not re-query loader")
    }

    @Test
    fun `ReceiptVersionTracker uses identity fast-path detects in-place op mutation and evicts LRU over 256 jobs`() {
        val journal = OperationJournal()
        val tracker = ServerRuntime.ReceiptVersionTracker()
        val dropId = UUID.randomUUID()
        journal.beginDeliveryOp("j1", "del", "minecraft:iron_ingot", 4, 4, dropId, 10L)

        val r1 = journal.buildJobReceipt("j1")
        assertEquals(1L, tracker.versionFor("j1", r1))
        assertEquals(0L, tracker.identityHitCount)
        assertEquals(1L, tracker.versionFor("j1", r1))
        assertEquals(1L, tracker.identityHitCount)

        // Mutate existing op in-place (operations.size stays 1)
        journal.onOwnerPickedUpDelivery(dropId, "minecraft:iron_ingot", 2, 11L)
        val r2 = journal.buildJobReceipt("j1")
        assertTrue(r1 !== r2)
        assertEquals(1, r2.operations().size)
        assertEquals(2L, tracker.versionFor("j1", r2))
        assertEquals(1L, tracker.identityHitCount)

        // Distinct instance with identical contents keeps the same version and refreshes identity ref
        val r2Copy = JobReceiptView(
            r2.effects(), r2.evidenceSource(), r2.takenCount(), r2.putCount(),
            r2.droppedCount(), r2.deliveredCount(), r2.pendingUnknownCount(), r2.deficitCount(),
            ArrayList(r2.operations())
        )
        assertTrue(r2Copy !== r2)
        assertEquals(2L, tracker.versionFor("j1", r2Copy))
        assertEquals(1L, tracker.identityHitCount)
        assertEquals(2L, tracker.versionFor("j1", r2Copy))
        assertEquals(2L, tracker.identityHitCount)

        // Insert 256 other jobs to evict eldest "j1" (LRU cap = 256)
        repeat(256) { i ->
            tracker.versionFor("job-$i", JobReceiptView.empty())
        }
        assertEquals(1L, tracker.versionFor("j1", r2Copy))
        assertEquals(2L, tracker.identityHitCount)
    }

    @Test
    fun `EventCursor coalesces consecutive same-source hurt only in summary breaks on source or critical health and wakes on decision self_rescue`() {
        val cursor = EventCursor()
        repeat(20) { i ->
            cursor.publish(
                "companion_hurt",
                100L + i,
                mapOf("source" to "onFire", "amount" to 0.5, "health" to (20.0 - i * 0.5))
            )
        }

        val full = cursor.poll(0L, 0.0, "immediate", false)
        assertEquals(20L, full.cursor())
        assertEquals(20, full.events().size)
        assertEquals(100L, full.events().first()["tick"])
        assertEquals(119L, full.events().last()["tick"])

        val summary = cursor.poll(0L, 0.0, "immediate", true)
        assertEquals(20L, summary.cursor())
        assertEquals(1, summary.events().size)
        val merged = summary.events().single()
        assertEquals("companion_hurt", merged["type"])
        assertEquals("onFire", merged["source"])
        assertEquals(20, merged["coalesced_count"])
        assertEquals(100L, merged["first_tick"])
        assertEquals(119L, merged["last_tick"])
        assertEquals(10.0, merged["total_damage"])
        assertEquals(10.5, merged["min_health"])
        assertEquals(10.5, merged["health"])
        assertEquals(0.5, merged["amount"])

        // Source change and critical health <= 6.0 / <= 0.0 break coalescing runs
        val split = EventCursor()
        split.publish("companion_hurt", 1L, mapOf("source" to "onFire", "amount" to 1.0, "health" to 12.0))
        split.publish("companion_hurt", 2L, mapOf("source" to "onFire", "amount" to 1.0, "health" to 11.0))
        split.publish("companion_hurt", 3L, mapOf("source" to "mob", "amount" to 2.0, "health" to 9.0))
        split.publish("companion_hurt", 4L, mapOf("source" to "mob", "amount" to 2.0, "health" to 7.0))
        split.publish("companion_hurt", 5L, mapOf("source" to "mob", "amount" to 1.0, "health" to 6.0))
        split.publish("companion_hurt", 6L, mapOf("source" to "mob", "amount" to 2.0, "health" to 4.0))
        split.publish("companion_hurt", 7L, mapOf("source" to "mob", "amount" to 4.0, "health" to 0.0))

        val splitSummary = split.poll(0L, 0.0, "immediate", true)
        assertEquals(7L, splitSummary.cursor())
        assertEquals(5, splitSummary.events().size)
        assertEquals(2, splitSummary.events()[0]["coalesced_count"])
        assertEquals("onFire", splitSummary.events()[0]["source"])
        assertEquals(2, splitSummary.events()[1]["coalesced_count"])
        assertEquals("mob", splitSummary.events()[1]["source"])
        assertEquals(6.0, splitSummary.events()[2]["health"])
        assertNull(splitSummary.events()[2]["coalesced_count"])
        assertEquals(4.0, splitSummary.events()[3]["health"])
        assertEquals(0.0, splitSummary.events()[4]["health"])

        // Decision-requiring self_rescue wakes attention poll and is never coalesced
        for (flag in listOf("requires_decision", "decision_required", "attention")) {
            val wakeCursor = EventCursor()
            assertFalse(EventCursor.isAttentionEvent(EventCursor.EventItem(1L, "self_rescue", 1L, "t", mapOf("job_id" to "j1"))))
            val waiter = CompletableFuture.supplyAsync { wakeCursor.poll(0L, 5.0, "attention", true) }
            Thread.sleep(20)
            wakeCursor.publish("self_rescue", 2L, mapOf("job_id" to "j1", "note" to "routine"))
            assertFalse(waiter.isDone, "Routine self_rescue without decision flag must not wake attention poll")
            wakeCursor.publish("self_rescue", 3L, mapOf("job_id" to "j1", flag to true, "note" to "need_help"))
            val woken = waiter.get(2, TimeUnit.SECONDS)
            assertEquals(2L, woken.cursor())
            assertEquals(2, woken.events().size)
            assertEquals("need_help", woken.events().last()["note"])
            assertTrue(EventCursor.isAttentionEvent(EventCursor.EventItem(3L, "self_rescue", 3L, "t", mapOf(flag to true))))
        }
    }
}
