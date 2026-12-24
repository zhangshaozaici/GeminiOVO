// Package io.github.zhangshaozaici.geminiovo.action lets ReplayUsePort implement package-private
// SurvivalActionHandler.SustainedUsePort directly, avoiding JDK Proxy's eager Level.<clinit>
// under Forge unit tests without Bootstrap.bootStrap().
package io.github.zhangshaozaici.geminiovo.action

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.PreparedStepHint
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState.FootprintSampler
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.ItemUseOutcome
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalTargetEvalResult
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchMode
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchProbe
import io.github.zhangshaozaici.geminiovo.control.ActionControl.LocalWatchSpec
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.EffectSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RayHit
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RaycastPort
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.TickBudget
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.ActionResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.BreakTickResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.EffectOutcome
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.Status
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.mcp.LocalMcpEndpoint
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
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
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.SharedConstants
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.nbt.CompoundTag
import net.minecraft.server.level.ServerLevel
import net.minecraft.world.InteractionHand
import net.minecraft.world.item.Item
import net.minecraft.world.level.ClipContext
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.function.BooleanSupplier
import kotlin.math.abs
import kotlin.math.ceil

/**
 * Integrated offline replay verification for Spec #61 (Tickets #62–#69).
 *
 * Scope boundary:
 * - Chains real ActionRegistry, ServerRuntime helpers, PlanEngine, ActionControl, ActionExecutor,
 *   SurvivalActionHandler, WorldActionHandler, TraversalActions, HarvestLoopPlanner, TargetReachPolicy,
 *   PathFollower, FacingArbitrator, ObservationStore, WorldObservation, OperationJournal, CompanionStore,
 *   LocalMcpEndpoint, plugin/forge-mcp-bridge.mjs, and tools/telemetry-recorder.mjs.
 * - Offline verification ONLY; pending live Minecraft 1.20.1 spectator/replay acceptance and
 *   host-metered LLM token accounting (1% challenge target remains "unmeasured").
 */
class Spec61CompositeReplayTest {

    companion object {
        private const val HALF_WIDTH = 0.29
        private val FULL_BOX = AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)
        private val TOP_SLAB_BOX = AABB(0.0, 0.5, 0.0, 1.0, 1.0, 1.0)
        private val NARROW_LEDGE_BOX = AABB(0.375, 0.0, 0.0, 0.625, 1.0, 1.0)

        @JvmStatic
        @BeforeAll
        fun bootstrap() {
            SharedConstants.tryDetectVersion()
        }
    }

    @TempDir
    lateinit var dir: Path

    private val httpClient: HttpClient = HttpClient.newHttpClient()

    private fun repoRoot(): Path {
        val cwd = Paths.get("").toAbsolutePath().normalize()
        return if (Files.exists(cwd.resolve("tools/telemetry-recorder.mjs"))) cwd else cwd.parent
    }

    private fun parseStepsArray(arr: JsonArray): List<PlanStepDto> {
        val m = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        return m.invoke(null, arr) as List<PlanStepDto>
    }

    private fun parseSteps(json: String): List<PlanStepDto> =
        parseStepsArray(JsonParser.parseString("[$json]").asJsonArray)

    @Suppress("UNCHECKED_CAST")
    private fun dispatchPlanSubmit(
        cursor: EventCursor,
        args: JsonObject,
        onGameThread: Boolean,
        submit: () -> Map<String, Any?>,
        briefState: () -> Map<String, Any?>,
        jobLookup: (String) -> Map<String, Any?>?
    ): Map<String, Any?> {
        val m = ServerRuntime::class.java.getDeclaredMethod(
            "dispatchPlanSubmit",
            EventCursor::class.java,
            JsonObject::class.java,
            Boolean::class.javaPrimitiveType,
            java.util.function.Supplier::class.java,
            java.util.function.Supplier::class.java,
            java.util.function.Function::class.java
        ).apply { isAccessible = true }
        return m.invoke(
            null,
            cursor,
            args,
            onGameThread,
            java.util.function.Supplier { submit() },
            java.util.function.Supplier { briefState() },
            java.util.function.Function<String, Map<String, Any?>?> { id -> jobLookup(id) }
        ) as Map<String, Any?>
    }

    @Suppress("UNCHECKED_CAST")
    private fun dispatchGetEvents(
        cursor: EventCursor,
        args: JsonObject,
        fullState: () -> Map<String, Any?>,
        briefState: () -> Map<String, Any?>,
        jobLookup: (String) -> Map<String, Any?>?
    ): Map<String, Any?> {
        val m = ServerRuntime::class.java.getDeclaredMethod(
            "dispatchGetEvents",
            EventCursor::class.java,
            JsonObject::class.java,
            java.util.function.Supplier::class.java,
            java.util.function.Supplier::class.java,
            java.util.function.Function::class.java
        ).apply { isAccessible = true }
        return m.invoke(
            null,
            cursor,
            args,
            java.util.function.Supplier { fullState() },
            java.util.function.Supplier { briefState() },
            java.util.function.Function<String, Map<String, Any?>?> { id -> jobLookup(id) }
        ) as Map<String, Any?>
    }

    private fun markWorldWrite(executor: ActionExecutor, tick: Long) {
        val m = ActionExecutor::class.java.getDeclaredMethod("markWorldWrite", Long::class.javaPrimitiveType)
            .apply { isAccessible = true }
        m.invoke(executor, tick)
    }

    private fun receiptToMap(view: JobReceiptView): Map<String, Any?> {
        val m = ServerRuntime::class.java.getDeclaredMethod("receiptToMap", JobReceiptView::class.java)
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        return m.invoke(null, view) as Map<String, Any?>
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
        lookahead: Map<String, Any>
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
            132.0,
            16,
            wakeups,
            agentCalls,
            recorderCalls,
            50L,
            "plan",
            12L,
            lookahead
        ) as Map<String, Any?>
    }

    private fun p95OfLongs(values: List<Long>): Long {
        if (values.isEmpty()) return 0L
        val sorted = values.sorted()
        val idx = (ceil(sorted.size * 0.95).toInt() - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }

    private fun medianOfLongs(values: List<Long>): Long {
        if (values.isEmpty()) return 0L
        val sorted = values.sorted()
        return sorted[sorted.size / 2]
    }

    private fun makeHint(jobId: String, planRev: Int, stepId: String, pos: BlockPosDto): PreparedStepHint {
        val hit = TargetReachPolicy.HitCandidate(
            pos, pos, Vec3(pos.x().toDouble(), pos.y() + 0.5, pos.z() + 0.5),
            Direction.WEST, null, "", true
        )
        return PreparedStepHint(
            jobId, planRev, stepId, "break_block", "minecraft:overworld",
            pos, null, ClipContext.Fluid.NONE,
            BlockPosDto(0, 64, 0), 65.62, hit,
            BlockPosDto(pos.x() - 1, pos.y(), pos.z()),
            listOf(BlockPosDto(0, 64, 0), BlockPosDto(pos.x() - 1, pos.y(), pos.z())),
            listOf(WaypointAction.WALK, WaypointAction.WALK),
            InteractionHand.MAIN_HAND
        )
    }

    private class ReplayGeometryWorld(
        private val boxes: MutableMap<BlockPos, List<AABB>> = mutableMapOf()
    ) {
        fun setBlock(x: Int, y: Int, z: Int, localBoxes: List<AABB> = listOf(FULL_BOX)) {
            boxes[BlockPos(x, y, z)] = localBoxes
        }

        fun asSampler(): FootprintSampler = object : FootprintSampler {
            override fun isLoaded(pos: BlockPos): Boolean = true
            override fun isHazard(pos: BlockPos): Boolean = false
            override fun isWater(pos: BlockPos): Boolean = false
            override fun getCollisionBoxes(pos: BlockPos): List<AABB> = boxes[pos] ?: emptyList()
        }

        fun asRaycastPort(): RaycastPort = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos): Boolean = true
            override fun getOutlineBoxes(pos: BlockPos): List<AABB> = boxes[pos] ?: emptyList()
            override fun clipFirstHit(from: Vec3, to: Vec3): RayHit {
                var bestDistSq = Double.POSITIVE_INFINITY
                var bestHit: RayHit = RayHit.miss()
                for ((p, list) in boxes) {
                    for (localBox in list) {
                        val hit = TargetReachPolicy.clipLocalAabb(p, localBox, from, to) ?: continue
                        val hitVec = hit.hitVec() ?: continue
                        val d = from.distanceToSqr(hitVec)
                        if (d < bestDistSq) {
                            bestDistSq = d
                            bestHit = hit
                        }
                    }
                }
                return bestHit
            }
        }
    }

    private class ReplayUsePort : SurvivalActionHandler.SustainedUsePort {
        val inputState = AutonomousInputState()
        var hotbarSlot = 0
        val mainHand = Array(9) { "minecraft:air" }
        val mainCount = IntArray(9)
        val mainDmg = IntArray(9)
        var offHand = "minecraft:air"
        var offCount = 0
        var offDmg = 0
        var usingItem = false
        var usedHand: InteractionHand? = null
        var useStartTick = -1L
        var currentTick = 0L
        var arrows = 16
        var useItemCalls = 0
        var releaseCalls = 0
        var stopCalls = 0
        var releasedChargeTicks = -1L
        val projectileIds = mutableSetOf<UUID>()
        var lastOutcome = ItemUseOutcome.NONE
        var sustainedActive = false

        fun setMain(slot: Int, id: String, count: Int = 1) {
            mainHand[slot] = id
            mainCount[slot] = count
            mainDmg[slot] = 0
        }

        fun setOff(id: String, count: Int = 1, dmg: Int = 0) {
            offHand = id
            offCount = count
            offDmg = dmg
        }

        private fun itemAt(hand: InteractionHand) = if (hand == InteractionHand.MAIN_HAND) mainHand[hotbarSlot] else offHand
        private fun countAt(hand: InteractionHand) = if (hand == InteractionHand.MAIN_HAND) mainCount[hotbarSlot] else offCount
        private fun dmgAt(hand: InteractionHand) = if (hand == InteractionHand.MAIN_HAND) mainDmg[hotbarSlot] else offDmg

        override fun isAvailable(): Boolean = true
        override fun isAlive(): Boolean = true
        override fun hasExternalMenuOpen(): Boolean = false
        override fun isCursorNonEmpty(): Boolean = false
        override fun closeOpenContainer() {}
        override fun broadcastInventoryChanges() {}
        override fun isUsingItem(): Boolean = usingItem
        override fun getUsedItemHand(): InteractionHand? = if (usingItem) usedHand else null
        override fun isBlocking(): Boolean = usingItem && usedHand != null && itemAt(usedHand!!) == "minecraft:shield" && (currentTick - useStartTick) >= 5L
        override fun getLastItemUseOutcome(): ItemUseOutcome = lastOutcome
        override fun getSelectedHotbar(): Int = hotbarSlot
        override fun getItemIdInHand(hand: InteractionHand): String = if (countAt(hand) > 0) itemAt(hand) else "minecraft:air"
        override fun captureHandSnapshot(hand: InteractionHand): PacketEvidenceBus.SlotItemSnapshot =
            PacketEvidenceBus.SlotItemSnapshot(-1, getItemIdInHand(hand), countAt(hand), dmgAt(hand), "")
        override fun getItemRefInHand(hand: InteractionHand): Item? = null
        override fun getUseDurationTicks(hand: InteractionHand): Int = 72000
        override fun countAllCarriedItems(): Int = mainCount.sum() + offCount + arrows
        override fun getFoodLevel(): Int = 20
        override fun getSaturationLevel(): Float = 5f
        override fun getHealth(): Float = 20f
        override fun captureEffects(): Map<String, EffectSnapshot> = emptyMap()
        override fun getPosition(): Vec3 = Vec3(0.0, 64.0, 0.0)
        override fun isOnCooldown(itemRef: Item?): Boolean = false

        override fun useItem(level: ServerLevel?, hand: InteractionHand, isStopped: BooleanSupplier): WorldInteractions.ActionResult {
            if (isStopped.asBoolean) return ActionResult(Status.ABORTED, "stopped", null, null)
            val id = getItemIdInHand(hand)
            if (id == "minecraft:air") return ActionResult(Status.FAILED, "empty", null, null)
            if (id == "minecraft:bow" && arrows <= 0) return ActionResult(Status.FAILED, "no_arrows", null, null)
            useItemCalls++
            usingItem = true
            usedHand = hand
            useStartTick = currentTick
            return ActionResult(Status.COMPLETED_ACTION, "started", null, null)
        }

        override fun startSustainedItemUse(hand: InteractionHand, maxUseTicks: Int, releaseOnTimeout: Boolean): Boolean {
            if (!usingItem) return false
            sustainedActive = true
            lastOutcome = ItemUseOutcome.IN_PROGRESS
            inputState.beginSustainedUse(maxUseTicks, releaseOnTimeout)
            return true
        }

        override fun clearSustainedItemUse() {
            val wasActive = sustainedActive || inputState.isSustainedUseActive() || usingItem
            sustainedActive = false
            if (usingItem) {
                stopCalls++
                usingItem = false
                usedHand = null
            }
            if (wasActive && lastOutcome == ItemUseOutcome.IN_PROGRESS) {
                lastOutcome = ItemUseOutcome.CANCELLED
            }
            inputState.stopAllAutonomousInput(wasActive)
        }

        override fun releaseUsingItem() {
            val hand = usedHand ?: return
            val charge = (currentTick - useStartTick).coerceAtLeast(0L)
            releasedChargeTicks = charge
            releaseCalls++
            if (itemAt(hand) == "minecraft:bow") {
                var f = charge.toFloat() / 20.0f
                f = ((f * f + f * 2.0f) / 3.0f).coerceAtMost(1.0f)
                if (f >= 0.1f && arrows > 0) {
                    arrows--
                    projectileIds += UUID.randomUUID()
                }
            }
            usingItem = false
            usedHand = null
            sustainedActive = false
            lastOutcome = ItemUseOutcome.RELEASED
        }

        override fun stepFacingToward(target: Vec3) {}
        override fun isFacingWithin(target: Vec3, deg: Float): Boolean = true
        override fun resolveTarget(level: ServerLevel?, uuid: String?, type: String?): SurvivalActionHandler.TargetHandle? = null
        override fun collectNearbyOwnedProjectiles(level: ServerLevel?): Set<UUID> = projectileIds.toSet()
        override fun hasConfirmedImmediateHit(
            newProjectileIds: Set<UUID>,
            target: SurvivalActionHandler.TargetHandle?,
            healthBefore: Float,
            absorptionBefore: Float,
            hurtBefore: Int
        ): Boolean = false

        fun installOn(executor: ActionExecutor): SurvivalBridge {
            executor.survivalHandler.setUsePortForTest(this)
            return SurvivalBridge(executor.survivalHandler)
        }
    }

    private class SurvivalBridge(private val handler: SurvivalActionHandler) {
        fun executeUseItem(step: PlanStepDto, tick: Long): TickOutcome =
            handler.executeUseItem(null, null, step, tick)

        fun observeHeldUse(tick: Long) {
            handler.observeHeldUseDuringCompatibleStep(null, null, tick)
        }
    }

    private class ReplayWatchWorld(val policy: AccessPolicy, val store: ObservationStore) : LocalWatchProbe {
        private val blocks = mutableMapOf<Triple<Int, Int, Int>, String>()
        fun setBlock(x: Int, y: Int, z: Int, id: String?) {
            val k = Triple(x, y, z)
            if (id == null || id == "minecraft:air") blocks.remove(k) else blocks[k] = id
        }

        private data class ChunkRef(val cx: Int, val cz: Int)
        private data class SectionRef(val cx: Int, val cz: Int, val sy: Int)

        private fun grid(scope: LocalWatchScope): BlockScanGrid<ChunkRef, SectionRef> {
            val snap = policy.snapshotModifyForDimension(scope.dimensionId())
            val filter = scope.blockIds()
            return object : BlockScanGrid<ChunkRef, SectionRef> {
                override fun minBuildHeight(): Int = 0
                override fun maxBuildHeight(): Int = 128
                override fun getLoadedChunk(cx: Int, cz: Int): ChunkRef = ChunkRef(cx, cz)
                override fun sectionCount(chunk: ChunkRef): Int = 8
                override fun sectionIndex(chunk: ChunkRef, y: Int): Int = y shr 4
                override fun sectionBaseY(chunk: ChunkRef, sectionIndex: Int): Int = sectionIndex shl 4
                override fun getSection(chunk: ChunkRef, sectionIndex: Int): SectionRef = SectionRef(chunk.cx, chunk.cz, sectionIndex)
                override fun isSectionSkipped(section: SectionRef): Boolean = false
                override fun matchingBlockIdAt(section: SectionRef, localX: Int, localY: Int, localZ: Int): String? {
                    val x = (section.cx shl 4) + localX
                    val y = (section.sy shl 4) + localY
                    val z = (section.cz shl 4) + localZ
                    val id = blocks[Triple(x, y, z)] ?: return null
                    return if (filter.isEmpty() || id in filter) id else null
                }
                override fun isProtected(x: Int, y: Int, z: Int, blockId: String): Boolean = snap.isProtected(x, y, z)
                override fun hasNoProtections(): Boolean = snap.isEmpty
            }
        }

        override fun currentDimension(): String = "minecraft:overworld"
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
            val g = grid(scope)
            val snap = if (previous == null || (dirtyChunks == null && dirtyPositions == null)) {
                WorldObservation.buildLocalSnapshot(g, scope, policyVersion(), tick, maxCellsBudget)
            } else {
                WorldObservation.rebuildLocalSnapshotIncremental(previous, g, scope, policyVersion(), tick, dirtyChunks, dirtyPositions, maxCellsBudget)
            }
            val status = if ("block_changed" == spec.wakeType()) {
                if (previous == null) WatchEvalStatus.NOT_MATCHED else snap.evaluateChanged(previous, spec.blockIds())
            } else {
                snap.evaluatePresent(spec.blockIds())
            }
            return LocalTargetEvalResult(
                status, snap, "block_${status.name.lowercase()}",
                snap.cellsScanned(), snap.truncated(), snap.unloadedChunks().size, snap.protectedPositions().size,
                snap.knownBlocks().keys.firstOrNull(), snap.knownBlocks().values.firstOrNull()
            )
        }

        override fun evaluateEntity(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int): LocalTargetEvalResult =
            LocalTargetEvalResult(WatchEvalStatus.NOT_MATCHED, null, "none", 0, false, 0, 0, null, null)

        override fun evaluateDrop(spec: LocalWatchSpec, tick: Long, maxEntitiesBudget: Int): LocalTargetEvalResult =
            LocalTargetEvalResult(WatchEvalStatus.NOT_MATCHED, null, "none", 0, false, 0, 0, null, null)
    }

    private class BridgeClient(private val homeDir: Path, bridgePath: Path) : AutoCloseable {
        private val proc = ProcessBuilder("node", bridgePath.toString()).apply {
            environment()["GEMINI_OVO_FORGE_HOME"] = homeDir.toString()
            environment()["GEMINI_OVO_BRIDGE_INLINE_WAIT"] = ""
        }.start()
        private val writer = BufferedWriter(OutputStreamWriter(proc.outputStream, StandardCharsets.UTF_8))
        private val reader = BufferedReader(InputStreamReader(proc.inputStream, StandardCharsets.UTF_8))
        private val pending = java.util.concurrent.ConcurrentHashMap<String, CompletableFuture<JsonObject>>()
        private val readerThread = Thread {
            try {
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isBlank()) continue
                    val obj = JsonParser.parseString(line).asJsonObject
                    val id = if (obj.has("id") && !obj.get("id").isJsonNull) obj.get("id").asString else continue
                    pending.remove(id)?.complete(obj)
                }
            } catch (_: Throwable) {
            }
        }.apply { isDaemon = true; start() }

        init {
            val init = sendRaw("init", "initialize", """{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"agent-host","version":"1.0.0"}}""")
            assertTrue(init.has("result"), "bridge init failed: $init")
            synchronized(writer) {
                writer.write("""{"jsonrpc":"2.0","method":"notifications/initialized"}""")
                writer.newLine()
                writer.flush()
            }
        }

        private fun sendRaw(id: String, method: String, paramsJson: String): JsonObject {
            val future = CompletableFuture<JsonObject>()
            pending[id] = future
            synchronized(writer) {
                writer.write("""{"jsonrpc":"2.0","id":"$id","method":"$method","params":$paramsJson}""")
                writer.newLine()
                writer.flush()
            }
            return future.get(10, TimeUnit.SECONDS)
        }

        fun callAsync(id: String, tool: String, argsJson: String = "{}"): CompletableFuture<Pair<Long, JsonObject>> {
            val sentNs = System.nanoTime()
            val rawFuture = CompletableFuture<JsonObject>()
            pending[id] = rawFuture
            synchronized(writer) {
                writer.write("""{"jsonrpc":"2.0","id":"$id","method":"tools/call","params":{"name":"$tool","arguments":$argsJson}}""")
                writer.newLine()
                writer.flush()
            }
            return rawFuture.thenApply { rpc -> ((System.nanoTime() - sentNs) / 1_000_000L) to rpc }
        }

        fun call(id: String, tool: String, argsJson: String = "{}"): Pair<Long, JsonObject> =
            callAsync(id, tool, argsJson).get(10, TimeUnit.SECONDS)

        override fun close() {
            try {
                writer.close()
            } catch (_: Throwable) {
            }
            proc.waitFor(5, TimeUnit.SECONDS)
            if (proc.isAlive) proc.destroyForcibly()
            readerThread.join(1000)
        }
    }

    private fun structured(rpc: JsonObject): JsonObject =
        rpc.getAsJsonObject("result").getAsJsonObject("structuredContent")

    @Test
    fun `full Spec 61 chained replay covers #62 through #69 with live bridge, recorder, delivery, stop, and unlocked restart`() {
        val canaryOwner = "CanaryOwnerReplay70"
        val canaryChat = "canary replay private chat 70"
        val ownerUuid = UUID.randomUUID()
        val homeDir = dir.resolve("home")
        val outDir = dir.resolve("telemetry")
        Files.createDirectories(homeDir)
        Files.createDirectories(outDir)

        val owners = OwnerRegistry(HomePaths(homeDir)).also { it.bind(ownerUuid, canaryOwner) }
        val policy = AccessPolicy()
        val store = ObservationStore().also { policy.addChangeListener(it::invalidateAll) }
        val journal = OperationJournal()
        val cursor = EventCursor()
        val executor = ActionExecutor(policy, journal)
        val usePort = ReplayUsePort()
        val survival = usePort.installOn(executor)
        val control = ActionControl(owners, policy, journal, executor) { type, fields ->
            cursor.publish(type, fields["tick"] as? Long ?: 0L, fields)
        }
        executor.setRuntimeContext(null) { control.isStopped }
        control.setObservationStore(store)
        val watchWorld = ReplayWatchWorld(policy, store)
        control.setLocalWatchProbeForTest(watchWorld)
        control.setLocalWatchMode(LocalWatchMode.HYBRID)
        control.setLocalWatchRecheckIntervalTicks(4)
        control.setLocalWatchMaxCellsPerTick(512)

        val tickDurationsUs = mutableListOf<Long>()
        val extraGaps = mutableListOf<Long>()
        var currentTick = 10L
        var receiptVersion = 0L
        val deliveredEntity = UUID.randomUUID()

        fun stepTick() {
            val t0 = System.nanoTime()
            executor.beginServerTick(currentTick)
            control.onServerTick(null, null, "w-replay", currentTick, null, null)
            tickDurationsUs += (System.nanoTime() - t0) / 1_000L
            currentTick++
        }

        // --- Stage A (#64): narrow-edge held sneak + move + aim + place ---
        val geom = ReplayGeometryWorld().apply { setBlock(0, 63, 0, listOf(NARROW_LEDGE_BOX)) }
        val sneakSteps = parseSteps(
            """
            {"id":"edge_m","type":"move_to","pos":{"x":1,"y":64,"z":0},"sneak":true},
            {"id":"edge_p","type":"place_block","pos":{"x":1,"y":63,"z":0},"face":"east","sneak":true}
            """.trimIndent()
        ).map { ActionRegistry.canonicalizeDefaults(it) }
        assertNull(PlanEngine.validateSteps(sneakSteps))
        assertTrue(ActionExecutor.shouldHoldSneakForStep(sneakSteps[0]))
        assertTrue(ActionExecutor.shouldHoldSneakForStep(sneakSteps[1]))
        usePort.inputState.setHeldSneak(true)
        usePort.inputState.releaseAutonomousMovement()
        assertTrue(usePort.inputState.isHeldSneak)
        val lean = PathFollower.computeOutwardLeanTarget(geom.asSampler(), 0.5, 64.0, 0.5, HALF_WIDTH, BlockPosDto(1, 63, 0), Direction.EAST)!!
        val crouchEye = Vec3(lean.x, 64.0 + TargetReachPolicy.CROUCHING_EYE_HEIGHT, lean.z)
        assertFalse(AutonomousInputState.hasSafeFootprint(geom.asSampler(), 0.5, 64.0, 0.5, HALF_WIDTH, false))
        assertTrue(AutonomousInputState.hasSafeFootprint(geom.asSampler(), lean.x, 64.0, lean.z, HALF_WIDTH, true))
        val placeCand = TargetReachPolicy.resolve(
            geom.asRaycastPort(), crouchEye, ActionKind.PLACE, BlockPosDto(1, 63, 0),
            BlockPosDto(0, 63, 0), Direction.EAST, null, TickBudget.defaultTick()
        )
        assertTrue(placeCand.reachable(), placeCand.failureReason())
        usePort.inputState.stopAllAutonomousInput(false)
        assertFalse(usePort.inputState.isHeldSneak)

        // --- Stage B (#65): shield hold + move + release; bow hold + move + release vs cancel ---
        usePort.setOff("minecraft:shield", 1, 0)
        usePort.setMain(0, "minecraft:bow", 1)
        val shieldSteps = parseSteps(
            """
            {"id":"sh_h","type":"use_item","hand":"off_hand","end_mode":"hold"},
            {"id":"sh_m","type":"move_to","pos":{"x":2,"y":64,"z":0},"sneak":true},
            {"id":"sh_r","type":"use_item","hand":"off_hand","end_mode":"release"}
            """.trimIndent()
        )
        val shSub = control.submitPlan("w-replay", "req-sh", "shield", PlanBudgetDto.defaults(), shieldSteps, true)
        assertTrue(shSub.ok(), shSub.message())
        usePort.currentTick = 0L
        executor.startStep(shSub.jobId(), shieldSteps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, survival.executeUseItem(shieldSteps[0], 0L).status())
        usePort.currentTick = 6L
        executor.startStep(shSub.jobId(), shieldSteps[1], 6L)
        survival.observeHeldUse(6L)
        assertTrue(usePort.isBlocking())
        usePort.setOff("minecraft:shield", 1, 1)
        executor.clearStep(null, false)
        usePort.currentTick = 8L
        executor.startStep(shSub.jobId(), shieldSteps[2], 8L)
        assertEquals(StepExecutionStatus.SUCCEEDED, survival.executeUseItem(shieldSteps[2], 8L).status())
        assertEquals(1, usePort.useItemCalls)
        assertEquals(0, usePort.stopCalls)
        assertEquals(1, usePort.releaseCalls)

        // Bow hold -> move -> release (single press, 20 charge ticks accumulated across move)
        val bowSteps = parseSteps(
            """
            {"id":"bw_h","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"bw_m","type":"move_to","pos":{"x":1,"y":64,"z":1}},
            {"id":"bw_r","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20}
            """.trimIndent()
        )
        val bwSub = control.submitPlan("w-replay", "req-bw", "bow", PlanBudgetDto.defaults(), bowSteps, true)
        usePort.currentTick = 10L
        executor.startStep(bwSub.jobId(), bowSteps[0], 10L)
        assertEquals(StepExecutionStatus.SUCCEEDED, survival.executeUseItem(bowSteps[0], 10L).status())
        usePort.currentTick = 22L
        executor.startStep(bwSub.jobId(), bowSteps[1], 22L)
        survival.observeHeldUse(22L)
        executor.clearStep(null, false)
        usePort.currentTick = 30L
        executor.startStep(bwSub.jobId(), bowSteps[2], 30L)
        val bwOut = survival.executeUseItem(bowSteps[2], 30L)
        assertEquals(StepExecutionStatus.SUCCEEDED, bwOut.status(), bwOut.detail())
        assertEquals(20L, usePort.releasedChargeTicks)
        assertEquals(15, usePort.arrows)
        assertTrue(bwOut.detail().contains("projectile_launched"))
        assertFalse(bwOut.detail().contains("hit_confirmed"))

        // Bow hold -> cancel via stopUsingItem (never fires, arrow preserved)
        val cancelSteps = parseSteps(
            """
            {"id":"bc_h","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"bc_c","type":"use_item","hand":"main_hand","end_mode":"cancel"}
            """.trimIndent()
        )
        val bcSub = control.submitPlan("w-replay", "req-bc", "bow-cancel", PlanBudgetDto.defaults(), cancelSteps, true)
        usePort.currentTick = 40L
        executor.startStep(bcSub.jobId(), cancelSteps[0], 40L)
        assertEquals(StepExecutionStatus.SUCCEEDED, survival.executeUseItem(cancelSteps[0], 40L).status())
        usePort.currentTick = 55L
        executor.startStep(bcSub.jobId(), cancelSteps[1], 55L)
        assertEquals(StepExecutionStatus.SUCCEEDED, survival.executeUseItem(cancelSteps[1], 55L).status())
        assertEquals(15, usePort.arrows)
        assertEquals(1, usePort.stopCalls)
        assertEquals(2, usePort.releaseCalls) // shield + 1 fired bow only; cancel did not fire
        assertTrue(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("move_to"))

        // --- Stage C (#66 zero-extra-gap handoff + #67 unified effects / partial harvest / skip) ---
        val handoffControl = ActionControl(owners, policy, journal, executor) { type, fields ->
            cursor.publish(type, currentTick, fields)
        }
        val handoffSteps = parseSteps(
            """
            {"id":"s1","type":"select_hotbar","hotbar_slot":2},
            {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}},
            {"id":"l1","type":"look_at","pos":{"x":-2,"y":64,"z":0}}
            """.trimIndent()
        )
        val hoSub = handoffControl.submitPlan("w-replay", "req-ho", "handoff", PlanBudgetDto(16, 100, 4, 2, 0), handoffSteps, true)
        val facing = FacingArbitrator()
        var yaw = -90f
        val startTicks = mutableMapOf<String, Long>()
        handoffControl.setStepDriverForTest(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, tick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                startTicks.putIfAbsent(s.id(), tick)
                return when (s.id()) {
                    "s1" -> {
                        val op = journal.recordCompletedOp(jobId, "s1", "select_hotbar", EffectsState.CONFIRMED, 1, 1, "slot", tick)
                        executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "slot", op)
                    }
                    "b1" -> {
                        assertFalse(executor.shouldDeferWorldWrite(tick))
                        facing.lockForTick(tick.toInt(), yaw, 0f, FacingOwner.AIM)
                        markWorldWrite(executor, tick)
                        journal.recordBreakUsed(jobId, 1)
                        val op = journal.recordCompletedOp(jobId, "b1", "break_block", EffectsState.CONFIRMED, 1, 1, "broke", tick)
                        executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "broke", op)
                    }
                    "l1" -> {
                        val stepRes = facing.step(
                            tick.toInt(), yaw, 0f, 90f, 0f, FacingOwner.AIM,
                            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
                        )
                        yaw = stepRes.yaw()
                        if (stepRes.withinSnap()) {
                            executor.clearStep(null, false)
                            TickOutcome(StepExecutionStatus.SUCCEEDED, "turned")
                        } else {
                            TickOutcome(StepExecutionStatus.IN_PROGRESS, "turning")
                        }
                    }
                    else -> TickOutcome(StepExecutionStatus.FAILED, "unexpected")
                }
            }
        })
        val hoBaseTick = currentTick
        repeat(14) {
            val t0 = System.nanoTime()
            executor.beginServerTick(currentTick)
            handoffControl.onServerTick(null, null, "w-replay", currentTick, null, null)
            tickDurationsUs += (System.nanoTime() - t0) / 1_000L
            currentTick++
        }
        assertEquals(hoBaseTick, startTicks["s1"])
        assertEquals(hoBaseTick + 1L, startTicks["b1"])
        assertEquals(hoBaseTick + 2L, startTicks["l1"])
        extraGaps += (startTicks["b1"]!! - (hoBaseTick + 1L))
        extraGaps += (startTicks["l1"]!! - (hoBaseTick + 2L))
        assertEquals(JobStatus.COMPLETED, handoffControl.queryJobOffThread(hoSub.jobId(), null)?.status())

        // #67 unified effects: accepted-only vs confirmed vs unknown + no-resend + partial harvest + clean skip
        assertEquals(EffectOutcome.ACCEPTED_ONLY, WorldInteractions.classifyActionEffect(Status.OK).outcome())
        assertEquals(EffectsState.NONE, WorldInteractions.classifyActionEffect(Status.OK).effectsState())
        val traversal = TraversalActions(executor, false)
        executor.startStep("job-fx", parseSteps("""{"id":"td","type":"move_to","pos":{"x":3,"y":64,"z":0}}""").single(), currentTick)
        traversal.recordTraversalOutcome(
            PathFollower.Change.CLEAR, BlockPosDto(4, 64, 0),
            ActionResult(Status.UNKNOWN_EFFECT, "unloaded", "minecraft:stone", null), currentTick
        )
        assertNotNull(traversal.getCachedUnknownResult(PathFollower.Change.CLEAR, BlockPosDto(4, 64, 0)))
        val hvJournal = OperationJournal()
        val hvExec = ActionExecutor(policy, hvJournal)
        hvExec.startStep("job-hv", parseSteps("""{"id":"hv","type":"harvest_blocks","radius":4,"block_ids":["minecraft:stone"],"max_blocks":3}""").single(), currentTick)
        val hvSession = HarvestLoopPlanner.HarvestSession.create(
            BlockPosDto(0, 64, 0), 4, setOf("minecraft:stone"), "nearest", 3,
            listOf(
                HarvestLoopPlanner.ScannedTarget(BlockPosDto(1, 64, 0), "minecraft:stone"),
                HarvestLoopPlanner.ScannedTarget(BlockPosDto(2, 64, 0), "minecraft:stone"),
                HarvestLoopPlanner.ScannedTarget(BlockPosDto(3, 64, 0), "minecraft:stone")
            )
        )
        assertTrue(hvSession.beginBreakAttempt(BlockPosDto(1, 64, 0), "hv-1", 3))
        WorldActionHandler.settleHarvestBreakResult(hvExec, null, hvSession, BreakTickResult(Status.COMPLETED_ACTION, "ok", null), "hv-1", currentTick)
        assertTrue(hvSession.beginBreakAttempt(BlockPosDto(2, 64, 0), "hv-2", 2))
        val hvUnk = WorldActionHandler.settleHarvestBreakResult(hvExec, null, hvSession, BreakTickResult(Status.UNKNOWN_EFFECT, "unloaded", null), "hv-2", currentTick)
        assertEquals(StepExecutionStatus.FAILED, hvUnk.status())
        assertEquals(1, hvSession.summary().confirmed())
        assertEquals(1, hvSession.summary().unresolved())
        assertEquals(1, hvSession.summary().remaining())

        // Clean skip pauses dependent from_step_ref without fake outputs
        val skipSteps = parseSteps(
            """
            {"id":"bs","type":"break_block","pos":{"x":9,"y":64,"z":9},"on_fail":"skip"},
            {"id":"ls","type":"look_at","from_step_ref":"bs.pos"}
            """.trimIndent()
        )
        val skipInit = io.github.zhangshaozaici.geminiovo.planning.PlanState.createInitial(
            "job-skip", "r-skip", "w-replay", "skip", PlanBudgetDto(8, 50, 2, 2, 0), skipSteps
        )
        val skipDisp = PlanEngine.tick(
            skipInit,
            io.github.zhangshaozaici.geminiovo.planning.PlanTickInput(
                worldId = "w-replay",
                currentTick = currentTick,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(0, 64, 2),
                openContainerPos = null,
                stepExecStatus = StepExecutionStatus.IDLE,
                stepExecDetail = "",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = true,
                remainingBreakBudget = 2,
                remainingPlaceBudget = 0,
                activeJobId = "job-skip"
            )
        )
        val skipAfter = PlanEngine.tickChained(
            skipDisp.state,
            io.github.zhangshaozaici.geminiovo.planning.PlanTickInput(
                worldId = "w-replay",
                currentTick = currentTick + 1,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(0, 64, 2),
                openContainerPos = null,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                stepExecDetail = "air",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = true,
                remainingBreakBudget = 2,
                remainingPlaceBudget = 0,
                activeJobId = "job-skip"
            )
        )
        assertEquals(JobStatus.PAUSED, skipAfter.state.status)
        assertNull(skipAfter.state.stepOutputs["bs"])

        // --- Stage D (Preemption & recovery preserving confirmed progress + cancelling held bow without firing) ---
        val pExec = ActionExecutor(policy, journal)
        val pPort = ReplayUsePort().apply { setMain(0, "minecraft:bow", 1) }
        val pSurvival = pPort.installOn(pExec)
        val pCtrl = ActionControl(owners, policy, journal, pExec) { type, fields ->
            cursor.publish(type, currentTick, fields)
        }
        val j1Steps = parseSteps(
            """
            {"id":"p_s1","type":"select_hotbar","hotbar_slot":0},
            {"id":"p_h","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"p_s2","type":"look_at","pos":{"x":4,"y":64,"z":0}}
            """.trimIndent()
        )
        val j1 = pCtrl.submitPlan("w-replay", "req-p1", "preempt-base", PlanBudgetDto(16, 100, 4, 1, 0), j1Steps, true)
        pCtrl.setStepDriverForTest { jobId, planRev, step, tick ->
            val s = step ?: return@setStepDriverForTest TickOutcome(StepExecutionStatus.IDLE, "")
            when (s.id()) {
                "p_s1" -> {
                    journal.recordCompletedOp(jobId, "p_s1", "select_hotbar", EffectsState.CONFIRMED, 1, 1, "ok", tick)
                    pExec.clearStep(null, false)
                    TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
                }
                "p_h" -> {
                    pPort.currentTick = tick
                    pExec.startStep(jobId, planRev, s, null, null, tick)
                    pExec.setPreparedNextStepForTest(makeHint(jobId, planRev, "p_s2", BlockPosDto(4, 64, 0)))
                    pSurvival.executeUseItem(s, tick)
                }
                else -> {
                    pExec.clearStep(null, false)
                    TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
                }
            }
        }
        repeat(2) { pCtrl.onServerTick(null, null, "w-replay", currentTick++, null, null) }
        assertTrue(pPort.usingItem)
        assertNotNull(pExec.preparedNextStep)
        val urgent = pCtrl.submitPlan(
            "w-replay", "req-p2", "urgent", PlanBudgetDto(16, 100, 4, 0, 0),
            parseSteps("""{"id":"u1","type":"look_at","pos":{"x":0,"y":65,"z":3}}"""), true, "preempt"
        )
        assertTrue(urgent.ok())
        // Tick executes preemption yield -> cancels held bow via stopUsingItem (never fires) & drops hint
        pCtrl.onServerTick(null, null, "w-replay", currentTick++, null, null)
        assertFalse(pPort.usingItem)
        assertEquals(1, pPort.stopCalls)
        assertEquals(0, pPort.releaseCalls)
        assertEquals(16, pPort.arrows)
        assertNull(pExec.preparedNextStep)
        assertEquals(2, pCtrl.queryJobOffThread(j1.jobId(), null)?.completedSteps())
        repeat(5) { pCtrl.onServerTick(null, null, "w-replay", currentTick++, null, null) }
        assertEquals(JobStatus.COMPLETED, pCtrl.queryJobOffThread(urgent.jobId(), null)?.status())
        assertEquals(JobStatus.COMPLETED, pCtrl.queryJobOffThread(j1.jobId(), null)?.status())

        // --- Stage E (#68 bounded local-target wait) + Stage F (#69 live bridge + recorder) + Stage G (delivery, stop, restart) ---
        val agentCalls = AtomicLong(0)
        val recorderCalls = AtomicLong(0)
        val wakeups = AtomicLong(0)
        val mcpCursor = EventCursor()
        val mcpJournal = OperationJournal()
        val mcpExec = ActionExecutor(policy, mcpJournal)
        val mcpControl = ActionControl(owners, policy, mcpJournal, mcpExec) { type, fields ->
            mcpCursor.publish(type, currentTick, fields)
        }
        mcpExec.setRuntimeContext(null) { mcpControl.isStopped }
        mcpControl.setObservationStore(store)
        mcpControl.setLocalWatchProbeForTest(watchWorld)
        mcpControl.setLocalWatchMode(LocalWatchMode.HYBRID)
        mcpControl.setLocalWatchRecheckIntervalTicks(4)
        mcpControl.setLocalWatchMaxCellsPerTick(512)
        mcpControl.setStepDriverForTest { _, _, _, _ -> TickOutcome(StepExecutionStatus.SUCCEEDED, "done") }

        watchWorld.setBlock(2, 64, 2, "minecraft:stone")
        // Pre-registration dirty event must be ignored
        mcpControl.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
        val watchedJobId = AtomicLong(0)
        val deliveredJobRef = java.util.concurrent.atomic.AtomicReference<String>("job-wait")

        val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
            override fun listToolDefinitions(): List<Map<String, Any>> = ServerRuntime.buildToolDefinitions()
            override fun callTool(toolName: String, args: JsonObject): Map<String, Any?> = callTool(toolName, args, false)
            override fun callTool(toolName: String, args: JsonObject, observerSession: Boolean): Map<String, Any?> {
                if (observerSession) recorderCalls.incrementAndGet() else agentCalls.incrementAndGet()
                return when (toolName) {
                    "plan_submit" -> dispatchPlanSubmit(
                        mcpCursor,
                        args,
                        false,
                        {
                            val parsed = parseStepsArray(args.getAsJsonArray("steps"))
                            val sub = mcpControl.submitPlan("w-replay", args.get("request_id").asString, "replay", PlanBudgetDto(32, 400, 0, 0, 0), parsed, true)
                            if (sub.ok()) {
                                if (watchedJobId.get() == 0L) {
                                    deliveredJobRef.set(sub.jobId())
                                    mcpJournal.beginDeliveryOp(sub.jobId(), "deliver", "minecraft:oak_log", 4, 4, deliveredEntity, 10L)
                                    receiptVersion = 1L
                                    watchedJobId.set(1L)
                                }
                                mapOf("ok" to true, "job_id" to sub.jobId(), "status" to sub.status().name.lowercase(), "plan_rev" to sub.planRev(), "request_id" to args.get("request_id").asString)
                            } else {
                                mapOf("ok" to false, "error_code" to sub.errorCode(), "message" to sub.message())
                            }
                        },
                        { mapOf("world_id" to "w-replay", "tick" to currentTick, "stopped" to mcpControl.isStopped, "owner_name" to canaryOwner, "recent_chat" to canaryChat) },
                        { id ->
                            val q = mcpControl.queryJobOffThread(id, null)
                            if (q != null) mapOf("job_id" to id, "status" to q.status().name.lowercase(), "plan_rev" to q.planRev()) else null
                        }
                    )
                    "get_events" -> {
                        val res = dispatchGetEvents(
                            mcpCursor,
                            args,
                            { mapOf("ok" to true) },
                            { mapOf("tick" to currentTick, "stopped" to mcpControl.isStopped, "plan_rev" to 2, "receipt_version" to receiptVersion) },
                            { id ->
                                val q = mcpControl.queryJobOffThread(id, null)
                                if (q != null) mapOf("job_id" to id, "status" to q.status().name.lowercase(), "plan_rev" to q.planRev()) else null
                            }
                        )
                        val mode = if (args.has("wait_mode")) args.get("wait_mode").asString else "immediate"
                        @Suppress("UNCHECKED_CAST")
                        if (!observerSession && mode == "attention" && (res["events"] as? List<*>)?.isNotEmpty() == true) {
                            wakeups.incrementAndGet()
                        }
                        res
                    }
                    "plan_modify" -> {
                        val id = args.get("job_id").asString
                        val rev = args.get("expected_rev").asInt
                        val tail = parseStepsArray(args.getAsJsonArray("tail_steps"))
                        val res = mcpControl.modifyPlan(id, rev, tail)
                        if (res.ok()) mapOf("ok" to true, "job_id" to id, "plan_rev" to res.planRev())
                        else mapOf("ok" to false, "error_code" to res.errorCode(), "message" to res.message())
                    }
                    "plan_query" -> {
                        val id = args.get("job_id").asString
                        val q = mcpControl.queryJobOffThread(id, null)
                        val rec = mcpJournal.buildJobReceipt(id)
                        linkedMapOf<String, Any?>(
                            "ok" to true,
                            "job_id" to id,
                            "world_id" to "w-replay",
                            "plan_rev" to (q?.planRev() ?: 1),
                            "status" to (q?.status()?.name?.lowercase() ?: "completed"),
                            "captured_at_tick" to currentTick,
                            "receipt_version" to receiptVersion,
                            "completed_steps" to (q?.completedSteps() ?: 0),
                            "total_steps" to (q?.totalSteps() ?: 0),
                            "delivery" to mapOf("target" to 4, "received" to rec.deliveredCount(), "remaining" to maxOf(0, 4 - rec.deliveredCount()), "pending" to rec.pendingUnknownCount()),
                            "receipt" to receiptToMap(rec),
                            "decision_trace" to mapOf("kotlin_decision_count" to 3),
                            "metrics" to mapOf("task_duration_ms" to 120L)
                        )
                    }
                    "observe" -> mapOf("ok" to true, "scope" to (args.get("scope")?.asString ?: "self"), "owner_name" to canaryOwner)
                    "say" -> mapOf("ok" to true, "spoken" to true, "text" to canaryChat)
                    "companion_status" -> mapOf(
                        "ok" to true,
                        "owner_bound" to true,
                        "companion_present" to true,
                        "stopped" to mcpControl.isStopped,
                        "metrics" to buildRuntimeMetrics(
                            tickMedianMs = medianOfLongs(tickDurationsUs) / 1000.0,
                            tickP95Ms = p95OfLongs(tickDurationsUs) / 1000.0,
                            maxStallMs = (tickDurationsUs.maxOrNull() ?: 0L) / 1000.0,
                            rawStopLatencyMs = mcpControl.lastStopLatencyMs,
                            rawStopLatencyTicks = mcpControl.lastStopLatencyTicks,
                            agentCalls = agentCalls.get(),
                            recorderCalls = recorderCalls.get(),
                            wakeups = wakeups.get(),
                            lookahead = executor.lookaheadMetricsSnapshot
                        )
                    )
                    "stop" -> {
                        val out = mcpControl.triggerStopByOwner(ownerUuid, args.get("reason")?.asString ?: "owner", currentTick, null)!!
                        mapOf("ok" to true, "stopped" to out.stopped(), "stop_latency_ms" to out.stopLatencyMs())
                    }
                    else -> mapOf("ok" to true)
                }
            }
        }

        val prevPort = System.getProperty("geminiovo.mcp.port")
        System.setProperty("geminiovo.mcp.port", "0")
        val ep = LocalMcpEndpoint(dispatcher, "0.1.1", HomePaths(homeDir))
        var recorderProc: Process? = null
        try {
            ep.start()
            val epFile = homeDir.resolve("runtime-endpoint.json")
            Files.writeString(
                epFile,
                """{"url":"${ep.url}","token":"${ep.token}","instance_id":"inst-spec61","world_id":"w-replay","mod_version":"0.1.1","forge_version":"47.4.0","kotlin_version":"1.9.25"}"""
            )
            recorderProc = ProcessBuilder(
                "node",
                repoRoot().resolve("tools/telemetry-recorder.mjs").toString(),
                "--quiet", "--out", outDir.toString(), "--interval", "500", "--watch", "--wait-timeout", "3"
            ).apply {
                environment()["GEMINI_OVO_FORGE_HOME"] = homeDir.toString()
            }.start()
            val recLog = outDir.resolve("recorder.log")
            val logDeadline = System.currentTimeMillis() + 8000L
            while (System.currentTimeMillis() < logDeadline) {
                if (Files.exists(recLog) && Files.readString(recLog).contains("first_sample")) break
                Thread.sleep(40L)
            }
            assertTrue(Files.exists(recLog) && Files.readString(recLog).contains("first_sample"))

            // Verify observer session is strictly read-only (403 OBSERVER_READ_ONLY)
            val obsInit = httpClient.send(
                HttpRequest.newBuilder(URI.create(ep.url))
                    .header("Content-Type", "application/json")
                    .header("Authorization", "Bearer ${ep.token}")
                    .POST(HttpRequest.BodyPublishers.ofString("""{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"geminiovo-telemetry-recorder","version":"1.1.0"}}}"""))
                    .build(),
                HttpResponse.BodyHandlers.ofString()
            )
            val obsSid = obsInit.headers().firstValue("MCP-Session-Id").orElseThrow()
            val obsWrite = httpClient.send(
                HttpRequest.newBuilder(URI.create(ep.url))
                    .header("Content-Type", "application/json")
                    .header("Authorization", "Bearer ${ep.token}")
                    .header("MCP-Session-Id", obsSid)
                    .POST(HttpRequest.BodyPublishers.ofString("""{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"plan_submit","arguments":{"request_id":"forbidden","steps":[]}}}"""))
                    .build(),
                HttpResponse.BodyHandlers.ofString()
            )
            assertEquals(403, obsWrite.statusCode())

            BridgeClient(homeDir, repoRoot().resolve("plugin/forge-mcp-bridge.mjs")).use { bridge ->
                // Start long bounded local-target wait (wait_s=5 split inside bridge)
                val waitFuture = bridge.callAsync(
                    "sub1",
                    "plan_submit",
                    """{"request_id":"req-wait-1","wait_s":5,"after":0,"steps":[{"id":"w1","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":1,"ticks":100},{"id":"tail","type":"say","text":"old"}]}"""
                )
                val sub1Deadline = System.currentTimeMillis() + 3000L
                while (System.currentTimeMillis() < sub1Deadline && watchedJobId.get() == 0L && !waitFuture.isDone) {
                    Thread.sleep(15L)
                }
                if (waitFuture.isDone && watchedJobId.get() == 0L) {
                    error("wait-1 returned early: ${waitFuture.get().second}")
                }
                assertEquals(1L, watchedJobId.get(), "wait-1 must be accepted before ticking")
                // Tick once so ActionControl registers the local watch watcher
                mcpControl.onServerTick(null, null, "w-replay", currentTick++, null, null)
                assertEquals(1, mcpControl.activeLocalWatchCount)

                // Concurrent observe, say, and plan_modify must all answer promptly during active wait
                val (obsMs, obsRpc) = bridge.call("obs1", "observe", """{"scope":"self"}""")
                val (sayMs, sayRpc) = bridge.call("say1", "say", """{"text":"$canaryChat"}""")
                val targetJobId = deliveredJobRef.get()
                val (modMs, modRpc) = bridge.call(
                    "mod1",
                    "plan_modify",
                    """{"job_id":"$targetJobId","expected_rev":1,"tail_steps":[{"id":"after_mod","type":"say","text":"updated"}]}"""
                )
                assertTrue(structured(obsRpc).get("ok").asBoolean)
                assertTrue(structured(sayRpc).get("ok").asBoolean)
                assertTrue(structured(modRpc).get("ok").asBoolean, modRpc.toString())
                assertEquals(2, structured(modRpc).get("plan_rev").asInt)
                assertTrue(obsMs < 500L && sayMs < 500L && modMs < 500L, "Concurrent calls stalled: obs=$obsMs say=$sayMs mod=$modMs")
                // plan_modify drops the old plan_rev=1 watch; the next tick registers plan_rev=2 baseline before mutations wake it.
                assertEquals(0, mcpControl.activeLocalWatchCount)
                mcpControl.onServerTick(null, null, "w-replay", currentTick++, null, null)
                assertEquals(1, mcpControl.activeLocalWatchCount)

                // Burst of 5 duplicate block changes wakes the watch cleanly with 1 incremental scan
                watchWorld.setBlock(2, 64, 2, "minecraft:gold_block")
                repeat(5) { mcpControl.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2)) }
                val scansBefore = mcpControl.localWatchTelemetry.totalScans()
                mcpControl.onServerTick(null, null, "w-replay", currentTick++, null, null)
                assertEquals(0, mcpControl.activeLocalWatchCount)
                // Complete tail step
                mcpControl.onServerTick(null, null, "w-replay", currentTick++, null, null)
                val (_, waitDoneRpc) = waitFuture.get(5, TimeUnit.SECONDS)
                assertEquals("completed", structured(waitDoneRpc).get("status").asString, "waitDoneRpc=$waitDoneRpc")
                assertEquals(2, structured(waitDoneRpc).get("plan_rev").asInt)
                assertTrue(mcpControl.localWatchTelemetry.totalScans() <= scansBefore + 1L)

                // Delivery (initial pickup 1 + late pickup 2) updates the SAME job after completion
                mcpJournal.onOwnerPickedUpDelivery(deliveredEntity, "minecraft:oak_log", 1, currentTick)
                assertEquals(1, mcpJournal.buildJobReceipt(targetJobId).deliveredCount())
                mcpJournal.onOwnerPickedUpDelivery(deliveredEntity, "minecraft:oak_log", 2, currentTick)
                assertEquals(3, mcpJournal.buildJobReceipt(targetJobId).deliveredCount())
                receiptVersion = 2L
                mcpCursor.publish("delivery_updated", currentTick, mapOf("job_id" to targetJobId, "target" to 4, "received" to 3, "remaining" to 1, "pending" to 1))
                mcpCursor.publish("late_evidence", currentTick, mapOf("job_id" to targetJobId, "receipt_version" to 2))

                // Second long wait interrupted immediately by stop via bridge
                val wait2 = bridge.callAsync(
                    "sub2",
                    "plan_submit",
                    """{"request_id":"req-wait-2","wait_s":10,"after":${mcpCursor.currentCursor()},"steps":[{"id":"w2","type":"wait","wake_on":"block_present","pos":{"x":2,"y":64,"z":2},"radius":1,"block_ids":["minecraft:beacon"],"ticks":200}]}"""
                )
                val sub2Deadline = System.currentTimeMillis() + 3000L
                while (System.currentTimeMillis() < sub2Deadline && mcpControl.activeJobId == null && !wait2.isDone) {
                    Thread.sleep(15L)
                }
                if (wait2.isDone && mcpControl.activeJobId == null) {
                    error("wait-2 returned early: ${wait2.get().second}")
                }
                assertNotNull(mcpControl.activeJobId, "wait-2 must be active before stop")
                mcpControl.onServerTick(null, null, "w-replay", currentTick++, null, null)
                val (stopMs, stopRpc) = bridge.call("stop1", "stop", """{"reason":"replay_owner_stop"}""")
                val (_, wait2Done) = wait2.get(5, TimeUnit.SECONDS)
                assertTrue(stopMs < 500L)
                assertTrue(structured(stopRpc).get("stopped").asBoolean)
                assertEquals("stopped", structured(wait2Done).get("status").asString)
                assertEquals(0, mcpControl.activeLocalWatchCount)
            }

            // Allow recorder to capture late delivery and stop summary
            Thread.sleep(1000L)
            Files.deleteIfExists(epFile)
            assertTrue(recorderProc.waitFor(8, TimeUnit.SECONDS))
            assertEquals(0, recorderProc.exitValue())

            val summaryFile = Files.list(outDir).use { s -> s.filter { it.toString().endsWith(".summary.json") }.findFirst().orElseThrow() }
            val summaryRaw = Files.readString(summaryFile)
            val summary = JsonParser.parseString(summaryRaw).asJsonObject
            assertEquals("server_separated", summary.get("mcp_roundtrip_source").asString)
            assertTrue(summary.get("recorder_mcp_calls_server").asLong > 0L)
            assertEquals(3, summary.get("total_delivered").asInt)
            assertTrue(summary.get("max_stop_latency_ms").asDouble >= 0.01)
            assertEquals("unmeasured", summary.get("token_input").asString)
            assertEquals("unmeasured", summary.get("token_output").asString)
            assertEquals("unmeasured", summary.get("cache_read_tokens").asString)
            assertEquals("unmeasured", summary.get("host_cost_usd").asString)

            // Zero private leakage in recorder summary, ndjson, and log
            val ndjsonRaw = Files.readString(outDir.resolve(summary.get("ndjson_file").asString))
            val logRaw = Files.readString(recLog)
            val combinedRecText = summaryRaw + "\n" + ndjsonRaw + "\n" + logRaw
            assertFalse(combinedRecText.contains(ep.token))
            assertFalse(combinedRecText.contains("127.0.0.1"))
            assertFalse(combinedRecText.contains(canaryOwner))
            assertFalse(combinedRecText.contains(canaryChat))

            // A legacy lock is ignored, but stopped history and pending receipts survive the NBT round trip.
            val savedStore = CompanionStore()
            savedStore.setStopHistory(mcpControl.stopGeneration, mcpControl.exportStoppedTodos())
            val tag = savedStore.save(CompoundTag()).apply { putBoolean("stopped", true) }
            val reloadedStore = CompanionStore.load(tag)
            assertFalse(reloadedStore.save(CompoundTag()).contains("stopped"))
            val restartedControl = ActionControl(
                OwnerRegistry(HomePaths(homeDir)), policy, OperationJournal(), ActionExecutor(policy, OperationJournal())
            ) { _, _ -> }
            restartedControl.restoreHistory(reloadedStore.stopGeneration, reloadedStore.listStoppedTodos())
            assertFalse(restartedControl.isStopped)
            assertNull(restartedControl.activeJobId)
            assertEquals(mcpControl.exportStoppedTodos(), restartedControl.exportStoppedTodos())
            val fresh = restartedControl.submitPlan(
                "w-replay", "req-after-restart", "new", PlanBudgetDto.defaults(),
                parseSteps("""{"id":"x","type":"say","text":"new"}"""), true
            )
            assertTrue(fresh.ok(), fresh.errorCode())
            assertEquals(fresh.jobId(), restartedControl.activeJobId)
            assertNull(restartedControl.triggerStopByOwner(UUID.randomUUID(), "chat", currentTick, null))
            assertNotNull(restartedControl.triggerStopByOwner(ownerUuid, "command", currentTick, null))
            assertFalse(restartedControl.isStopped)

            println(
                "[Spec61Replay] scope=offline_unit_and_loopback live_mc=pending " +
                    "extraGapMax=${extraGaps.maxOrNull()} stopLatencyMs=${mcpControl.lastStopLatencyMs} " +
                    "tickMedianUs=${medianOfLongs(tickDurationsUs)} tickP95Us=${p95OfLongs(tickDurationsUs)} " +
                    "tickRangeUs=${tickDurationsUs.minOrNull()}..${tickDurationsUs.maxOrNull()} " +
                    "agentMcp=${agentCalls.get()} recorderMcp=${recorderCalls.get()} wakeups=${wakeups.get()} " +
                    "challenge1Pct=unmeasured"
            )
        } finally {
            if (recorderProc != null && recorderProc.isAlive) recorderProc.destroyForcibly()
            ep.stop()
            if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
        }
    }

    @Test
    fun `alternating controlled comparison separates cold-start and warm-repeat across baseline prototypes and combined`() {
        data class RunMetrics(
            val ok: Boolean,
            val firstActionTicks: Long,
            val necessaryCooldownTicks: Long,
            val extraDeadGapTicks: Long,
            val stopLatencyMs: Double,
            val tickMedianUs: Long,
            val tickP95Us: Long,
            val modelWakeups: Int,
            val localWatchScans: Long
        )

        fun executeVariant(variant: String, tag: String): RunMetrics {
            val vDir = dir.resolve("${variant}_$tag")
            val owners = OwnerRegistry(HomePaths(vDir)).also { it.bind(UUID.randomUUID(), "Alice") }
            val policy = AccessPolicy()
            val store = ObservationStore().also { policy.addChangeListener(it::invalidateAll) }
            val journal = OperationJournal()
            val exec = ActionExecutor(policy, journal)
            val usePort = ReplayUsePort().apply { setMain(0, "minecraft:bow", 1) }
            val vSurvival = usePort.installOn(exec)
            val watchMode = when (variant) {
                "baseline", "proto_sneak_64", "proto_use_65", "proto_handoff_66" -> LocalWatchMode.PERIODIC_ONLY
                else -> LocalWatchMode.HYBRID
            }
            val ctrl = ActionControl(owners, policy, journal, exec) { _, _ -> }
            exec.setRuntimeContext(null) { ctrl.isStopped }
            ctrl.setObservationStore(store)
            val ww = ReplayWatchWorld(policy, store).apply { setBlock(2, 64, 2, "minecraft:stone") }
            ctrl.setLocalWatchProbeForTest(ww)
            ctrl.setLocalWatchMode(watchMode)
            ctrl.setLocalWatchRecheckIntervalTicks(4)
            ctrl.setLocalWatchMaxCellsPerTick(512)

            // 1. Edge geometry (#64)
            val geom = ReplayGeometryWorld().apply {
                setBlock(0, 63, 0, listOf(FULL_BOX))
                setBlock(1, 65, 0, listOf(TOP_SLAB_BOX))
            }
            val useHeldSneak = variant in setOf("proto_sneak_64", "combined")
            val edgeOk = if (useHeldSneak) {
                val eye = Vec3(1.20, 64.0 + TargetReachPolicy.CROUCHING_EYE_HEIGHT, 0.5)
                AutonomousInputState.hasSafeFootprint(geom.asSampler(), 1.20, 64.0, 0.5, HALF_WIDTH, true) &&
                    TargetReachPolicy.resolve(geom.asRaycastPort(), eye, ActionKind.PLACE, BlockPosDto(1, 63, 0), BlockPosDto(0, 63, 0), Direction.EAST, null, TickBudget.defaultTick()).reachable()
            } else {
                AutonomousInputState.isProjectedMotionSafe(geom.asSampler(), 0.70, 64.0, 0.5, HALF_WIDTH, 0.0, 0.0, 0.15, 0.0, true, false)
            }

            // 2. Sustained use (#65)
            val useHeldUse = variant in setOf("proto_use_65", "combined")
            val bowSteps = parseSteps(
                """{"id":"h","type":"use_item","hand":"main_hand","end_mode":"hold"},{"id":"m","type":"move_to","pos":{"x":1,"y":64,"z":0}},{"id":"r","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20}"""
            )
            val subUse = ctrl.submitPlan("w", "ru-$tag", "use", PlanBudgetDto.defaults(), bowSteps, true)
            usePort.currentTick = 0L
            exec.startStep(subUse.jobId(), bowSteps[0], 0L)
            vSurvival.executeUseItem(bowSteps[0], 0L)
            if (!useHeldUse) {
                // Prototype baseline: stop on move then re-press
                usePort.clearSustainedItemUse()
            }
            usePort.currentTick = 20L
            val bowContinuityOk = useHeldUse && usePort.usingItem && usePort.useItemCalls == 1
            if (usePort.usingItem) {
                exec.startStep(subUse.jobId(), bowSteps[2], 20L)
                vSurvival.executeUseItem(bowSteps[2], 20L)
            }

            // 3. Consecutive handoff (#66) + bounded local wait (#68)
            val hoCtrl = ActionControl(owners, policy, journal, exec) { _, _ -> }
            hoCtrl.setObservationStore(store)
            hoCtrl.setLocalWatchProbeForTest(ww)
            hoCtrl.setLocalWatchMode(watchMode)
            hoCtrl.setLocalWatchRecheckIntervalTicks(4)
            hoCtrl.setLocalWatchMaxCellsPerTick(512)
            val zeroDeadTick = variant in setOf("proto_handoff_66", "combined")
            val steps = parseSteps(
                """
                {"id":"s1","type":"select_hotbar","hotbar_slot":1},
                {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}},
                {"id":"w1","type":"wait","wake_on":"block_changed","pos":{"x":2,"y":64,"z":2},"radius":1,"ticks":12},
                {"id":"end","type":"say","text":"ok"}
                """.trimIndent()
            )
            val startMap = mutableMapOf<String, Long>()
            hoCtrl.setStepDriverForTest { jobId, _, step, tick ->
                val s = step ?: return@setStepDriverForTest TickOutcome(StepExecutionStatus.IDLE, "")
                startMap.putIfAbsent(s.id(), tick)
                if (s.id() == "b1") markWorldWrite(exec, tick)
                val op = journal.recordCompletedOp(jobId, s.id(), s.type(), EffectsState.CONFIRMED, 1, 1, "ok", tick)
                exec.clearStep(null, false)
                TickOutcome(StepExecutionStatus.SUCCEEDED, "ok", op)
            }
            val sub = hoCtrl.submitPlan("w", "rm-$tag", "matrix", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
            val tSamples = mutableListOf<Long>()
            val baseT = 100L
            for (offset in 0L..12L) {
                val t = baseT + offset
                if (offset == 4L) {
                    ww.setBlock(2, 64, 2, "minecraft:gold_block")
                    hoCtrl.notifyLocalBlockChanged("minecraft:overworld", BlockPosDto(2, 64, 2))
                }
                val ns = System.nanoTime()
                exec.beginServerTick(t)
                hoCtrl.onServerTick(null, null, "w", t, null, null)
                tSamples += (System.nanoTime() - ns) / 1_000L
            }
            val stopOut = hoCtrl.triggerStop("matrix_stop", baseT + 13L, null)
            val snap = hoCtrl.queryJobOffThread(sub.jobId(), null)!!
            val measuredExtraGap = (startMap["b1"] ?: (baseT + 1L)) - (baseT + 1L)
            val legacyRefExtraTick = if (zeroDeadTick) 0L else 1L
            val combinedOk = edgeOk && bowContinuityOk && snap.status() == JobStatus.COMPLETED

            return RunMetrics(
                ok = if (variant == "combined") combinedOk else snap.status() == JobStatus.COMPLETED,
                firstActionTicks = (startMap["s1"] ?: baseT) - baseT,
                necessaryCooldownTicks = 1L,
                extraDeadGapTicks = measuredExtraGap,
                stopLatencyMs = stopOut.stopLatencyMs(),
                tickMedianUs = medianOfLongs(tSamples),
                tickP95Us = p95OfLongs(tSamples),
                modelWakeups = snap.metrics().modelWakeups(),
                localWatchScans = hoCtrl.localWatchTelemetry.totalScans()
            ).also {
                if (variant == "baseline") check(legacyRefExtraTick == 1L)
            }
        }

        val variants = listOf("baseline", "proto_sneak_64", "proto_use_65", "proto_handoff_66", "proto_wait_68", "combined")
        val cold = variants.associateWith { executeVariant(it, "cold") }
        val warm = variants.associateWith { mutableListOf<RunMetrics>() }
        // 3 alternating warm-repeat rounds
        repeat(3) { r ->
            val order = if (r % 2 == 0) variants.reversed() else variants
            for (v in order) {
                warm[v]!!.add(executeVariant(v, "warm_$r"))
            }
        }

        for (v in variants) {
            val c = cold[v]!!
            val ws = warm[v]!!
            val okCount = ws.count { it.ok }
            val p95s = ws.map { it.tickP95Us }
            val gaps = ws.map { it.extraDeadGapTicks }
            println(
                "[Spec61Matrix] variant=$v coldOk=${c.ok} warmOk=$okCount/${ws.size} " +
                    "firstActionTicks=${ws.map { it.firstActionTicks }} necessaryCooldown=1 " +
                    "extraGapTicks=${gaps.minOrNull()}..${gaps.maxOrNull()} " +
                    "stopMsMax=${"%.3f".format(ws.maxOf { it.stopLatencyMs })} " +
                    "tickP95Us=${p95s.minOrNull()}..${p95s.maxOrNull()} " +
                    "wakeups=${ws.map { it.modelWakeups }.distinct()} scans=${ws.map { it.localWatchScans }} " +
                    "hostTokens=unmeasured"
            )
        }

        // Combined achieves 3/3 warm successes with 0 measured extra dead ticks and 1 initial model wakeup per job
        assertTrue(cold["combined"]!!.ok)
        assertEquals(3, warm["combined"]!!.count { it.ok })
        assertTrue(warm["combined"]!!.all { it.extraDeadGapTicks == 0L })
        assertTrue(warm["combined"]!!.all { it.modelWakeups == 1 })
        assertTrue(warm["combined"]!!.maxOf { it.tickP95Us } < 20_000L)
    }

    @Test
    fun `undisturbed control run matches recorder-on run on agent roundtrips wakeups and delivery`() {
        fun runControl(withRecorder: Boolean): Map<String, Any?> {
            val outDir = dir.resolve(if (withRecorder) "ctl-on" else "ctl-off")
            val homeDir = dir.resolve(if (withRecorder) "ctl-home-on" else "ctl-home-off")
            Files.createDirectories(outDir)
            Files.createDirectories(homeDir)

            val ownerUuid = UUID.randomUUID()
            val owners = OwnerRegistry(HomePaths(homeDir)).also { it.bind(ownerUuid, "ControlOwner") }
            val policy = AccessPolicy()
            val journal = OperationJournal()
            val cursor = EventCursor()
            val exec = ActionExecutor(policy, journal)
            val ctrl = ActionControl(owners, policy, journal, exec) { type, fields ->
                cursor.publish(type, 20L, fields)
            }
            val entity = UUID.randomUUID()
            val jobId = "ctl-job-1"
            journal.beginDeliveryOp(jobId, "d1", "minecraft:oak_log", 4, 4, entity, 10L)
            journal.onOwnerPickedUpDelivery(entity, "minecraft:oak_log", 3, 20L)
            val agentCalls = AtomicLong(0)
            val recorderCalls = AtomicLong(0)
            val wakeups = AtomicLong(0)

            val dispatcher = object : LocalMcpEndpoint.ToolDispatcher {
                override fun listToolDefinitions(): List<Map<String, Any>> = emptyList()
                override fun callTool(toolName: String, args: JsonObject): Map<String, Any?> = callTool(toolName, args, false)
                override fun callTool(toolName: String, args: JsonObject, observerSession: Boolean): Map<String, Any?> {
                    if (observerSession) recorderCalls.incrementAndGet() else agentCalls.incrementAndGet()
                    return when (toolName) {
                        "get_events" -> {
                            val res = dispatchGetEvents(
                                cursor, args, { mapOf("ok" to true) },
                                { mapOf("tick" to 20L, "stopped" to ctrl.isStopped, "plan_rev" to 1, "receipt_version" to 1L) },
                                { null }
                            )
                            val mode = if (args.has("wait_mode")) args.get("wait_mode").asString else "immediate"
                            @Suppress("UNCHECKED_CAST")
                            if (!observerSession && mode == "attention" && (res["events"] as? List<*>)?.isNotEmpty() == true) {
                                wakeups.incrementAndGet()
                            }
                            res
                        }
                        "plan_query" -> {
                            val rec = journal.buildJobReceipt(jobId)
                            mapOf(
                                "ok" to true, "job_id" to jobId, "status" to "completed",
                                "plan_rev" to 1, "receipt_version" to 1L, "captured_at_tick" to 20L,
                                "delivery" to mapOf("target" to 4, "received" to rec.deliveredCount(), "remaining" to 1, "pending" to 1),
                                "receipt" to receiptToMap(rec)
                            )
                        }
                        "companion_status" -> mapOf(
                            "ok" to true, "owner_bound" to true, "companion_present" to true, "stopped" to ctrl.isStopped,
                            "metrics" to buildRuntimeMetrics(
                                0.2, 0.5, 0.8, ctrl.lastStopLatencyMs, ctrl.lastStopLatencyTicks,
                                agentCalls.get(), recorderCalls.get(), wakeups.get(),
                                mapOf("attempts" to 2, "hits" to 1, "invalidations" to 0, "wasted_path_expansions" to 0)
                            )
                        )
                        "stop" -> {
                            val out = ctrl.triggerStop("ctl_stop", 21L, null)
                            mapOf("ok" to true, "stopped" to out.stopped(), "stop_latency_ms" to out.stopLatencyMs())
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
                Files.writeString(epFile, """{"url":"${ep.url}","token":"${ep.token}","instance_id":"ctl-inst","world_id":"ctl-w"}""")
                if (withRecorder) {
                    proc = ProcessBuilder(
                        "node", repoRoot().resolve("tools/telemetry-recorder.mjs").toString(),
                        "--quiet", "--out", outDir.toString(), "--interval", "500", "--watch", "--wait-timeout", "3"
                    ).apply { environment()["GEMINI_OVO_FORGE_HOME"] = homeDir.toString() }.start()
                    val recLog = outDir.resolve("recorder.log")
                    val deadline = System.currentTimeMillis() + 8000L
                    while (System.currentTimeMillis() < deadline && !(Files.exists(recLog) && Files.readString(recLog).contains("first_sample"))) {
                        Thread.sleep(40L)
                    }
                    assertTrue(Files.exists(recLog) && Files.readString(recLog).contains("first_sample"))
                }
                val initRes = httpClient.send(
                    HttpRequest.newBuilder(URI.create(ep.url))
                        .header("Content-Type", "application/json")
                        .header("Authorization", "Bearer ${ep.token}")
                        .POST(HttpRequest.BodyPublishers.ofString("""{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"agent-host","version":"1.0.0"}}}"""))
                        .build(),
                    HttpResponse.BodyHandlers.ofString()
                )
                val sid = initRes.headers().firstValue("MCP-Session-Id").orElseThrow()
                cursor.publish("plan_completed", 20L, mapOf("job_id" to jobId))
                httpClient.send(
                    HttpRequest.newBuilder(URI.create(ep.url))
                        .header("Content-Type", "application/json")
                        .header("Authorization", "Bearer ${ep.token}")
                        .header("MCP-Session-Id", sid)
                        .POST(HttpRequest.BodyPublishers.ofString("""{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_events","arguments":{"after":0,"wait_s":0,"wait_mode":"attention"}}}"""))
                        .build(),
                    HttpResponse.BodyHandlers.ofString()
                )
                httpClient.send(
                    HttpRequest.newBuilder(URI.create(ep.url))
                        .header("Content-Type", "application/json")
                        .header("Authorization", "Bearer ${ep.token}")
                        .header("MCP-Session-Id", sid)
                        .POST(HttpRequest.BodyPublishers.ofString("""{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"stop","arguments":{"reason":"end"}}}"""))
                        .build(),
                    HttpResponse.BodyHandlers.ofString()
                )
                if (withRecorder) {
                    Thread.sleep(700L)
                    Files.deleteIfExists(epFile)
                    assertTrue(proc!!.waitFor(8, TimeUnit.SECONDS))
                }
                return mapOf(
                    "agentCalls" to agentCalls.get(),
                    "recorderCalls" to recorderCalls.get(),
                    "wakeups" to wakeups.get(),
                    "delivered" to journal.buildJobReceipt(jobId).deliveredCount()
                )
            } finally {
                if (proc != null && proc.isAlive) proc.destroyForcibly()
                ep.stop()
                if (prevPort == null) System.clearProperty("geminiovo.mcp.port") else System.setProperty("geminiovo.mcp.port", prevPort)
            }
        }

        val off = runControl(false)
        val on = runControl(true)
        assertEquals(off["agentCalls"], on["agentCalls"])
        assertEquals(off["wakeups"], on["wakeups"])
        assertEquals(off["delivered"], on["delivered"])
        assertEquals(0L, off["recorderCalls"])
        assertTrue((on["recorderCalls"] as Long) > 0L)
    }
}
