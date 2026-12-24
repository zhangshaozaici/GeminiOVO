package io.github.zhangshaozaici.geminiovo.action

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.ItemUseOutcome
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.EffectSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.SustainedUseAction
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.UseEndMode
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.SharedConstants
import net.minecraft.server.level.ServerLevel
import net.minecraft.world.InteractionHand
import net.minecraft.world.item.Item
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID
import java.util.function.BooleanSupplier

/**
 * Offline unit/integration tests for Ticket #65 (cross-step sustained use continuity).
 *
 * Scope: exercises real ServerRuntime.parseSteps -> ActionRegistry -> PlanEngine ->
 * ActionControl -> ActionExecutor -> SurvivalActionHandler -> EntityAndSurvivalInteractions
 * with real MC 1.20.1 item semantics (shield 5-tick blocking windup, bow power threshold,
 * cooked_beef natural completion) through SurvivalActionHandler.SustainedUsePort.
 * Does NOT constitute live Minecraft server/spectator acceptance.
 */
class SustainedUseContinuityTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initBootstrap() {
            SharedConstants.tryDetectVersion()
        }
    }

    @TempDir
    lateinit var dir: Path

    private class FakeVanillaTarget(
        val uuid: UUID,
        var pos: Vec3,
        var alive: Boolean = true,
        var hasLos: Boolean = true,
        var health: Float = 20f,
        var absorption: Float = 0f,
        var hurtTime: Int = 0,
        var attributedHit: Boolean = false
    ) : SurvivalActionHandler.TargetHandle {
        override fun uuid(): UUID = uuid
        override fun aimPoint(): Vec3 = pos
        override fun hasLineOfSight(): Boolean = hasLos
        override fun isAimed(yaw: Float, pitch: Float): Boolean = true
        override fun isAlive(): Boolean = alive
        override fun health(): Float = health
        override fun absorption(): Float = absorption
        override fun hurtTime(): Int = hurtTime
        override fun wasHitAttributed(): Boolean = attributedHit
    }

    /**
     * Faithful MC 1.20.1 sustained-use port recording exact call counts for
     * useItem (press), startSustainedItemUse, releaseUsingItem (fire/release),
     * and clearSustainedItemUse (stopUsingItem cancel).
     */
    private class VanillaLikeUsePort : SurvivalActionHandler.SustainedUsePort {
        val inputState = AutonomousInputState()
        var alive = true
        var externalMenuOpen = false
        var cursorNonEmpty = false
        var hotbarSlot = 0
        val mainHandItems = Array(9) { "minecraft:air" }
        val mainHandCounts = IntArray(9) { 0 }
        val mainHandDamage = IntArray(9) { 0 }
        var offHandItem = "minecraft:air"
        var offHandCount = 0
        var offHandDamage = 0

        var usingItem = false
        var usedHand: InteractionHand? = null
        var useStartTick = -1L
        var useStartedWithItem = "minecraft:air"
        var currentTick = 0L
        var arrowsInInventory = 16
        var food = 14
        var saturation = 2.0f
        var hp = 20.0f
        var pos = Vec3(0.0, 64.0, 0.0)
        var yaw = 0f
        var pitch = 0f
        var aimConverged = true
        var aimStepsNeeded = 0

        var useItemCalls = 0
        var startSustainedCalls = 0
        var releaseCalls = 0
        var stopCalls = 0
        var releasedChargeTicks = -1L
        var projectileIds = mutableSetOf<UUID>()
        var hitOnRelease = false
        var target: FakeVanillaTarget? = null
        val targetsByUuid = mutableMapOf<UUID, FakeVanillaTarget>()
        var lastOutcome = ItemUseOutcome.NONE
        var sustainedActive = false
        var cooldownItem: Item? = null
        var effects: Map<String, EffectSnapshot> = emptyMap()
        val callTrace = mutableListOf<String>()

        fun setMainHand(slot: Int, itemId: String, count: Int = 1, damage: Int = 0) {
            mainHandItems[slot] = itemId
            mainHandCounts[slot] = count
            mainHandDamage[slot] = damage
        }

        fun setOffHand(itemId: String, count: Int = 1, damage: Int = 0) {
            offHandItem = itemId
            offHandCount = count
            offHandDamage = damage
        }

        fun advanceTo(tick: Long) {
            currentTick = tick
            if (usingItem && useStartedWithItem == "minecraft:cooked_beef" && tick - useStartTick >= 32L) {
                completeNaturally()
            }
        }

        fun completeNaturally() {
            if (!usingItem) return
            val hand = usedHand ?: InteractionHand.MAIN_HAND
            if (hand == InteractionHand.MAIN_HAND) {
                mainHandCounts[hotbarSlot] = (mainHandCounts[hotbarSlot] - 1).coerceAtLeast(0)
                if (mainHandCounts[hotbarSlot] == 0) mainHandItems[hotbarSlot] = "minecraft:air"
            } else {
                offHandCount = (offHandCount - 1).coerceAtLeast(0)
                if (offHandCount == 0) offHandItem = "minecraft:air"
            }
            food = (food + 8).coerceAtMost(20)
            saturation = (saturation + 12.8f).coerceAtMost(20f)
            usingItem = false
            usedHand = null
            sustainedActive = false
            lastOutcome = ItemUseOutcome.COMPLETED
            callTrace += "natural_complete@$currentTick"
        }

        private fun itemAt(hand: InteractionHand): String =
            if (hand == InteractionHand.MAIN_HAND) mainHandItems[hotbarSlot] else offHandItem

        private fun countAt(hand: InteractionHand): Int =
            if (hand == InteractionHand.MAIN_HAND) mainHandCounts[hotbarSlot] else offHandCount

        private fun damageAt(hand: InteractionHand): Int =
            if (hand == InteractionHand.MAIN_HAND) mainHandDamage[hotbarSlot] else offHandDamage

        override fun isAvailable(): Boolean = true
        override fun isAlive(): Boolean = alive
        override fun hasExternalMenuOpen(): Boolean = externalMenuOpen
        override fun isCursorNonEmpty(): Boolean = cursorNonEmpty
        override fun closeOpenContainer() { externalMenuOpen = false }
        override fun broadcastInventoryChanges() {}
        override fun isUsingItem(): Boolean = usingItem
        override fun getUsedItemHand(): InteractionHand? = if (usingItem) usedHand else null

        override fun isBlocking(): Boolean {
            if (!usingItem || usedHand == null) return false
            return itemAt(usedHand!!) == "minecraft:shield" && (currentTick - useStartTick) >= 5L
        }

        override fun getLastItemUseOutcome(): ItemUseOutcome = lastOutcome
        override fun getSelectedHotbar(): Int = hotbarSlot
        override fun getItemIdInHand(hand: InteractionHand): String {
            val item = itemAt(hand)
            return if (countAt(hand) <= 0 || item == "minecraft:air") "minecraft:air" else item
        }

        override fun captureHandSnapshot(hand: InteractionHand): PacketEvidenceBus.SlotItemSnapshot {
            val item = itemAt(hand)
            val cnt = countAt(hand)
            return if (cnt <= 0 || item == "minecraft:air") {
                PacketEvidenceBus.SlotItemSnapshot(-1, "minecraft:air", 0, 0, "")
            } else {
                PacketEvidenceBus.SlotItemSnapshot(-1, item, cnt, damageAt(hand), "")
            }
        }

        override fun getItemRefInHand(hand: InteractionHand): Item? = null
        override fun getUseDurationTicks(hand: InteractionHand): Int = when (itemAt(hand)) {
            "minecraft:shield", "minecraft:bow" -> 72000
            "minecraft:cooked_beef" -> 32
            else -> 0
        }

        override fun countAllCarriedItems(): Int =
            mainHandCounts.sum() + offHandCount + arrowsInInventory

        override fun getFoodLevel(): Int = food
        override fun getSaturationLevel(): Float = saturation
        override fun getHealth(): Float = hp
        override fun captureEffects(): Map<String, EffectSnapshot> = effects
        override fun getPosition(): Vec3 = pos
        override fun isOnCooldown(itemRef: Item?): Boolean = itemRef != null && itemRef == cooldownItem

        override fun useItem(
            level: ServerLevel?,
            hand: InteractionHand,
            isStopped: BooleanSupplier
        ): WorldInteractions.ActionResult {
            if (isStopped.asBoolean) {
                return WorldInteractions.ActionResult(WorldInteractions.Status.ABORTED, "Stopped before use_item", null, null)
            }
            val item = itemAt(hand)
            if (item == "minecraft:air" || countAt(hand) <= 0) {
                return WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "No item held", null, null)
            }
            if (item == "minecraft:bow" && arrowsInInventory <= 0) {
                return WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "No arrows", null, null)
            }
            useItemCalls++
            usingItem = true
            usedHand = hand
            useStartTick = currentTick
            useStartedWithItem = item
            callTrace += "use_item(${hand.name},${getItemIdInHand(hand)})@$currentTick"
            return WorldInteractions.ActionResult(WorldInteractions.Status.COMPLETED_ACTION, "use_item started", null, null)
        }

        override fun startSustainedItemUse(hand: InteractionHand, maxUseTicks: Int, releaseOnTimeout: Boolean): Boolean {
            if (!usingItem) return false
            startSustainedCalls++
            sustainedActive = true
            lastOutcome = ItemUseOutcome.IN_PROGRESS
            inputState.beginSustainedUse(maxUseTicks, releaseOnTimeout)
            callTrace += "start_sustained(${hand.name})@$currentTick"
            return true
        }

        override fun clearSustainedItemUse() {
            val wasActive = sustainedActive || inputState.isSustainedUseActive() || usingItem
            sustainedActive = false
            if (usingItem) {
                stopCalls++
                usingItem = false
                usedHand = null
                callTrace += "stop_using_item@$currentTick"
            }
            if (wasActive && lastOutcome == ItemUseOutcome.IN_PROGRESS) {
                lastOutcome = ItemUseOutcome.CANCELLED
            }
            inputState.stopAllAutonomousInput(wasActive)
        }

        /** Vanilla MC 1.20.1 BowItem.getPowerForTime(int) formula (avoids FeatureElement registry bootstrap). */
        private fun bowPowerForTime(chargeTicks: Int): Float {
            var f = chargeTicks.toFloat() / 20.0f
            f = (f * f + f * 2.0f) / 3.0f
            return if (f > 1.0f) 1.0f else f
        }

        override fun releaseUsingItem() {
            if (!usingItem || usedHand == null) return
            val item = itemAt(usedHand!!)
            val charge = (currentTick - useStartTick).coerceAtLeast(0L)
            releasedChargeTicks = charge
            releaseCalls++
            callTrace += "release_using_item(charge=$charge)@$currentTick"
            if (item == "minecraft:bow") {
                val power = bowPowerForTime(charge.toInt())
                if (power >= 0.1f && arrowsInInventory > 0) {
                    arrowsInInventory--
                    projectileIds.add(UUID.randomUUID())
                    val tgt = target
                    if (hitOnRelease && tgt != null && tgt.alive && tgt.hasLos) {
                        tgt.health = (tgt.health - 6f * power).coerceAtLeast(0f)
                        tgt.hurtTime = 10
                        tgt.attributedHit = true
                    }
                }
            }
            usingItem = false
            usedHand = null
            sustainedActive = false
            lastOutcome = ItemUseOutcome.RELEASED
        }

        override fun stepFacingToward(target: Vec3) {
            if (aimStepsNeeded > 0) {
                aimStepsNeeded--
                aimConverged = aimStepsNeeded == 0
            } else {
                aimConverged = true
            }
        }

        override fun isFacingWithin(target: Vec3, deg: Float): Boolean = aimConverged

        override fun resolveTarget(
            level: ServerLevel?,
            uuid: String?,
            type: String?
        ): SurvivalActionHandler.TargetHandle? {
            if (uuid != null && uuid.isNotBlank()) {
                val parsed = runCatching { UUID.fromString(uuid.trim()) }.getOrNull() ?: return null
                val found = targetsByUuid[parsed] ?: return null
                return if (found.alive) found else null
            }
            return target?.takeIf { it.alive }
        }

        override fun collectNearbyOwnedProjectiles(level: ServerLevel?): Set<UUID> = projectileIds.toSet()

        override fun hasConfirmedImmediateHit(
            newProjectileIds: Set<UUID>,
            target: SurvivalActionHandler.TargetHandle?,
            healthBefore: Float,
            absorptionBefore: Float,
            hurtBefore: Int
        ): Boolean {
            if (target == null) return false
            val dropped = target.health() < healthBefore - 1e-4f || target.absorption() < absorptionBefore - 1e-4f
            return (dropped || target.hurtTime() > hurtBefore) && target.wasHitAttributed()
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun parseSteps(json: String): List<PlanStepDto> {
        val parser = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        return parser.invoke(null, JsonParser.parseString("[$json]").asJsonArray) as List<PlanStepDto>
    }

    private fun newFixture(): Triple<ActionExecutor, ActionControl, VanillaLikeUsePort> {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val port = VanillaLikeUsePort()
        executor.survivalHandler.setUsePortForTest(port)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        executor.setRuntimeContext(null) { control.isStopped }
        return Triple(executor, control, port)
    }

    @Test
    fun `shield hold persists across move and look then releases once distinguishing holding from blocking damage`() {
        val (executor, control, port) = newFixture()
        port.setOffHand("minecraft:shield", 1, 0)
        val steps = parseSteps(
            """
            {"id":"h1","type":"use_item","hand":"off_hand","end_mode":"hold"},
            {"id":"m1","type":"move_to","pos":{"x":2,"y":64,"z":0}},
            {"id":"l1","type":"look_at","pos":{"x":5,"y":65,"z":0}},
            {"id":"r1","type":"use_item","hand":"off_hand","end_mode":"release"}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-shield", "shield-move", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok(), sub.message())

        // Tick 0: start holding off-hand shield
        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        val holdOut = executor.survivalHandler.executeUseItem(null, null, steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, holdOut.status(), holdOut.detail())
        assertTrue(port.usingItem)
        assertEquals(1, port.useItemCalls)
        assertEquals(1, port.startSustainedCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(0, port.releaseCalls)
        assertTrue(executor.hasHeldUse())

        // Compatible move_to step at ticks 1..6 (shield finishes 5-tick windup at tick 5)
        port.advanceTo(1L)
        executor.startStep(sub.jobId(), steps[1], 1L)
        assertTrue(port.usingItem)
        assertEquals(0, port.stopCalls)
        port.advanceTo(6L)
        executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 6L)
        assertTrue(port.isBlocking())
        executor.clearStep(null, false)
        assertTrue(port.usingItem)

        // Compatible look_at step at tick 7 (simulate shield blocking one hit -> durability damage 1)
        port.advanceTo(7L)
        executor.startStep(sub.jobId(), steps[2], 7L)
        executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 7L)
        port.setOffHand("minecraft:shield", 1, 1)
        executor.clearStep(null, false)
        assertTrue(port.usingItem)
        assertEquals(1, port.useItemCalls)

        // Tick 10: release reuses original hold (NO second useItem, NO stopUsingItem)
        port.advanceTo(10L)
        executor.startStep(sub.jobId(), steps[3], 10L)
        val relOut = executor.survivalHandler.executeUseItem(null, null, steps[3], 10L)
        assertEquals(StepExecutionStatus.SUCCEEDED, relOut.status(), relOut.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(1, port.releaseCalls)
        assertEquals(10L, port.releasedChargeTicks)
        assertFalse(port.usingItem)
        assertFalse(executor.hasHeldUse())
        assertTrue(relOut.detail().contains("hand_changed"), relOut.detail())
        assertTrue(relOut.detail().contains("blocking_active"), relOut.detail())
    }

    @Test
    fun `bow hold crosses move_to accumulates original charge ticks aims and fires once without re-pressing`() {
        val (executor, control, port) = newFixture()
        port.setMainHand(0, "minecraft:bow", 1, 0)
        val targetId = UUID.randomUUID()
        val tgt = FakeVanillaTarget(targetId, Vec3(10.0, 65.0, 0.0))
        port.target = tgt
        port.targetsByUuid[targetId] = tgt
        port.hitOnRelease = false // launch only, hit NOT confirmed yet

        val steps = parseSteps(
            """
            {"id":"draw","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"strafe","type":"move_to","pos":{"x":1,"y":64,"z":2}},
            {"id":"fire","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20,"entity_uuid":"$targetId"}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-bow", "bow-strafe", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok(), sub.message())

        // Tick 0: press once
        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        val drawOut = executor.survivalHandler.executeUseItem(null, null, steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, drawOut.status(), drawOut.detail())
        assertEquals(1, port.useItemCalls)
        assertTrue(port.usingItem)

        // Move across ticks 1..12
        port.advanceTo(1L)
        executor.startStep(sub.jobId(), steps[1], 1L)
        port.advanceTo(12L)
        executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 12L)
        executor.clearStep(null, false)
        assertTrue(port.usingItem)
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.releaseCalls)

        // Tick 13: release with use_ticks=20 MUST wait only 7 remaining ticks (from startTick=0), not 20
        port.advanceTo(13L)
        port.aimStepsNeeded = 2
        port.aimConverged = false
        executor.startStep(sub.jobId(), steps[2], 13L)
        val waitOut = executor.survivalHandler.executeUseItem(null, null, steps[2], 13L)
        assertEquals(StepExecutionStatus.IN_PROGRESS, waitOut.status())
        assertTrue(waitOut.detail().contains("13/20"), waitOut.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.releaseCalls)

        // Tick 19: still holding
        port.advanceTo(19L)
        val wait19 = executor.survivalHandler.executeUseItem(null, null, steps[2], 19L)
        assertEquals(StepExecutionStatus.IN_PROGRESS, wait19.status())
        assertEquals(0, port.releaseCalls)

        // Tick 20: launches projectile ONCE (distinct from hit_confirmed)
        port.advanceTo(20L)
        val fireOut = executor.survivalHandler.executeUseItem(null, null, steps[2], 20L)
        assertEquals(StepExecutionStatus.SUCCEEDED, fireOut.status(), fireOut.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(1, port.releaseCalls)
        assertEquals(20L, port.releasedChargeTicks)
        assertEquals(15, port.arrowsInInventory)
        assertTrue(fireOut.detail().contains("projectile_launched"), fireOut.detail())
        assertTrue(fireOut.detail().contains("hit_not_observed"), fireOut.detail())
        assertFalse(fireOut.detail().contains("hit_confirmed"), fireOut.detail())
        assertFalse(executor.hasHeldUse())

        // Verify distinct hit_confirmed outcome when immediate hit IS attributed
        val launchOnly = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.RELEASE, false, true, false, false, false, true, false, false, 20L, 20, "release_on_end", false
        )
        val launchAndHit = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.RELEASE, false, true, false, false, false, true, false, false, 20L, 20, "release_on_end", true
        )
        val holdingOnly = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.FINISH_HOLD, false, false, false, false, false, false, true, false, 10L, 0, "keep_holding", false
        )
        assertEquals("holding_blocking", holdingOnly.outcomeTag())
        assertFalse(holdingOnly.effectConfirmed())
        assertNotEquals(launchOnly.outcomeTag(), launchAndHit.outcomeTag())
        assertTrue(launchOnly.detail().contains("hit_not_observed"))
        assertTrue(launchAndHit.detail().contains("hit_confirmed"))
    }

    @Test
    fun `cancel on drawn bow stops via stopUsingItem and never releases or fires`() {
        val (executor, control, port) = newFixture()
        port.setMainHand(0, "minecraft:bow", 1, 0)
        val steps = parseSteps(
            """
            {"id":"d1","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"c1","type":"use_item","hand":"main_hand","end_mode":"cancel"}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-cancel", "bow-cancel", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok())

        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, steps[0], 0L).status())
        assertTrue(port.usingItem)

        port.advanceTo(20L)
        executor.startStep(sub.jobId(), steps[1], 20L)
        val cancelOut = executor.survivalHandler.executeUseItem(null, null, steps[1], 20L)
        assertEquals(StepExecutionStatus.SUCCEEDED, cancelOut.status(), cancelOut.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(1, port.stopCalls)
        assertEquals(0, port.releaseCalls)
        assertEquals(16, port.arrowsInInventory)
        assertTrue(port.projectileIds.isEmpty())
        assertFalse(port.usingItem)
        assertFalse(executor.hasHeldUse())
        assertTrue(cancelOut.detail().contains("stopUsingItem"), cancelOut.detail())
    }

    @Test
    fun `slot change hand switch item swap target loss preemption stop and incompatible steps cancel without restart or fire`() {
        val cases = listOf("hand_switch", "slot_change", "item_swap", "target_lost", "preempt", "stop", "incompatible_step")
        for (mode in cases) {
            val (executor, control, port) = newFixture()
            port.setMainHand(0, "minecraft:bow", 1, 0)
            port.setOffHand("minecraft:shield", 1, 0)
            val targetId = UUID.randomUUID()
            val tgt = FakeVanillaTarget(targetId, Vec3(8.0, 65.0, 0.0))
            port.target = tgt
            port.targetsByUuid[targetId] = tgt

            val holdStep = parseSteps("""{"id":"h","type":"use_item","hand":"main_hand","end_mode":"hold","entity_uuid":"$targetId"}""")[0]
            val moveStep = parseSteps("""{"id":"m","type":"move_to","pos":{"x":1,"y":64,"z":0}}""")[0]
            val releaseStep = parseSteps("""{"id":"r","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20}""")[0]
            val offRelease = parseSteps("""{"id":"r","type":"use_item","hand":"off_hand","end_mode":"release"}""")[0]
            val openStep = parseSteps("""{"id":"o","type":"open_container","pos":{"x":1,"y":64,"z":1}}""")[0]

            val sub = control.submitPlan("w", "req-$mode", mode, PlanBudgetDto.defaults(), listOf(holdStep, moveStep, releaseStep), true)
            assertTrue(sub.ok(), mode)
            port.advanceTo(0L)
            executor.startStep(sub.jobId(), holdStep, 0L)
            assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, holdStep, 0L).status(), mode)
            assertTrue(port.usingItem, mode)
            assertEquals(1, port.useItemCalls, mode)

            port.advanceTo(10L)
            when (mode) {
                "hand_switch" -> {
                    executor.startStep(sub.jobId(), offRelease, 10L)
                    val out = executor.survivalHandler.executeUseItem(null, null, offRelease, 10L)
                    assertEquals(StepExecutionStatus.FAILED, out.status(), mode)
                }
                "slot_change" -> {
                    executor.startStep(sub.jobId(), moveStep, 10L)
                    port.hotbarSlot = 1
                    executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 10L)
                    assertFalse(port.usingItem, mode)
                    executor.startStep(sub.jobId(), releaseStep, 11L)
                    val out = executor.survivalHandler.executeUseItem(null, null, releaseStep, 11L)
                    assertEquals(StepExecutionStatus.FAILED, out.status(), mode)
                }
                "item_swap" -> {
                    executor.startStep(sub.jobId(), moveStep, 10L)
                    port.setMainHand(0, "minecraft:diamond_sword", 1, 0)
                    executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 10L)
                    assertFalse(port.usingItem, mode)
                    executor.startStep(sub.jobId(), releaseStep, 11L)
                    val out = executor.survivalHandler.executeUseItem(null, null, releaseStep, 11L)
                    assertEquals(StepExecutionStatus.FAILED, out.status(), mode)
                }
                "target_lost" -> {
                    executor.startStep(sub.jobId(), releaseStep, 10L)
                    tgt.alive = false
                    val out = executor.survivalHandler.executeUseItem(null, null, releaseStep, 10L)
                    assertEquals(StepExecutionStatus.FAILED, out.status(), mode)
                }
                "preempt" -> {
                    executor.startStep(sub.jobId(), moveStep, 10L)
                    val saved = executor.suspendForPreemption(null)
                    assertNotNull(saved, mode)
                    assertFalse(port.usingItem, mode)
                    executor.resumeAfterPreemption(sub.jobId(), saved!!)
                    assertFalse(port.usingItem, mode)
                    assertFalse(executor.hasHeldUse(), mode)
                }
                "stop" -> {
                    executor.startStep(sub.jobId(), moveStep, 10L)
                    control.triggerStop("owner_stop", 10L, null)
                    assertFalse(port.usingItem, mode)
                    assertFalse(port.inputState.isSustainedUseActive(), mode)
                    assertFalse(port.inputState.hasMovementInput(), mode)
                    assertEquals(ItemUseOutcome.CANCELLED, port.inputState.getLastItemUseOutcome(), mode)
                    assertFalse(executor.hasHeldUse(), mode)
                }
                "incompatible_step" -> {
                    executor.startStep(sub.jobId(), openStep, 10L)
                    assertFalse(port.usingItem, mode)
                    assertFalse(executor.hasHeldUse(), mode)
                }
            }

            assertEquals(1, port.useItemCalls, "$mode must not restart useItem")
            assertEquals(0, port.releaseCalls, "$mode must never turn cancel into release/fire")
            assertEquals(1, port.stopCalls, "$mode must cancel once via stopUsingItem")
            assertEquals(16, port.arrowsInInventory, "$mode must not consume arrow")
            assertTrue(port.projectileIds.isEmpty(), "$mode must not spawn projectile")
        }
    }

    @Test
    fun `natural completion of consumable held across move_to settles exactly once`() {
        val port = VanillaLikeUsePort()
        val journal = OperationJournal()
        val exec2 = ActionExecutor(AccessPolicy(), journal)
        exec2.survivalHandler.setUsePortForTest(port)
        val ctrl2 = ActionControl(OwnerRegistry(HomePaths(dir)), AccessPolicy(), journal, exec2) { _, _ -> }
        exec2.setRuntimeContext(null) { ctrl2.isStopped }
        port.setMainHand(0, "minecraft:cooked_beef", 2, 0)

        val steps = parseSteps(
            """
            {"id":"eat_hold","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"walk","type":"move_to","pos":{"x":2,"y":64,"z":0}},
            {"id":"eat_rel","type":"use_item","hand":"main_hand","end_mode":"release"}
            """.trimIndent()
        )
        val sub = ctrl2.submitPlan("w", "req-food", "food-hold", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok())

        port.advanceTo(0L)
        exec2.startStep(sub.jobId(), steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, exec2.survivalHandler.executeUseItem(null, null, steps[0], 0L).status())
        assertEquals(1, port.useItemCalls)

        // Move across tick 32 where cooked_beef completes natively
        port.advanceTo(10L)
        exec2.startStep(sub.jobId(), steps[1], 10L)
        port.advanceTo(33L)
        exec2.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 33L)
        exec2.clearStep(null, false)

        val receiptAfterWalk = journal.buildJobReceipt(sub.jobId())
        val confirmedNaturalOps = receiptAfterWalk.operations().count { it.effects() == EffectsState.CONFIRMED }
        assertEquals(1, confirmedNaturalOps, "Natural completion must settle once when observed")
        assertEquals(1, port.mainHandCounts[0])

        // Follow-up release must NOT restart, release, or emit a second confirmed settlement
        port.advanceTo(35L)
        exec2.startStep(sub.jobId(), steps[2], 35L)
        val endOut = exec2.survivalHandler.executeUseItem(null, null, steps[2], 35L)
        assertEquals(StepExecutionStatus.SUCCEEDED, endOut.status(), endOut.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.releaseCalls)
        val receiptAfterEnd = journal.buildJobReceipt(sub.jobId())
        assertEquals(1, receiptAfterEnd.operations().count { it.effects() == EffectsState.CONFIRMED })
        assertEquals(1, port.mainHandCounts[0])
        assertFalse(exec2.hasHeldUse())
    }

    @Test
    fun `borrowed scaffold invalidation never overwrites explicit hotbar or equip selection`() {
        val (executor, control, port) = newFixture()
        // Explicit selection AFTER scaffold borrow matches scaffold item -> cleared and NOT restored
        executor.recordBorrowedScaffold(0, 12, 2, "minecraft:stone_shovel", "minecraft:cobblestone")
        executor.recordExplicitToolSelection(null, "minecraft:cobblestone", 2)
        executor.invalidateBorrowedScaffoldForHotbarSelection(2)
        assertNull(executor.borrowedScaffold)

        // Explicit selection of a slot BEFORE a temporary swap onto that same slot -> NOT discarded
        executor.recordExplicitToolSelection(null, "minecraft:iron_pickaxe", 2)
        executor.recordBorrowedScaffold(2, 12, 2, "minecraft:iron_pickaxe", "minecraft:cobblestone")
        assertNotNull(executor.borrowedScaffold)

        // ActionControl COMPLETE transition clears an orphaned HeldUseSession via stopUsingItem
        port.setOffHand("minecraft:shield", 1, 0)
        val holdOnly = parseSteps("""{"id":"h","type":"use_item","hand":"off_hand","end_mode":"hold"}""")
        val sub = control.submitPlan("w", "req-job-end", "job-end", PlanBudgetDto.defaults(), holdOnly, true)
        assertTrue(sub.ok())
        port.advanceTo(0L)
        executor.startStep(sub.jobId(), holdOnly[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, holdOnly[0], 0L).status())
        assertFalse(executor.hasActiveStep())
        assertTrue(executor.hasHeldUse())
        assertTrue(port.usingItem)
        val kindEnum = ActionControl::class.java.declaredClasses.single { it.simpleName == "TransitionKind" }
        val completeKind = kindEnum.enumConstants.single { (it as Enum<*>).name == "COMPLETE" }
        val cleanup = ActionControl::class.java.getDeclaredMethod(
            "cleanupStepTransition", kindEnum, CompanionPlayer::class.java
        ).apply { isAccessible = true }
        cleanup.invoke(control, completeKind, null)
        assertFalse(executor.hasHeldUse())
        assertFalse(port.usingItem)
        assertEquals(1, port.stopCalls)
        assertEquals(0, port.releaseCalls)

        // Compatible step policy matches ticket #65 contract
        assertTrue(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("move_to"))
        assertTrue(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("follow"))
        assertTrue(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("look_at"))
        assertTrue(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("use_item"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("open_container"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("break_block"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("place_block"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("drop_item"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("select_hotbar"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("equip_item"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("eat"))
        assertFalse(EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse("attack_entity"))
    }

    @Test
    fun `repeated hold extends original action startTick and immediate hit is distinguished from launch`() {
        val (executor, control, port) = newFixture()
        port.setMainHand(0, "minecraft:bow", 1, 0)
        val targetId = UUID.randomUUID()
        val tgt = FakeVanillaTarget(targetId, Vec3(4.0, 65.0, 0.0))
        port.target = tgt
        port.targetsByUuid[targetId] = tgt
        port.hitOnRelease = true

        val steps = parseSteps(
            """
            {"id":"h1","type":"use_item","hand":"main_hand","end_mode":"hold","use_ticks":5},
            {"id":"m1","type":"move_to","pos":{"x":1,"y":64,"z":0}},
            {"id":"h2","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"r1","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20,"entity_uuid":"$targetId"}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-extend", "extend-hold", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok())

        // Tick 0..5: first hold with use_ticks=5 transitions via FINISH_HOLD to HeldUseSession
        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        assertEquals(StepExecutionStatus.IN_PROGRESS, executor.survivalHandler.executeUseItem(null, null, steps[0], 0L).status())
        port.advanceTo(5L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, steps[0], 5L).status())
        assertTrue(port.usingItem)
        assertTrue(executor.hasHeldUse())
        assertEquals(1, port.useItemCalls)

        // Move across ticks 6..11
        port.advanceTo(6L)
        executor.startStep(sub.jobId(), steps[1], 6L)
        port.advanceTo(11L)
        executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 11L)
        executor.clearStep(null, false)

        // Second hold at tick 12 reuses original hold (NO second useItem, NO stopUsingItem)
        port.advanceTo(12L)
        executor.startStep(sub.jobId(), steps[2], 12L)
        val hold2 = executor.survivalHandler.executeUseItem(null, null, steps[2], 12L)
        assertEquals(StepExecutionStatus.SUCCEEDED, hold2.status(), hold2.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(0, port.releaseCalls)
        assertTrue(executor.hasHeldUse())

        // Release with use_ticks=20 at tick 20 fires immediately because startTick remained 0
        port.advanceTo(20L)
        executor.startStep(sub.jobId(), steps[3], 20L)
        val rel = executor.survivalHandler.executeUseItem(null, null, steps[3], 20L)
        assertEquals(StepExecutionStatus.SUCCEEDED, rel.status(), rel.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(1, port.releaseCalls)
        assertEquals(20L, port.releasedChargeTicks)
        assertTrue(rel.detail().contains("projectile_launched"), rel.detail())
        assertTrue(rel.detail().contains("hit_confirmed"), rel.detail())
    }

    @Test
    fun `wait-gap natural completion settles once without restarting or double-settling`() {
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal)
        val port = VanillaLikeUsePort()
        executor.survivalHandler.setUsePortForTest(port)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), AccessPolicy(), journal, executor) { _, _ -> }
        executor.setRuntimeContext(null) { control.isStopped }
        port.setMainHand(0, "minecraft:cooked_beef", 1, 0) // final item in stack -> becomes minecraft:air

        val steps = parseSteps(
            """
            {"id":"eh","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"er","type":"use_item","hand":"main_hand","end_mode":"release"}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-last-food", "last-food", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok())

        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, steps[0], 0L).status())
        assertEquals(1, port.useItemCalls)

        // No compatible move_to polled tick 32: food finishes during wait gap and stack becomes air
        port.advanceTo(35L)
        assertFalse(port.usingItem)
        assertEquals("minecraft:air", port.getItemIdInHand(InteractionHand.MAIN_HAND))
        executor.startStep(sub.jobId(), steps[1], 35L)
        val rel = executor.survivalHandler.executeUseItem(null, null, steps[1], 35L)
        assertEquals(StepExecutionStatus.SUCCEEDED, rel.status(), rel.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.releaseCalls)
        assertEquals(0, port.stopCalls)
        assertEquals(1, journal.buildJobReceipt(sub.jobId()).operations().count { it.effects() == EffectsState.CONFIRMED })
        assertTrue(rel.detail().contains("completed naturally"), rel.detail())
    }

    @Test
    fun `external self-rescue cancel during move_to does not restart or release on subsequent use_item`() {
        val (executor, control, port) = newFixture()
        port.setMainHand(0, "minecraft:bow", 1, 0)
        val steps = parseSteps(
            """
            {"id":"h","type":"use_item","hand":"main_hand","end_mode":"hold"},
            {"id":"m","type":"move_to","pos":{"x":2,"y":64,"z":0}},
            {"id":"r","type":"use_item","hand":"main_hand","end_mode":"release","use_ticks":20}
            """.trimIndent()
        )
        val sub = control.submitPlan("w", "req-rescue", "rescue-cancel", PlanBudgetDto.defaults(), steps, true)
        assertTrue(sub.ok())

        port.advanceTo(0L)
        executor.startStep(sub.jobId(), steps[0], 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.survivalHandler.executeUseItem(null, null, steps[0], 0L).status())
        assertTrue(port.usingItem)

        // Simulate SelfRescueController cancelling active item use mid-move
        port.advanceTo(5L)
        executor.startStep(sub.jobId(), steps[1], 5L)
        port.clearSustainedItemUse()
        executor.survivalHandler.observeHeldUseDuringCompatibleStep(null, null, 6L)

        // Subsequent release must NOT restart bow draw or fire arrow
        port.advanceTo(20L)
        executor.startStep(sub.jobId(), steps[2], 20L)
        val out = executor.survivalHandler.executeUseItem(null, null, steps[2], 20L)
        assertEquals(StepExecutionStatus.FAILED, out.status(), out.detail())
        assertEquals(1, port.useItemCalls)
        assertEquals(0, port.releaseCalls)
        assertEquals(1, port.stopCalls)
        assertEquals(16, port.arrowsInInventory)
        assertTrue(port.projectileIds.isEmpty())
        assertFalse(executor.hasHeldUse())
    }
}
