package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.GsonBuilder
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.nio.charset.StandardCharsets

class ObservationCostTest {
    private fun key(scope: String, json: String) = ServerRuntime.normalizeObserveQueryKey(scope,
        JsonParser.parseString(json).asJsonObject, BlockPosDto(0,64,0), null, null, null, 0)

    @Test
    fun `a compact inventory cannot mask a requested self menu`() {
        for (scope in listOf("inventory", "all")) {
            assertNotEquals(key(scope, "{}"), key(scope, """{"include_menu":true}"""))
            assertNotEquals(key(scope, "{}"), key(scope, """{"detail":"full"}"""))
        }
    }

    @Test
    fun `recipe search and page inputs identify different reads`() {
        for (scope in listOf("recipes", "all")) {
            val keys = listOf("{}", """{"query":"axe"}""", """{"limit":1}""", """{"offset":2}""").map { key(scope, it) }
            assertEquals(4, keys.distinct().size)
        }
    }

    @Test
    fun `summarized actions cannot share a cached full response`() {
        assertNotEquals(key("actions", """{"detail":"summary"}"""), key("actions", """{"detail":"full"}"""))
    }

    @Test
    fun `compact defaults retain the full type list and exact action help`() {
        fun args(s: String) = JsonParser.parseString(s).asJsonObject
        assertFalse(ServerRuntime.includeInventoryMenu(args("{}")))
        assertTrue(ServerRuntime.includeInventoryMenu(args("""{"include_menu":true}""")))
        assertTrue(ServerRuntime.includeInventoryMenu(args("""{"detail":"full"}""")))
        assertTrue(ServerRuntime.summarizeActions(args("{}")))
        assertFalse(ServerRuntime.summarizeActions(args("""{"query":"harvest_blocks"}""")))
        val gson = GsonBuilder().serializeNulls().create()
        val full = gson.toJson(ActionRegistry.describeActions(null)).toByteArray().size
        val compact = ActionRegistry.describeActions(null, true)
        val bytes = gson.toJson(compact).toByteArray().size
        val types = (compact["actions"] as List<*>).map { (it as Map<*, *>)["type"] }.toSet()
        assertEquals(ActionRegistry.allTypes(), types)
        assertTrue(bytes < full / 5)
        println("actions JSON full=$full summary=$bytes bytes")
        val page = ServerRuntime.RecipePageRequest.from(args("""{"query":" AXE ","offset":4,"limit":2}"""))
        assertEquals("axe", page.query())
        assertEquals(4, page.offset())
        assertEquals(2, page.limit())
    }

    private fun scopeIdentity(
        policyVersion: Long,
        scope: String = "menu",
        query: String = "q=1",
        extraEpoch: String = "gen=1|reload=1"
    ) = ObservationStore.DeltaScopeIdentity(
        "inst-1", "world-1", "minecraft:overworld", scope, query, "owner-1", "comp-1", policyVersion, extraEpoch
    )

    private fun slot(index: Int, itemId: String? = "minecraft:stone", count: Int = 64, damage: Int = 0, tag: String? = null): Map<String, Any?> {
        val item: Map<String, Any?>? = if (itemId == null) null else buildMap {
            put("item_id", itemId)
            put("count", count)
            put("damage", damage)
            if (tag != null) put("tag", tag)
        }
        return linkedMapOf("index" to index, "item" to item)
    }

    private fun menuPayload(
        tick: Long,
        snapshotVersion: Long,
        slots: List<Map<String, Any?>>,
        carried: Map<String, Any?>? = null,
        containerId: Int = 7
    ): Map<String, Any?> = linkedMapOf(
        "ok" to true,
        "observed_at_tick" to tick,
        "snapshot_version" to snapshotVersion,
        "menu" to linkedMapOf(
            "menu_open" to true,
            "container_id" to containerId,
            "carried" to carried,
            "slots" to slots
        )
    )

    @Test
    fun `incremental codec solves dropped-middle-response and parallel clients counterexample`() {
        val store = ObservationStore()
        val id = scopeIdentity(store.currentVersion())

        val f0 = menuPayload(1L, store.currentVersion(), listOf(slot(0, count = 0), slot(1, count = 0)))
        val f1 = menuPayload(2L, store.currentVersion(), listOf(slot(0, count = 1), slot(1, count = 0)))
        val f2 = menuPayload(3L, store.currentVersion(), listOf(slot(0, count = 1), slot(1, count = 1)))

        val s1 = store.encodeIncrementalResponse(id, 1L, null, true, f0)
        assertEquals("full", s1["mode"])
        val s1Id = s1["snapshot_id"] as String

        val s2 = store.encodeIncrementalResponse(id, 2L, s1Id, true, f1)
        val s2Id = s2["snapshot_id"] as String
        // Simulate s2 dropped for Client A while Client B received and applied s2.
        val heldByB = ObservationStore.applyIncrementalResponse(s1, s2)

        val respForA = store.encodeIncrementalResponse(id, 3L, s1Id, true, f2)
        val respForB = store.encodeIncrementalResponse(id, 3L, s2Id, true, f2)

        assertEquals(f2, ObservationStore.applyIncrementalResponse(s1, respForA))
        assertEquals(f2, ObservationStore.applyIncrementalResponse(heldByB, respForB))
        assertThrows(IllegalArgumentException::class.java) {
            ObservationStore.applyIncrementalResponse(s1, respForB)
        }
    }

    @Test
    fun `incremental codec emits compact delta for 1 of 36 slots and falls back to full when all 36 change`() {
        val store = ObservationStore()
        val id = scopeIdentity(store.currentVersion())
        val gson = GsonBuilder().serializeNulls().create()
        fun jsonBytes(m: Map<String, Any?>) = gson.toJson(m).toByteArray(StandardCharsets.UTF_8).size

        val baseSlots = (0 until 36).map { i ->
            linkedMapOf<String, Any?>("index" to i, "item" to "minecraft:stone", "count" to 64, "damage" to 0)
        }
        val oneChangedSlots = baseSlots.mapIndexed { i, s ->
            if (i == 5) linkedMapOf<String, Any?>("index" to i, "item" to "minecraft:stone", "count" to 63, "damage" to 0) else s
        }
        val allChangedSlots = baseSlots.mapIndexed { i, _ ->
            linkedMapOf<String, Any?>("index" to i, "item" to "minecraft:stone", "count" to 63, "damage" to 0)
        }

        fun bareMenu(tick: Long, slots: List<Map<String, Any?>>): Map<String, Any?> = linkedMapOf(
            "ok" to true,
            "observed_at_tick" to tick,
            "menu" to linkedMapOf("slots" to slots)
        )
        val full0 = bareMenu(10L, baseSlots)
        val full1 = bareMenu(11L, oneChangedSlots)
        val fullAll = bareMenu(12L, allChangedSlots)

        val s1 = store.encodeIncrementalResponse(id, 10L, null, true, full0)
        val s1Id = s1["snapshot_id"] as String

        val oneDelta = store.encodeIncrementalResponse(id, 11L, s1Id, true, full1)
        assertEquals("delta", oneDelta["mode"])
        assertTrue(jsonBytes(oneDelta) < jsonBytes(full1) / 4, "1-slot delta must be much smaller than full")
        assertEquals(full1, ObservationStore.applyIncrementalResponse(s1, oneDelta))

        val allFallback = store.encodeIncrementalResponse(id, 12L, s1Id, true, fullAll)
        assertEquals("full", allFallback["mode"])
        assertEquals("delta_not_smaller", allFallback["full_reason"])
        assertEquals(fullAll, ObservationStore.applyIncrementalResponse(s1, allFallback))
    }

    @Test
    fun `incremental codec satisfies equivalence law across edge cases invalidation eviction and epochs`() {
        val store = ObservationStore()
        val id = scopeIdentity(store.currentVersion())
        val baseSlots = listOf(
            slot(0, "minecraft:iron_pickaxe", 1, damage = 10, tag = "a"),
            slot(1, "minecraft:iron_pickaxe", 1, damage = 50, tag = "b"),
            slot(2, "minecraft:oak_planks", 16)
        )
        val fullBase = menuPayload(100L, store.currentVersion(), baseSlots)

        // Legacy caller receives freshFullPayload unchanged
        assertSame(fullBase, store.encodeIncrementalResponse(id, 100L, null, false, fullBase))

        val s1 = store.encodeIncrementalResponse(id, 100L, null, true, fullBase)
        val s1Id = s1["snapshot_id"] as String

        // 0 change -> unchanged
        val sameTickFresh = menuPayload(105L, store.currentVersion(), baseSlots)
        val unchanged = store.encodeIncrementalResponse(id, 105L, s1Id, true, sameTickFresh)
        assertEquals("unchanged", unchanged["mode"])
        assertEquals(sameTickFresh, ObservationStore.applyIncrementalResponse(s1, unchanged))

        // Cleared slot, same item different durability/NBT, slot swap, cursor-only change
        val cases = listOf(
            menuPayload(106L, store.currentVersion(), listOf(slot(0, null), baseSlots[1], baseSlots[2])),
            menuPayload(107L, store.currentVersion(), listOf(slot(0, "minecraft:iron_pickaxe", 1, damage = 11, tag = "c"), baseSlots[1], baseSlots[2])),
            menuPayload(108L, store.currentVersion(), listOf(slot(0, "minecraft:iron_pickaxe", 1, damage = 50, tag = "b"), slot(1, "minecraft:iron_pickaxe", 1, damage = 10, tag = "a"), baseSlots[2])),
            menuPayload(109L, store.currentVersion(), baseSlots, carried = mapOf("item_id" to "minecraft:diamond", "count" to 2))
        )
        for (target in cases) {
            val resp = store.encodeIncrementalResponse(id, target["observed_at_tick"] as Long, s1Id, true, target)
            assertEquals(target, ObservationStore.applyIncrementalResponse(s1, resp))
        }

        // Inventory summary list without slot index replaces whole so distinct durability/NBT never merge
        val invId = scopeIdentity(store.currentVersion(), scope = "inventory")
        val invBase = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 110L,
            "snapshot_version" to store.currentVersion(),
            "inventory" to listOf(
                linkedMapOf("item_id" to "minecraft:iron_pickaxe", "count" to 1, "damage" to 10),
                linkedMapOf("item_id" to "minecraft:iron_pickaxe", "count" to 1, "damage" to 50)
            )
        )
        val invNext = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 111L,
            "snapshot_version" to store.currentVersion(),
            "inventory" to listOf(
                linkedMapOf("item_id" to "minecraft:iron_pickaxe", "count" to 1, "damage" to 12),
                linkedMapOf("item_id" to "minecraft:iron_pickaxe", "count" to 1, "damage" to 50)
            )
        )
        val invS1 = store.encodeIncrementalResponse(invId, 110L, null, true, invBase)
        val invResp = store.encodeIncrementalResponse(invId, 111L, invS1["snapshot_id"] as String, true, invNext)
        assertEquals(invNext, ObservationStore.applyIncrementalResponse(invS1, invResp))

        // World (entities/containers) and blocks (truncated vs non-truncated, unloaded chunks)
        val worldId = scopeIdentity(store.currentVersion(), scope = "world")
        val worldBase = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 120L,
            "snapshot_version" to store.currentVersion(),
            "world" to linkedMapOf(
                "entities" to listOf(
                    linkedMapOf("uuid" to "e1", "x" to 1.0),
                    linkedMapOf("uuid" to "e2", "x" to 2.0)
                ),
                "containers" to listOf(
                    linkedMapOf("pos" to linkedMapOf("x" to 1, "y" to 64, "z" to 1), "access" to "allowed")
                )
            )
        )
        val worldNext = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 121L,
            "snapshot_version" to store.currentVersion(),
            "world" to linkedMapOf(
                "entities" to listOf(
                    linkedMapOf("uuid" to "e1", "x" to 3.0),
                    linkedMapOf("uuid" to "e3", "x" to 4.0)
                ),
                "containers" to listOf(
                    linkedMapOf("pos" to linkedMapOf("x" to 1, "y" to 64, "z" to 1), "access" to "private")
                )
            )
        )
        val wS1 = store.encodeIncrementalResponse(worldId, 120L, null, true, worldBase)
        val wResp = store.encodeIncrementalResponse(worldId, 121L, wS1["snapshot_id"] as String, true, worldNext)
        assertEquals(worldNext, ObservationStore.applyIncrementalResponse(wS1, wResp))

        val blocksId = scopeIdentity(store.currentVersion(), scope = "blocks")
        val blocksBase = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 130L,
            "snapshot_version" to store.currentVersion(),
            "blocks" to linkedMapOf(
                "truncated" to false,
                "skipped_unloaded_chunks" to 0,
                "blocks" to listOf(
                    linkedMapOf("pos" to linkedMapOf("x" to 0, "y" to 64, "z" to 0), "block_id" to "minecraft:stone"),
                    linkedMapOf("pos" to linkedMapOf("x" to 1, "y" to 64, "z" to 0), "block_id" to "minecraft:oak_log")
                )
            )
        )
        val blocksUnloaded = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 131L,
            "snapshot_version" to store.currentVersion(),
            "blocks" to linkedMapOf(
                "truncated" to false,
                "skipped_unloaded_chunks" to 1,
                "blocks" to listOf(
                    linkedMapOf("pos" to linkedMapOf("x" to 0, "y" to 64, "z" to 0), "block_id" to "minecraft:stone")
                )
            )
        )
        val blocksTruncated = linkedMapOf<String, Any?>(
            "ok" to true,
            "observed_at_tick" to 132L,
            "snapshot_version" to store.currentVersion(),
            "blocks" to linkedMapOf(
                "truncated" to true,
                "skipped_unloaded_chunks" to 0,
                "blocks" to listOf(
                    linkedMapOf("pos" to linkedMapOf("x" to 2, "y" to 64, "z" to 0), "block_id" to "minecraft:dirt")
                )
            )
        )
        val bS1 = store.encodeIncrementalResponse(blocksId, 130L, null, true, blocksBase)
        val bRespUnloaded = store.encodeIncrementalResponse(blocksId, 131L, bS1["snapshot_id"] as String, true, blocksUnloaded)
        assertEquals(blocksUnloaded, ObservationStore.applyIncrementalResponse(bS1, bRespUnloaded))
        val bRespTrunc = store.encodeIncrementalResponse(blocksId, 132L, bS1["snapshot_id"] as String, true, blocksTruncated)
        assertEquals(blocksTruncated, ObservationStore.applyIncrementalResponse(bS1, bRespTrunc))

        // Window ID reuse / reload (extraEpoch mismatch -> full)
        val reusedEpoch = scopeIdentity(store.currentVersion(), extraEpoch = "gen=2|reload=1")
        val reloadEpoch = scopeIdentity(store.currentVersion(), extraEpoch = "gen=1|reload=2")
        val reusedResp = store.encodeIncrementalResponse(reusedEpoch, 140L, s1Id, true, fullBase)
        assertEquals("full", reusedResp["mode"])
        assertEquals("identity_mismatch", reusedResp["full_reason"])
        val reloadResp = store.encodeIncrementalResponse(reloadEpoch, 141L, s1Id, true, fullBase)
        assertEquals("full", reloadResp["mode"])
        assertEquals("identity_mismatch", reloadResp["full_reason"])

        // TTL expiry -> full
        val expiredResp = store.encodeIncrementalResponse(id, 100L + ObservationStore.DELTA_BASELINE_TTL_TICKS + 1L, s1Id, true, fullBase)
        assertEquals("full", expiredResp["mode"])
        assertEquals("expired_base", expiredResp["full_reason"])

        // LRU eviction -> full
        val evictStore = ObservationStore()
        val evictId = scopeIdentity(evictStore.currentVersion())
        val firstEvict = evictStore.encodeIncrementalResponse(evictId, 1L, null, true, fullBase)
        val firstEvictId = firstEvict["snapshot_id"] as String
        for (i in 1..ObservationStore.MAX_DELTA_BASELINES) {
            evictStore.encodeIncrementalResponse(evictId, 1L + i, null, true, fullBase)
        }
        val evictedResp = evictStore.encodeIncrementalResponse(evictId, 200L, firstEvictId, true, fullBase)
        assertEquals("full", evictedResp["mode"])
        assertEquals("missing_base", evictedResp["full_reason"])

        // Permission revocation (bumpVersion / invalidateAll) clears baselines immediately with zero leak
        val secretBase = menuPayload(200L, store.currentVersion(), listOf(slot(0, "minecraft:diamond", 64)))
        val secretS1 = store.encodeIncrementalResponse(scopeIdentity(store.currentVersion()), 200L, null, true, secretBase)
        val secretS1Id = secretS1["snapshot_id"] as String
        val newVer = store.bumpVersion()
        val redacted = menuPayload(201L, newVer, emptyList())
        val afterBump = store.encodeIncrementalResponse(scopeIdentity(newVer), 201L, secretS1Id, true, redacted)
        assertEquals("full", afterBump["mode"])
        assertFalse(afterBump.toString().contains("diamond"))
        assertEquals(redacted, ObservationStore.applyIncrementalResponse(secretS1, afterBump))

        // Stale identity from older policy version must not be cached and invalidateAll clears baselines
        val staleResp = store.encodeIncrementalResponse(scopeIdentity(newVer - 1L), 202L, null, true, secretBase)
        val staleId = staleResp["snapshot_id"] as String
        val postStale = store.encodeIncrementalResponse(scopeIdentity(newVer - 1L), 203L, staleId, true, redacted)
        assertEquals("full", postStale["mode"])
        assertEquals("policy_changed", postStale["full_reason"])

        val activeS1 = store.encodeIncrementalResponse(scopeIdentity(newVer), 204L, null, true, secretBase)
        val activeS1Id = activeS1["snapshot_id"] as String
        store.invalidateAll()
        val afterInvVer = store.currentVersion()
        val afterInv = store.encodeIncrementalResponse(scopeIdentity(afterInvVer), 205L, activeS1Id, true, redacted)
        assertEquals("full", afterInv["mode"])
        assertFalse(afterInv.toString().contains("diamond"))
    }

    @Test
    fun `inventory snapshot cache stays O1 on same-tick unchanged reads and rescans on tick or mutation`() {
        val cache = io.github.zhangshaozaici.geminiovo.control.ActionControl.InventorySnapshotCache()
        val uuid = java.util.UUID.randomUUID()
        var fpCalls = 0L
        var rebuildCalls = 0L

        fun read(tick: Long, timesChanged: Int, fpValue: Long): io.github.zhangshaozaici.geminiovo.control.ActionControl.InventorySnapshotCache.CachedSnapshot {
            return cache.getOrCompute(
                uuid,
                timesChanged,
                tick,
                {
                    fpCalls++
                    fpValue
                },
                { fp ->
                    rebuildCalls++
                    io.github.zhangshaozaici.geminiovo.control.ActionControl.InventorySnapshotCache.CachedSnapshot(
                        mapOf("minecraft:stone" to timesChanged),
                        emptyMap(),
                        timesChanged,
                        fp,
                        mapOf("minecraft:stone" to timesChanged),
                        emptyMap(),
                        35,
                        emptyMap(),
                        false,
                        tick
                    )
                }
            )
        }

        val first = read(tick = 10L, timesChanged = 1, fpValue = 111L)
        repeat(5) {
            val hit = read(tick = 10L, timesChanged = 1, fpValue = 111L)
            assertSame(first, hit)
        }
        assertEquals(1L, cache.scanCount)
        assertEquals(1L, fpCalls)
        assertEquals(1L, rebuildCalls)

        // New tick with unchanged timesChanged & fingerprint checks fingerprint once, reuses maps, then caches new tick
        val nextTick = read(tick = 11L, timesChanged = 1, fpValue = 111L)
        assertEquals(11L, nextTick.tick())
        assertEquals(2L, cache.scanCount)
        assertEquals(2L, fpCalls)
        assertEquals(1L, rebuildCalls)
        assertSame(nextTick, read(tick = 11L, timesChanged = 1, fpValue = 111L))
        assertEquals(2L, cache.scanCount)

        // Same tick with mutated timesChanged rescans and rebuilds immediately
        val mutated = read(tick = 11L, timesChanged = 2, fpValue = 222L)
        assertEquals(2, mutated.counts()["minecraft:stone"])
        assertEquals(3L, cache.scanCount)
        assertEquals(3L, fpCalls)
        assertEquals(2L, rebuildCalls)
    }

    @Test
    fun `local block snapshot incremental rebuild matches fresh full scan and preserves unknown across invalidations`() {
        val blocks = mutableMapOf<Triple<Int, Int, Int>, String>()
        val unloadedChunks = mutableSetOf<Long>()
        val protectedPos = mutableSetOf<BlockPosDto>()
        val scope = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope(
            "minecraft:overworld", BlockPosDto(15, 64, 15), 2, 2, emptySet()
        )
        blocks[Triple(14, 64, 14)] = "minecraft:stone"
        blocks[Triple(15, 64, 15)] = "minecraft:oak_log"
        blocks[Triple(16, 64, 15)] = "minecraft:iron_ore"
        blocks[Triple(16, 65, 16)] = "minecraft:chest"

        data class CRef(val cx: Int, val cz: Int)
        data class SRef(val cx: Int, val cz: Int, val sy: Int)

        val grid = object : io.github.zhangshaozaici.geminiovo.perception.WorldObservation.BlockScanGrid<CRef, SRef> {
            override fun minBuildHeight(): Int = 0
            override fun maxBuildHeight(): Int = 128
            override fun getLoadedChunk(cx: Int, cz: Int): CRef? =
                if (io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope.packChunkKey(cx, cz) in unloadedChunks) null else CRef(cx, cz)
            override fun sectionCount(chunk: CRef): Int = 8
            override fun sectionIndex(chunk: CRef, y: Int): Int = y shr 4
            override fun sectionBaseY(chunk: CRef, sectionIndex: Int): Int = sectionIndex shl 4
            override fun getSection(chunk: CRef, sectionIndex: Int): SRef = SRef(chunk.cx, chunk.cz, sectionIndex)
            override fun isSectionSkipped(section: SRef): Boolean = false
            override fun matchingBlockIdAt(section: SRef, localX: Int, localY: Int, localZ: Int): String? =
                blocks[Triple((section.cx shl 4) + localX, (section.sy shl 4) + localY, (section.cz shl 4) + localZ)]
            override fun isProtected(x: Int, y: Int, z: Int, blockId: String): Boolean =
                BlockPosDto(x, y, z) in protectedPos
            override fun hasNoProtections(): Boolean = protectedPos.isEmpty()
        }

        val store = ObservationStore()
        val v1 = store.currentVersion()
        val full0 = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, scope, v1, 10L, 512)
        val cacheKey = ObservationStore.LocalWatchCacheKey(scope.dimensionId(), scope.center(), scope.radius(), scope.verticalRadius(), scope.blockIds())
        store.putLocalWatchSnapshot(cacheKey, full0)
        assertEquals(1, store.localWatchCacheSize())

        // Single-position mutation matches fresh full scan and scans fewer chunks
        blocks[Triple(16, 64, 15)] = "minecraft:diamond_ore"
        val dirtyPos = setOf(BlockPosDto(16, 64, 15))
        val inc1 = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.rebuildLocalSnapshotIncremental(
            full0, grid, scope, v1, 11L, emptySet(), dirtyPos, 512
        )
        val fresh1 = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, scope, v1, 11L, 512)
        assertTrue(inc1.contentEquals(fresh1))
        assertTrue(inc1.scannedChunks() < fresh1.scannedChunks())

        // Chunk unload preserves unknown status and matches fresh full scan
        val chunk10 = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope.packChunkKey(1, 0)
        unloadedChunks += chunk10
        val incUnload = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.rebuildLocalSnapshotIncremental(
            inc1, grid, scope, v1, 12L, setOf(chunk10), emptySet(), 512
        )
        val freshUnload = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, scope, v1, 12L, 512)
        assertTrue(incUnload.contentEquals(freshUnload))
        assertTrue(incUnload.hasUnknown())
        assertTrue(chunk10 in incUnload.unloadedChunks())
        assertEquals(
            io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus.UNKNOWN,
            incUnload.evaluatePresent(setOf("minecraft:emerald_block"))
        )

        // Chunk reload clears unknown and matches fresh full scan
        unloadedChunks -= chunk10
        val incReload = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.rebuildLocalSnapshotIncremental(
            incUnload, grid, scope, v1, 13L, setOf(chunk10), emptySet(), 512
        )
        val freshReload = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, scope, v1, 13L, 512)
        assertTrue(incReload.contentEquals(freshReload))
        assertFalse(incReload.hasUnknown())

        // Protection added & revoked preserves protected status and returns UNKNOWN on policyVersion mismatch
        protectedPos += BlockPosDto(16, 65, 16)
        val v2 = store.bumpVersion()
        assertNull(store.getLocalWatchSnapshot(cacheKey))
        val incProt = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.rebuildLocalSnapshotIncremental(
            incReload, grid, scope, v2, 14L, setOf(chunk10), emptySet(), 512
        )
        val freshProt = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, scope, v2, 14L, 512)
        assertTrue(incProt.contentEquals(freshProt))
        assertEquals(
            io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus.UNKNOWN,
            incProt.evaluateChanged(incReload, emptySet())
        )
        assertEquals(
            io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus.UNKNOWN,
            incProt.evaluatePresent(setOf("minecraft:chest"))
        )

        // Moving query center drops out-of-scope entries and matches fresh full scan on new scope
        val movedScope = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope(
            "minecraft:overworld", BlockPosDto(17, 64, 15), 1, 1, emptySet()
        )
        val incMoved = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.rebuildLocalSnapshotIncremental(
            incProt, grid, movedScope, v2, 15L, emptySet(), emptySet(), 512
        )
        val freshMoved = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, movedScope, v2, 15L, 512)
        assertTrue(incMoved.contentEquals(freshMoved))
        assertFalse(BlockPosDto(14, 64, 14) in incMoved.knownBlocks())

        // Dimension invalidation & chunk invalidation only drop matching scope; eviction returns null (never empty)
        val netherKey = ObservationStore.LocalWatchCacheKey("minecraft:the_nether", BlockPosDto(0, 64, 0), 1, 1, emptySet())
        val netherScope = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope(
            "minecraft:the_nether", BlockPosDto(0, 64, 0), 1, 1, emptySet()
        )
        store.putLocalWatchSnapshot(cacheKey, incProt)
        store.putLocalWatchSnapshot(netherKey, io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, netherScope, v2, 15L, 64))
        store.invalidateLocalWatchDimension("minecraft:overworld")
        assertNull(store.getLocalWatchSnapshot(cacheKey))
        assertNotNull(store.getLocalWatchSnapshot(netherKey))

        // Chunk invalidation
        store.putLocalWatchSnapshot(cacheKey, incProt)
        store.invalidateLocalWatchChunk("minecraft:overworld", 1, 0)
        assertNull(store.getLocalWatchSnapshot(cacheKey))

        // LRU eviction beyond MAX_LOCAL_WATCH_SNAPSHOTS returns null on evicted key
        val evictKeys = (0..ObservationStore.MAX_LOCAL_WATCH_SNAPSHOTS).map { i ->
            val sc = io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope(
                "minecraft:the_nether", BlockPosDto(i * 4, 64, 0), 0, 0, emptySet()
            )
            val k = ObservationStore.LocalWatchCacheKey(sc.dimensionId(), sc.center(), 0, 0, emptySet())
            store.putLocalWatchSnapshot(k, io.github.zhangshaozaici.geminiovo.perception.WorldObservation.buildLocalSnapshot(grid, sc, v2, 20L + i, 16))
            k
        }
        assertNull(store.getLocalWatchSnapshot(evictKeys.first()))
        assertNotNull(store.getLocalWatchSnapshot(evictKeys.last()))
        assertTrue(store.localWatchCacheSize() <= ObservationStore.MAX_LOCAL_WATCH_SNAPSHOTS)
    }
}
