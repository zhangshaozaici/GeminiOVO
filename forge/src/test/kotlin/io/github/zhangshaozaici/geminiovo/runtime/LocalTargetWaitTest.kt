package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalTargetEvalResult
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchMode
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchProbe
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchSpec
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.BlockScanGrid
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalBlockSnapshot
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.LocalWatchScope
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.WatchEvalStatus
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID
import kotlin.math.ceil

/**
 * Offline tests for Ticket #68: bounded generic local target wait (hybrid dirty-mark + periodic recheck).
 *
 * Drives the real ActionRegistry -> ActionControl.onServerTick -> PlanEngine.tick -> ObservationStore
 * -> WorldObservation.LocalBlockSnapshot pipeline without live MinecraftServer/CompanionPlayer instances.
 * Offline results are separate from live Minecraft 1.20.1 acceptance.
 */
class LocalTargetWaitTest {

    @TempDir
    lateinit var dir: Path

    private fun parseSteps(json: String): List<PlanStepDto> =
        ServerRuntime.parseSteps(JsonParser.parseString("[$json]").asJsonArray)

    private class FakeWorld(
        val policy: AccessPolicy,
        val store: ObservationStore,
        var dimension: String = "minecraft:overworld"
    ) : LocalWatchProbe {
        private val blocks = mutableMapOf<Triple<Int, Int, Int>, String>()
        private val unloadedChunks = mutableSetOf<Long>()
        private val entities = mutableListOf<EntityFixture>()
        private val drops = mutableListOf<DropFixture>()

        data class EntityFixture(
            val uuid: String,
            val type: String,
            val pos: BlockPosDto,
            val dimension: String = "minecraft:overworld"
        )

        data class DropFixture(
            val uuid: String,
            val itemId: String,
            val tags: Set<String>,
            val pos: BlockPosDto,
            val dimension: String = "minecraft:overworld"
        )

        fun setBlock(x: Int, y: Int, z: Int, blockId: String?) {
            val key = Triple(x, y, z)
            if (blockId == null || blockId == "minecraft:air") blocks.remove(key)
            else blocks[key] = blockId
        }

        fun setChunkLoaded(cx: Int, cz: Int, loaded: Boolean) {
            val key = LocalWatchScope.packChunkKey(cx, cz)
            if (loaded) unloadedChunks.remove(key) else unloadedChunks.add(key)
        }

        fun addEntity(uuid: String, type: String, pos: BlockPosDto, dim: String = dimension) {
            entities += EntityFixture(uuid, type, pos, dim)
        }

        fun addDrop(uuid: String, itemId: String, tags: Set<String>, pos: BlockPosDto, dim: String = dimension) {
            drops += DropFixture(uuid, itemId, tags, pos, dim)
        }

        private fun blockIdAt(dim: String, x: Int, y: Int, z: Int): String? {
            if (dim != dimension) return null
            return blocks[Triple(x, y, z)]
        }

        private fun realGrid(scope: LocalWatchScope): BlockScanGrid<ChunkRef, SectionRef> {
            val snap = policy.snapshotModifyForDimension(scope.dimensionId())
            val filter = scope.blockIds()
            return object : BlockScanGrid<ChunkRef, SectionRef> {
                override fun minBuildHeight(): Int = 0
                override fun maxBuildHeight(): Int = 128
                override fun getLoadedChunk(cx: Int, cz: Int): ChunkRef? =
                    if (LocalWatchScope.packChunkKey(cx, cz) in unloadedChunks) null else ChunkRef(cx, cz)
                override fun sectionCount(chunk: ChunkRef): Int = 8
                override fun sectionIndex(chunk: ChunkRef, y: Int): Int = y shr 4
                override fun sectionBaseY(chunk: ChunkRef, sectionIndex: Int): Int = sectionIndex shl 4
                override fun getSection(chunk: ChunkRef, sectionIndex: Int): SectionRef =
                    SectionRef(chunk.cx, chunk.cz, sectionIndex)
                override fun isSectionSkipped(section: SectionRef): Boolean = false
                override fun matchingBlockIdAt(section: SectionRef, localX: Int, localY: Int, localZ: Int): String? {
                    val x = (section.cx shl 4) + localX
                    val y = (section.sy shl 4) + localY
                    val z = (section.cz shl 4) + localZ
                    val id = blockIdAt(scope.dimensionId(), x, y, z) ?: return null
                    return if (filter.isEmpty() || id in filter) id else null
                }
                override fun isProtected(x: Int, y: Int, z: Int, blockId: String): Boolean = snap.isProtected(x, y, z)
                override fun hasNoProtections(): Boolean = snap.isEmpty
            }
        }

        private data class ChunkRef(val cx: Int, val cz: Int)
        private data class SectionRef(val cx: Int, val cz: Int, val sy: Int)

        override fun currentDimension(): String = dimension

        override fun policyVersion(): Long = store.currentVersion()

        override fun evaluateBlock(
            spec: LocalWatchSpec,
            previous: LocalBlockSnapshot?,
            dirtyChunks: Set<Long>?,
            dirtyPositions: Set<BlockPosDto>?,
            tick: Long,
            maxCellsBudget: Int
        ): LocalTargetEvalResult {
            val center = spec.center() ?: BlockPosDto(0, 64, 0)
            val scope = LocalWatchScope(spec.dimensionId(), center, spec.radius(), spec.radius(), spec.blockIds())
            val grid = realGrid(scope)
            val snapshot = if (previous == null || (dirtyChunks == null && dirtyPositions == null)) {
                WorldObservation.buildLocalSnapshot(grid, scope, policyVersion(), tick, maxCellsBudget)
            } else {
                WorldObservation.rebuildLocalSnapshotIncremental(
                    previous, grid, scope, policyVersion(), tick, dirtyChunks, dirtyPositions, maxCellsBudget
                )
            }
            val status = if ("block_changed" == spec.wakeType()) {
                if (previous == null) WatchEvalStatus.NOT_MATCHED
                else snapshot.evaluateChanged(previous, spec.blockIds())
            } else {
                snapshot.evaluatePresent(spec.blockIds())
            }
            return LocalTargetEvalResult(
                status,
                snapshot,
                "block_${status.name.lowercase()}",
                snapshot.cellsScanned(),
                snapshot.truncated(),
                snapshot.unloadedChunks().size,
                snapshot.protectedPositions().size,
                snapshot.knownBlocks().keys.firstOrNull(),
                snapshot.knownBlocks().values.firstOrNull()
            )
        }

        override fun evaluateEntity(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int): LocalTargetEvalResult {
            val center = spec.center() ?: BlockPosDto(0, 64, 0)
            val r = maxOf(1, spec.radius())
            val unloadedCount = ActionControl.countUnloadedChunks(center, r) { cx, cz ->
                LocalWatchScope.packChunkKey(cx, cz) !in unloadedChunks
            }
            if (unloadedCount >= ActionControl.totalChunksInRadius(center, r)) {
                return LocalTargetEvalResult(WatchEvalStatus.UNKNOWN, null, "chunk_unloaded", 0, false, unloadedCount, 0, null, null)
            }
            var scanned = 0
            var truncated = false
            for (e in entities) {
                if (e.dimension != spec.dimensionId()) continue
                if (LocalWatchScope.packChunkKey(e.pos.x() shr 4, e.pos.z() shr 4) in unloadedChunks) continue
                if (kotlin.math.abs(e.pos.x() - center.x()) > r
                    || kotlin.math.abs(e.pos.y() - center.y()) > r
                    || kotlin.math.abs(e.pos.z() - center.z()) > r
                ) continue
                if (scanned >= maxEntitiesBudget) {
                    truncated = true
                    break
                }
                scanned++
                val uuidMatch = spec.entityUuid() == null || spec.entityUuid().equals(e.uuid, ignoreCase = true)
                val typeMatch = spec.entityType() == null || spec.entityType().equals(e.type, ignoreCase = true)
                if (uuidMatch && typeMatch) {
                    return LocalTargetEvalResult(WatchEvalStatus.MATCHED, null, "entity_matched", scanned, false, unloadedCount, 0, e.pos, e.type)
                }
            }
            val status = ActionControl.resolveEntitySearchStatus(truncated, unloadedCount)
            val detail = if (!truncated && unloadedCount > 0) "chunk_unloaded" else "entity_${status.name.lowercase()}"
            return LocalTargetEvalResult(status, null, detail, scanned, truncated, unloadedCount, 0, null, null)
        }

        override fun evaluateDrop(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int): LocalTargetEvalResult {
            val center = spec.center() ?: BlockPosDto(0, 64, 0)
            val r = maxOf(1, spec.radius())
            val unloadedCount = ActionControl.countUnloadedChunks(center, r) { cx, cz ->
                LocalWatchScope.packChunkKey(cx, cz) !in unloadedChunks
            }
            if (unloadedCount >= ActionControl.totalChunksInRadius(center, r)) {
                return LocalTargetEvalResult(WatchEvalStatus.UNKNOWN, null, "chunk_unloaded", 0, false, unloadedCount, 0, null, null)
            }
            var scanned = 0
            var truncated = false
            for (d in drops) {
                if (d.dimension != spec.dimensionId()) continue
                if (LocalWatchScope.packChunkKey(d.pos.x() shr 4, d.pos.z() shr 4) in unloadedChunks) continue
                if (kotlin.math.abs(d.pos.x() - center.x()) > r
                    || kotlin.math.abs(d.pos.y() - center.y()) > r
                    || kotlin.math.abs(d.pos.z() - center.z()) > r
                ) continue
                if (scanned >= maxEntitiesBudget) {
                    truncated = true
                    break
                }
                scanned++
                val idOk = spec.itemId() == null || spec.itemId().equals(d.itemId, ignoreCase = true)
                val normTag = spec.itemTag()?.removePrefix("#")?.removePrefix("tag:")
                val tagOk = normTag == null || normTag in d.tags
                if (idOk && tagOk) {
                    return LocalTargetEvalResult(WatchEvalStatus.MATCHED, null, "drop_matched", scanned, false, unloadedCount, 0, d.pos, d.itemId)
                }
            }
            val status = ActionControl.resolveEntitySearchStatus(truncated, unloadedCount)
            val detail = if (!truncated && unloadedCount > 0) "chunk_unloaded" else "drop_${status.name.lowercase()}"
            return LocalTargetEvalResult(status, null, detail, scanned, truncated, unloadedCount, 0, null, null)
        }
    }

    private class Harness(
        dir: Path,
        mode: LocalWatchMode = LocalWatchMode.HYBRID,
        recheckInterval: Int = 5,
        maxCellsPerTick: Int = 512
    ) {
        val owners = OwnerRegistry(HomePaths(dir)).also { it.bind(UUID.randomUUID(), "Alice") }
        val policy = AccessPolicy()
        val store = ObservationStore()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val control = ActionControl(owners, policy, journal, executor) { type, fields ->
            events += type to fields
        }
        val world = FakeWorld(policy, store)
        val executedSteps = mutableListOf<Pair<Long, String>>()

        init {
            policy.addChangeListener(store::invalidateAll)
            executor.setRuntimeContext(null) { control.isStopped }
            control.setObservationStore(store)
            control.setLocalWatchProbeForTest(world)
            control.setLocalWatchMode(mode)
            control.setLocalWatchRecheckIntervalTicks(recheckInterval)
            control.setLocalWatchMaxCellsPerTick(maxCellsPerTick)
            control.setStepDriverForTest { _, _, step, tick ->
                if (step != null) {
                    executedSteps += tick to step.id()
                }
                ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "ok", null)
            }
        }

        fun submit(requestId: String, stepsJson: String, maxTicks: Int = 200): ActionControl.SubmitOutcome =
            control.submitPlan(
                "world-1", requestId, "local-wait",
                PlanBudgetDto(32, maxTicks, 0, 0, 0),
                ServerRuntime.parseSteps(JsonParser.parseString("[$stepsJson]").asJsonArray),
                true
            )

        fun tick(t: Long) {
            control.onServerTick(null, null, "world-1", t, null, null)
        }
    }

    private fun p95Micros(samplesNs: List<Long>): Double {
        if (samplesNs.isEmpty()) return 0.0
        val sorted = samplesNs.sorted()
        val idx = (ceil(sorted.size * 0.95).toInt() - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx] / 1000.0
    }

    @Test
    fun `ActionRegistry validates bounded local watch wait specs and rejects invalid or unbounded scopes`() {
        val validCases = listOf(
            """{"id":"w1","type":"wait","wake_on":"block_changed","pos":{"x":1,"y":64,"z":2},"radius":0,"ticks":20}""",
            """{"id":"w2","type":"wait","wake_on":"block_changed","pos":{"x":1,"y":64,"z":2},"radius":8,"block_ids":["minecraft:oak_log"],"max_wait_ticks":100}""",
            """{"id":"w3","type":"wait","wake_on":"block_present","pos":{"x":1,"y":64,"z":2},"radius":2,"block_ids":["minecraft:chest"],"ticks":40}""",
            """{"id":"w4","type":"wait","wake_on":"entity_present","entity_type":"minecraft:zombie","radius":16,"ticks":60}""",
            """{"id":"w5","type":"wait","wake_on":"entity_present","entity_uuid":"00000000-0000-0000-0000-000000000001","ticks":60}""",
            """{"id":"w6","type":"wait","wake_on":"drop_present","item_id":"minecraft:diamond","radius":8,"ticks":60}""",
            """{"id":"w7","type":"wait","wake_on":"drop_present","item_tag":"#minecraft:logs","radius":4,"max_wait_ticks":1200}""",
            """{"id":"w8","type":"wait","wake_on":"owner_nearby","range":6.0,"ticks":20}""",
            """{"id":"w9","type":"wait","wake_on":"menu_data_changed","ticks":20}""",
            """{"id":"w10","type":"wait","wake_on":"furnace_output_ready","ticks":20}""",
            """{"id":"w11","type":"wait","wake_on":"inventory_changed:minecraft:oak_log","ticks":20}""",
            """{"id":"w12","type":"wait","wake_on":"condition:owner_present","ticks":20}"""
        )
        for (json in validCases) {
            val step = parseSteps(json).single()
            assertNull(ActionRegistry.validate(step), "Expected valid: $json")
        }

        val invalidCases = listOf(
            """{"id":"i1","type":"wait","wake_on":"  ","ticks":10}""",
            """{"id":"i2","type":"wait","wake_on":"block_changed:","pos":{"x":0,"y":64,"z":0},"ticks":10}""",
            """{"id":"i3","type":"wait","wake_on":"block_changed","ticks":10}""",
            """{"id":"i4","type":"wait","wake_on":"block_changed","pos":{"x":0,"y":64,"z":0},"radius":9,"ticks":10}""",
            """{"id":"i5","type":"wait","wake_on":"block_changed","pos":{"x":0,"y":64,"z":0},"radius":-1,"ticks":10}""",
            """{"id":"i6","type":"wait","wake_on":"block_changed","pos":{"x":0,"y":64,"z":0},"ticks":1201}""",
            """{"id":"i7","type":"wait","wake_on":"block_changed","pos":{"x":0,"y":64,"z":0},"max_wait_ticks":1201}""",
            """{"id":"i8","type":"wait","wake_on":"block_changed","pos":{"x":0,"y":64,"z":0},"ticks":0}""",
            """{"id":"i9","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":1,"ticks":10}""",
            """{"id":"i10","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"block_ids":["#minecraft:logs"],"ticks":10}""",
            """{"id":"i11","type":"wait","wake_on":"entity_present","radius":6,"ticks":10}""",
            """{"id":"i12","type":"wait","wake_on":"entity_present","entity_type":"minecraft:zombie","radius":17,"ticks":10}""",
            """{"id":"i13","type":"wait","wake_on":"entity_present","entity_type":"minecraft:zombie","radius":0,"ticks":10}""",
            """{"id":"i14","type":"wait","wake_on":"drop_present","radius":17,"ticks":10}""",
            """{"id":"i15","type":"wait","wake_on":"drop_present","item_id":"minecraft:*","ticks":10}""",
            """{"id":"i16","type":"wait","wake_on":"drop_present","item_tag":"  ","ticks":10}"""
        )
        for (json in invalidCases) {
            val step = parseSteps(json).single()
            assertNotNull(ActionRegistry.validate(step), "Expected invalid: $json")
        }

        val desc = ActionRegistry.describeActions("wait")
        @Suppress("UNCHECKED_CAST")
        val actions = desc["actions"] as List<Map<String, Any?>>
        val optParams = actions.single()["optional_params"] as List<*>
        assertTrue(optParams.containsAll(listOf("pos", "radius", "block_ids", "entity_type", "item_id", "item_tag", "dimension_id")))
        assertEquals(29, ActionRegistry.allTypes().size)
    }

    @Test
    fun `distinguishes already present vs changed after registration, pre-reg events, duplicate events, and silent recheck`() {
        // 1. Already present on entry -> wakes immediately at tick 10 without retaining watcher
        val h1 = Harness(dir.resolve("present"))
        h1.world.setBlock(2, 64, 2, "minecraft:oak_log")
        h1.control.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
        val s1 = h1.submit(
            "r-present",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":2,"y":64,"z":2},"radius":1,"block_ids":["minecraft:oak_log"],"ticks":20},
               {"id":"next","type":"say","text":"found"}"""
        )
        assertTrue(s1.ok, s1.message)
        h1.tick(10L)
        assertEquals(JobStatus.COMPLETED, h1.control.queryJob(s1.jobId, null)!!.status())
        assertEquals(listOf(10L to "next"), h1.executedSteps)
        assertEquals(0, h1.control.activeLocalWatchCount)

        // 2. Event arriving BEFORE registration does NOT wake block_changed; duplicate post-reg events dedup to 1 scan
        val h2 = Harness(dir.resolve("changed"))
        h2.world.setBlock(2, 64, 2, "minecraft:stone")
        // Pre-registration change: must be baked into baseline, never trigger wake
        h2.world.setBlock(2, 64, 2, "minecraft:dirt")
        h2.control.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
        val s2 = h2.submit(
            "r-changed",
            """{"id":"w","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":0,"ticks":20},
               {"id":"next","type":"say","text":"changed"}"""
        )
        assertTrue(s2.ok, s2.message)
        h2.tick(10L)
        assertEquals(JobStatus.WAITING, h2.control.queryJob(s2.jobId, null)!!.status())
        assertEquals(1, h2.control.activeLocalWatchCount)
        assertEquals(1L, h2.control.localWatchTelemetry.totalDirtyEventsIgnoredPreReg())

        // No change on tick 11..13
        h2.tick(11L)
        h2.tick(12L)
        assertEquals(JobStatus.WAITING, h2.control.queryJob(s2.jobId, null)!!.status())
        val scansBeforeDup = h2.control.localWatchTelemetry.totalScans()

        // Burst of 5 duplicate dirty events for the exact same block on tick 13
        h2.world.setBlock(2, 64, 2, "minecraft:diamond_ore")
        repeat(5) {
            h2.control.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
        }
        h2.tick(13L)
        assertEquals(JobStatus.COMPLETED, h2.control.queryJob(s2.jobId, null)!!.status())
        assertEquals(listOf(13L to "next"), h2.executedSteps)
        assertEquals(scansBeforeDup + 1L, h2.control.localWatchTelemetry.totalScans())
        assertEquals(4L, h2.control.localWatchTelemetry.totalDirtyEventsDeduplicated())
        assertEquals(0, h2.control.activeLocalWatchCount)

        // 3. Silent change without event notification is caught by hybrid bounded periodic recheck
        val h3 = Harness(dir.resolve("silent"), mode = LocalWatchMode.HYBRID, recheckInterval = 4)
        h3.world.setBlock(3, 64, 3, "minecraft:wheat")
        val s3 = h3.submit(
            "r-silent",
            """{"id":"w","type":"wait","wake_on":"block_changed","pos":{"x":3,"y":64,"z":3},"radius":0,"ticks":20},
               {"id":"next","type":"say","text":"grew"}"""
        )
        h3.tick(10L)
        assertEquals(JobStatus.WAITING, h3.control.queryJob(s3.jobId, null)!!.status())
        // Mutate WITHOUT calling notifyLocalBlockChanged
        h3.world.setBlock(3, 64, 3, "minecraft:carrots")
        h3.tick(11L)
        h3.tick(12L)
        h3.tick(13L)
        assertEquals(JobStatus.WAITING, h3.control.queryJob(s3.jobId, null)!!.status())
        h3.tick(14L)
        assertEquals(JobStatus.COMPLETED, h3.control.queryJob(s3.jobId, null)!!.status())
        assertEquals(listOf(14L to "next"), h3.executedSteps)
        assertTrue(h3.control.localWatchTelemetry.totalPeriodicRechecks() >= 1L)
        assertEquals(0, h3.control.activeLocalWatchCount)
    }

    @Test
    fun `compares event-only, periodic-only, and hybrid prototypes on scans P95 model wakeups and success rate`() {
        data class ProtoMetrics(
            val mode: LocalWatchMode,
            val totalScans: Long,
            val totalCells: Long,
            val maxSingleTickCells: Long,
            val p95Us: Double,
            val modelWakeups: Int,
            val successes: Int,
            val totalCases: Int
        )

        fun runSuite(mode: LocalWatchMode): ProtoMetrics {
            val scenarios = listOf(
                Triple("event_change", true, 3L),
                Triple("silent_change", false, 3L),
                Triple("event_burst_dup", true, 6L),
                Triple("quiet_then_silent", false, 12L)
            )
            var scans = 0L
            var cells = 0L
            var maxCells = 0L
            var wakeups = 0
            var okCount = 0
            val samples = mutableListOf<Long>()

            for ((name, notify, changeAtOffset) in scenarios) {
                val h = Harness(
                    dir.resolve("bench_${mode.name}_$name"),
                    mode = mode,
                    recheckInterval = 5,
                    maxCellsPerTick = 512
                )
                h.world.setBlock(2, 64, 2, "minecraft:stone")
                val sub = h.submit(
                    "r-${mode.name}-$name",
                    """{"id":"w","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":1,"ticks":20},
                       {"id":"after","type":"say","text":"go"}"""
                )
                assertTrue(sub.ok, sub.message)
                val startTick = 100L
                h.tick(startTick)
                for (offset in 1L..20L) {
                    val t = startTick + offset
                    if (offset == changeAtOffset) {
                        h.world.setBlock(2, 64, 2, "minecraft:gold_block")
                        if (notify) {
                            val dupCount = if (name == "event_burst_dup") 5 else 1
                            repeat(dupCount) {
                                h.control.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
                            }
                        }
                    }
                    h.tick(t)
                    val snap = h.control.queryJob(sub.jobId, null)!!
                    if (snap.status().isSettled || snap.status() == JobStatus.PAUSED) break
                }
                val finalSnap = h.control.queryJob(sub.jobId, null)!!
                val tel = h.control.localWatchTelemetry
                scans += tel.totalScans()
                cells += tel.totalCellsOrEntitiesScanned()
                maxCells = maxOf(maxCells, tel.maxSingleTickScanned())
                samples += tel.tickDurationsNs()
                wakeups += finalSnap.metrics().modelWakeups()
                if (finalSnap.status() == JobStatus.COMPLETED) okCount++
                assertEquals(0, h.control.activeLocalWatchCount, "Watcher leaked in $mode/$name")
            }
            return ProtoMetrics(mode, scans, cells, maxCells, p95Micros(samples), wakeups, okCount, scenarios.size)
        }

        val eventOnly = runSuite(LocalWatchMode.EVENT_ONLY)
        val periodicOnly = runSuite(LocalWatchMode.PERIODIC_ONLY)
        val hybrid = runSuite(LocalWatchMode.HYBRID)

        for (m in listOf(eventOnly, periodicOnly, hybrid)) {
            println(
                "local-wait-bench mode=${m.mode} scans=${m.totalScans} cells=${m.totalCells} " +
                    "maxTickCells=${m.maxSingleTickCells} p95Us=${"%.2f".format(m.p95Us)} " +
                    "modelWakeups=${m.modelWakeups} success=${m.successes}/${m.totalCases}"
            )
        }

        // Event-only misses silent changes without notifications; periodic-only & hybrid achieve 4/4
        assertEquals(2, eventOnly.successes)
        assertEquals(4, periodicOnly.successes)
        assertEquals(4, hybrid.successes)
        // Bounded per-tick cap respected and zero extra polling model wakeups (1 initial submission wakeup per job)
        assertTrue(hybrid.maxSingleTickCells <= 512L)
        assertEquals(4, hybrid.modelWakeups)
        // Hybrid does fewer or equal scans than periodic-only on event-driven cases
        assertTrue(hybrid.totalScans <= periodicOnly.totalScans + 2L)
    }

    @Test
    fun `preserves unknown status across chunk unload dimension change protection revocation and truncation`() {
        // 1. Chunk unload inside scope -> UNKNOWN_EFFECTS on timeout, NEVER BUDGET_EXHAUSTED/absent
        val hUnload = Harness(dir.resolve("unload"))
        hUnload.world.setChunkLoaded(1, 0, false)
        val sUnload = hUnload.submit(
            "r-unload",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":15,"y":64,"z":0},"radius":2,"block_ids":["minecraft:chest"],"ticks":3}"""
        )
        for (t in 10L..14L) hUnload.tick(t)
        val qUnload = hUnload.control.queryJob(sUnload.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qUnload.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qUnload.pauseReason())
        assertTrue(qUnload.detail().contains("unloaded", ignoreCase = true), qUnload.detail())
        assertEquals(0, hUnload.control.activeLocalWatchCount)

        // 2. Dimension change mid-wait -> immediately pauses UNKNOWN_EFFECTS without leaking watcher
        val hDim = Harness(dir.resolve("dim"))
        hDim.world.setBlock(2, 64, 2, "minecraft:stone")
        val sDim = hDim.submit(
            "r-dim",
            """{"id":"w","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":0,"ticks":20}"""
        )
        hDim.tick(10L)
        assertEquals(JobStatus.WAITING, hDim.control.queryJob(sDim.jobId, null)!!.status())
        hDim.world.dimension = "minecraft:the_nether"
        hDim.control.notifyDimensionChanged("minecraft:the_nether")
        hDim.tick(11L)
        val qDim = hDim.control.queryJob(sDim.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qDim.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qDim.pauseReason())
        assertEquals(0, hDim.control.activeLocalWatchCount)

        // 3. Protection revocation mid-wait -> must NOT emit fake block_changed wake; pauses UNKNOWN_EFFECTS
        val hProt = Harness(dir.resolve("prot"))
        hProt.world.setBlock(2, 64, 2, "minecraft:diamond_block")
        val sProt = hProt.submit(
            "r-prot",
            """{"id":"w","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":0,"ticks":20},
               {"id":"next","type":"say","text":"should_not_run"}"""
        )
        hProt.tick(10L)
        assertEquals(JobStatus.WAITING, hProt.control.queryJob(sProt.jobId, null)!!.status())
        hProt.policy.setPrivateChest("minecraft:overworld", BlockPosDto(2, 64, 2))
        hProt.tick(11L)
        val qProt = hProt.control.queryJob(sProt.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qProt.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qProt.pauseReason())
        assertTrue(hProt.executedSteps.isEmpty())
        assertEquals(0, hProt.control.activeLocalWatchCount)

        // 4. Truncated scan due to per-tick cell cap -> stays UNKNOWN, never fabricates absent
        val hTrunc = Harness(dir.resolve("trunc"), maxCellsPerTick = 16)
        val sTrunc = hTrunc.submit(
            "r-trunc",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":4,"block_ids":["minecraft:emerald_block"],"ticks":2}"""
        )
        for (t in 10L..13L) hTrunc.tick(t)
        val qTrunc = hTrunc.control.queryJob(sTrunc.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qTrunc.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qTrunc.pauseReason())
        assertTrue(qTrunc.detail().contains("truncated", ignoreCase = true), qTrunc.detail())
        assertTrue(hTrunc.control.localWatchTelemetry.maxSingleTickScanned() <= 16L)
        assertEquals(0, hTrunc.control.activeLocalWatchCount)
    }

    @Test
    fun `reuses generic wait mechanism across target types and terminates cleanly on timeout stop and plan_modify`() {
        // 1. Swapping target types: entity_present -> drop_present -> block_present in one plan
        val hSwap = Harness(dir.resolve("swap"))
        val sSwap = hSwap.submit(
            "r-swap",
            """{"id":"w_ent","type":"wait","wake_on":"entity_present","entity_type":"minecraft:villager","pos":{"x":0,"y":64,"z":0},"radius":8,"ticks":20},
               {"id":"w_drop","type":"wait","wake_on":"drop_present","item_tag":"#minecraft:logs","pos":{"x":0,"y":64,"z":0},"radius":8,"ticks":20},
               {"id":"w_blk","type":"wait","wake_on":"block_present","pos":{"x":1,"y":64,"z":0},"radius":0,"block_ids":["minecraft:gold_block"],"ticks":20},
               {"id":"done","type":"say","text":"all_seen"}"""
        )
        hSwap.tick(10L)
        assertEquals(JobStatus.WAITING, hSwap.control.queryJob(sSwap.jobId, null)!!.status())
        hSwap.world.addEntity("e-1", "minecraft:villager", BlockPosDto(3, 64, 0))
        hSwap.control.notifyLocalEntityChanged("minecraft:overworld", BlockPosDto(3, 64, 0))
        hSwap.tick(11L)
        assertEquals(JobStatus.WAITING, hSwap.control.queryJob(sSwap.jobId, null)!!.status())
        hSwap.world.addDrop("d-1", "minecraft:oak_log", setOf("minecraft:logs"), BlockPosDto(2, 64, 0))
        hSwap.control.notifyLocalEntityChanged("minecraft:overworld", BlockPosDto(2, 64, 0))
        hSwap.tick(12L)
        assertEquals(JobStatus.WAITING, hSwap.control.queryJob(sSwap.jobId, null)!!.status())
        hSwap.world.setBlock(1, 64, 0, "minecraft:gold_block")
        hSwap.control.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(1, 64, 0))
        hSwap.tick(13L)
        assertEquals(JobStatus.COMPLETED, hSwap.control.queryJob(sSwap.jobId, null)!!.status())
        assertEquals(listOf(13L to "done"), hSwap.executedSteps)
        assertEquals(0, hSwap.control.activeLocalWatchCount)

        // 2. Timeout terminates stale wait with zero further scans
        val hTimeout = Harness(dir.resolve("timeout"))
        val sTimeout = hTimeout.submit(
            "r-timeout",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":1,"block_ids":["minecraft:beacon"],"ticks":3}"""
        )
        for (t in 10L..14L) hTimeout.tick(t)
        val qTimeout = hTimeout.control.queryJob(sTimeout.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qTimeout.status())
        assertEquals(PauseReason.BUDGET_EXHAUSTED, qTimeout.pauseReason())
        assertEquals(0, hTimeout.control.activeLocalWatchCount)
        val scansAtTimeout = hTimeout.control.localWatchTelemetry.totalScans()
        for (t in 15L..25L) hTimeout.tick(t)
        assertEquals(scansAtTimeout, hTimeout.control.localWatchTelemetry.totalScans())

        // 3. stop immediately terminates active wait with zero further scans
        val hStop = Harness(dir.resolve("stop"))
        val sStop = hStop.submit(
            "r-stop",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":1,"block_ids":["minecraft:beacon"],"ticks":50}"""
        )
        hStop.tick(10L)
        assertEquals(1, hStop.control.activeLocalWatchCount)
        hStop.control.triggerStop("owner stop", 11L, null)
        assertEquals(0, hStop.control.activeLocalWatchCount)
        assertEquals(JobStatus.STOPPED, hStop.control.queryJob(sStop.jobId, null)!!.status())
        val scansAtStop = hStop.control.localWatchTelemetry.totalScans()
        for (t in 12L..25L) hStop.tick(t)
        assertEquals(scansAtStop, hStop.control.localWatchTelemetry.totalScans())

        // 4. plan_modify terminates unstarted/replaced wait watcher with zero scans for stale step
        val hMod = Harness(dir.resolve("modify"))
        val sMod = hMod.submit(
            "r-mod",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":1,"block_ids":["minecraft:beacon"],"ticks":50}"""
        )
        val modRes = hMod.control.modifyPlan(
            sMod.jobId, 1,
            parseSteps("""{"id":"say_now","type":"say","text":"replaced"}""")
        )
        assertTrue(modRes.ok, modRes.message)
        assertEquals(0, hMod.control.activeLocalWatchCount)
        hMod.tick(10L)
        assertEquals(JobStatus.COMPLETED, hMod.control.queryJob(sMod.jobId, null)!!.status())
        assertEquals(0L, hMod.control.localWatchTelemetry.totalScans())
        assertEquals(listOf(10L to "say_now"), hMod.executedSteps)

        // 5. plan_modify during active wait immediately drops old planRev watcher
        val hModActive = Harness(dir.resolve("modify_active"))
        val sModActive = hModActive.submit(
            "r-mod-active",
            """{"id":"w","type":"wait","wake_on":"block_present","pos":{"x":0,"y":64,"z":0},"radius":1,"block_ids":["minecraft:beacon"],"ticks":50},
               {"id":"tail1","type":"say","text":"old"}"""
        )
        hModActive.tick(10L)
        assertEquals(1, hModActive.control.activeLocalWatchCount)
        val modActive = hModActive.control.modifyPlan(
            sModActive.jobId, 1,
            parseSteps("""{"id":"tail2","type":"say","text":"new"}""")
        )
        assertTrue(modActive.ok, modActive.message)
        assertEquals(0, hModActive.control.activeLocalWatchCount)
        assertEquals(false, hModActive.control.hasActiveLocalWatch())
    }

    @Test
    fun `entity and drop watches treat unloaded neighbor chunk as UNKNOWN when unmatched and MATCHED when found`() {
        // Direct multi-chunk coverage helper check across chunk boundary x=15 -> x=16 (chunks 0 and 1).
        val loadedOnlyCenter = { cx: Int, cz: Int -> cx == 0 && cz == 0 }
        assertEquals(2, ActionControl.totalChunksInRadius(BlockPosDto(15, 64, 8), 2))
        assertEquals(1, ActionControl.countUnloadedChunks(BlockPosDto(15, 64, 8), 2, loadedOnlyCenter))
        assertEquals(WatchEvalStatus.UNKNOWN, ActionControl.resolveEntitySearchStatus(false, 1))
        assertEquals(WatchEvalStatus.NOT_MATCHED, ActionControl.resolveEntitySearchStatus(false, 0))
        assertEquals(WatchEvalStatus.UNKNOWN, ActionControl.resolveEntitySearchStatus(true, 0))

        // entity_present: neighbor chunk (1, 0) unloaded, no entity in loaded chunk (0, 0) -> UNKNOWN_EFFECTS
        val hEntUnknown = Harness(dir.resolve("ent_neighbor_unknown"))
        hEntUnknown.world.setChunkLoaded(1, 0, false)
        assertEquals(false, hEntUnknown.control.hasActiveLocalWatch())
        val sEntUnknown = hEntUnknown.submit(
            "r-ent-unknown",
            """{"id":"w","type":"wait","wake_on":"entity_present","entity_type":"minecraft:villager","pos":{"x":15,"y":64,"z":8},"radius":2,"ticks":3}"""
        )
        hEntUnknown.tick(10L)
        assertEquals(true, hEntUnknown.control.hasActiveLocalWatch())
        for (t in 11L..14L) hEntUnknown.tick(t)
        val qEntUnknown = hEntUnknown.control.queryJob(sEntUnknown.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qEntUnknown.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qEntUnknown.pauseReason())
        assertTrue(qEntUnknown.detail().contains("unloaded", ignoreCase = true), qEntUnknown.detail())
        assertEquals(false, hEntUnknown.control.hasActiveLocalWatch())

        // entity_present: neighbor chunk (1, 0) unloaded, matching entity IS in loaded chunk (0, 0) -> MATCHED
        val hEntMatch = Harness(dir.resolve("ent_neighbor_match"))
        hEntMatch.world.setChunkLoaded(1, 0, false)
        hEntMatch.world.addEntity("v-1", "minecraft:villager", BlockPosDto(14, 64, 8))
        val sEntMatch = hEntMatch.submit(
            "r-ent-match",
            """{"id":"w","type":"wait","wake_on":"entity_present","entity_type":"minecraft:villager","pos":{"x":15,"y":64,"z":8},"radius":2,"ticks":3}"""
        )
        hEntMatch.tick(10L)
        assertEquals(JobStatus.COMPLETED, hEntMatch.control.queryJob(sEntMatch.jobId, null)!!.status())

        // drop_present: neighbor chunk (1, 0) unloaded, no drop in loaded chunk (0, 0) -> UNKNOWN_EFFECTS
        val hDropUnknown = Harness(dir.resolve("drop_neighbor_unknown"))
        hDropUnknown.world.setChunkLoaded(1, 0, false)
        val sDropUnknown = hDropUnknown.submit(
            "r-drop-unknown",
            """{"id":"w","type":"wait","wake_on":"drop_present","item_id":"minecraft:diamond","pos":{"x":15,"y":64,"z":8},"radius":2,"ticks":3}"""
        )
        for (t in 10L..14L) hDropUnknown.tick(t)
        val qDropUnknown = hDropUnknown.control.queryJob(sDropUnknown.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qDropUnknown.status())
        assertEquals(PauseReason.UNKNOWN_EFFECTS, qDropUnknown.pauseReason())
        assertTrue(qDropUnknown.detail().contains("unloaded", ignoreCase = true), qDropUnknown.detail())

        // drop_present: neighbor chunk (1, 0) unloaded, matching drop IS in loaded chunk (0, 0) -> MATCHED
        val hDropMatch = Harness(dir.resolve("drop_neighbor_match"))
        hDropMatch.world.setChunkLoaded(1, 0, false)
        hDropMatch.world.addDrop("d-1", "minecraft:diamond", emptySet(), BlockPosDto(15, 64, 8))
        val sDropMatch = hDropMatch.submit(
            "r-drop-match",
            """{"id":"w","type":"wait","wake_on":"drop_present","item_id":"minecraft:diamond","pos":{"x":15,"y":64,"z":8},"radius":2,"ticks":3}"""
        )
        hDropMatch.tick(10L)
        assertEquals(JobStatus.COMPLETED, hDropMatch.control.queryJob(sDropMatch.jobId, null)!!.status())
    }
}
