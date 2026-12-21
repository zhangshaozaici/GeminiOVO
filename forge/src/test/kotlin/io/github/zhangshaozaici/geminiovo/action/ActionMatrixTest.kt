package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.control.UnresolvedDependencyGuard
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import net.minecraft.SharedConstants
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test

class ActionMatrixTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
        }

        private val POS_A = BlockPosDto(10, 64, 10)
        private val POS_B = BlockPosDto(20, 64, 20)
        private val DIM = AccessPolicy.DEFAULT_DIMENSION
        private val POLICY = AccessPolicy()

        private fun step(
            type: String,
            pos: BlockPosDto? = POS_A,
            itemId: String? = "minecraft:iron_ingot",
            itemTag: String? = null,
            slotIndex: Int? = 0,
            hotbarSlot: Int? = 0,
            hand: String? = "main_hand",
            entityUuid: String? = "11111111-1111-4111-8111-111111111111",
            entityType: String? = "minecraft:cow",
            expectedMenuGen: Long? = 1L,
            recipeId: String? = null,
            allowClear: Boolean? = null,
            condition: String? = null,
            bodySteps: List<PlanStepDto> = emptyList(),
            thenSteps: List<PlanStepDto> = emptyList()
        ): PlanStepDto = PlanStepDto(
            "s-$type", type, pos, null, null, if (type == "transfer_item") "take" else null,
            itemId, 1, null, null, 1, "msg", null, condition,
            thenSteps, emptyList(), bodySteps, 1, emptyMap(),
            slotIndex, 0, if (type == "menu_click") "PICKUP" else null,
            expectedMenuGen, "up", hotbarSlot, hand, itemTag, null, null, null, DIM,
            recipeId, null, entityUuid, entityType, null,
            null, null, allowClear
        )

        private fun collidingFootprintFor(type: String): OperationJournal.UnresolvedFootprint? = when (type) {
            "open_container", "close_container", "transfer_item" ->
                OperationJournal.UnresolvedFootprint("op-c", "job-u", "take", "minecraft:iron_ingot", POS_A, setOf(POS_A), DIM, false, false)
            "drop_item", "deliver_to_owner" ->
                OperationJournal.UnresolvedFootprint("op-i", "job-u", "drop", "minecraft:iron_ingot", null, emptySet(), DIM, false, false)
            "menu_click" ->
                OperationJournal.UnresolvedFootprint("op-mc", "job-u", "menu_click", "minecraft:iron_ingot", POS_A, setOf(POS_A), DIM, false, false)
            "break_block", "place_block", "use_block" ->
                OperationJournal.UnresolvedFootprint("op-w", "job-u", "use_block", "minecraft:lever", POS_A, setOf(POS_A), DIM, false, false)
            "select_hotbar" ->
                OperationJournal.UnresolvedFootprint("op-sh", "job-u", "use_item", "minecraft:bucket", null, emptySet(), DIM, false, false)
            "use_item" ->
                OperationJournal.UnresolvedFootprint("op-ui", "job-u", "use_item", "minecraft:iron_ingot", null, emptySet(), DIM, false, false)
            "craft" ->
                OperationJournal.UnresolvedFootprint("op-cr", "job-u", "craft", "minecraft:stick", null, emptySet(), DIM, false, false)
            "smelt" ->
                OperationJournal.UnresolvedFootprint("op-sm", "job-u", "smelt_load", "minecraft:iron_ingot", POS_A, setOf(POS_A), DIM, false, false)
            "eat" ->
                OperationJournal.UnresolvedFootprint("op-ea", "job-u", "eat", "minecraft:bread", null, emptySet(), DIM, false, false)
            "attack_entity", "use_entity" ->
                OperationJournal.UnresolvedFootprint("op-en", "job-u", "attack_entity", "minecraft:cow", null, emptySet(), DIM, false, false)
            "mount_entity", "dismount" ->
                OperationJournal.UnresolvedFootprint("op-vh", "job-u", "mount", "minecraft:boat", null, emptySet(), DIM, false, false)
            "sleep" ->
                OperationJournal.UnresolvedFootprint("op-sl", "job-u", "sleep", "minecraft:bed", POS_A, setOf(POS_A), DIM, false, false)
            "harvest_blocks" ->
                OperationJournal.UnresolvedFootprint("op-hb", "job-u", "break_block", "minecraft:oak_log", POS_A, setOf(POS_A), DIM, false, false)
            "equip_item" ->
                OperationJournal.UnresolvedFootprint("op-eq", "job-u", "use_item", "minecraft:iron_axe", null, emptySet(), DIM, false, false)
            else -> null
        }

        private fun independentFootprintFor(type: String): OperationJournal.UnresolvedFootprint = when (type) {
            "drop_item", "deliver_to_owner", "use_item", "eat", "craft", "smelt", "select_hotbar" ->
                OperationJournal.UnresolvedFootprint("op-ind", "job-u", "use_block", "minecraft:lever", POS_B, setOf(POS_B), DIM, false, false)
            "attack_entity", "use_entity", "mount_entity", "dismount" ->
                OperationJournal.UnresolvedFootprint("op-ind", "job-u", "use_block", "minecraft:lever", POS_B, setOf(POS_B), DIM, false, false)
            else ->
                OperationJournal.UnresolvedFootprint("op-ind", "job-u", "use_block", "minecraft:lever", POS_B, setOf(POS_B), DIM, false, false)
        }
    }

    @Test
    fun `ActionRegistry exposes all 29 actions with complete guard, budget, and interruptibility matrix`() {
        val allSpecs = ActionRegistry.all().toList()
        assertEquals(29, allSpecs.size, "Expected exactly 29 registered actions")

        val expectedBreakBudget = setOf("break_block", "harvest_blocks")
        val expectedPlaceBudget = setOf("place_block")
        val expectedReadOnly = setOf(
            "look_at", "move_to", "follow", "say", "wait", "branch", "loop", "collect_drops"
        )
        val expectedInterruptible = setOf(
            "look_at", "move_to", "follow", "open_container", "close_container", "say", "wait",
            "branch", "loop", "select_hotbar", "sleep", "mount_entity", "dismount", "collect_drops"
        )
        val expectedEntityMutating = setOf("attack_entity", "use_entity", "mount_entity", "dismount")
        val conservativeGuardPending = emptySet<String>()

        for (spec in allSpecs) {
            val type = spec.type()
            assertEquals(type in expectedBreakBudget, spec.requiresBreakBudget(), "$type breakBudget flag")
            assertEquals(type in expectedPlaceBudget, spec.requiresPlaceBudget(), "$type placeBudget flag")
            assertEquals(type !in expectedInterruptible, spec.unsafeToPreempt(), "$type unsafeToPreempt flag")
            assertEquals(type in expectedEntityMutating, spec.mutatesEntity(), "$type mutatesEntity flag")
            assertEquals(type !in expectedReadOnly, spec.mutatesAnyWrite(), "$type mutatesAnyWrite flag")

            val candidate = step(
                type = type,
                itemId = if (type == "eat") "minecraft:bread" else "minecraft:iron_ingot",
                bodySteps = if (type == "loop") listOf(step("wait")) else emptyList()
            )

            // Every colliding action must be blocked in BEFORE_EXECUTE
            val colliding = collidingFootprintFor(type)
            if (colliding != null) {
                val blocked = UnresolvedDependencyGuard.checkSingleStep(
                    candidate, "job-new", null, POLICY, null, POS_A, listOf(colliding),
                    UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
                )
                assertFalse(blocked.allowed(), "Action '$type' must be blocked on colliding unresolved footprint ${colliding.opId}")
                assertEquals("UNRESOLVED_CONFLICT", blocked.errorCode())

                // Positive control: genuinely independent footprint must still be allowed
                val allowed = UnresolvedDependencyGuard.checkSingleStep(
                    candidate, "job-new", null, POLICY, null, POS_A, listOf(independentFootprintFor(type)),
                    UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
                )
                if (type in conservativeGuardPending) {
                    assertFalse(allowed.allowed(), "Conservative guard should block '$type' until Round 3B disjoint wiring")
                    assertEquals("UNRESOLVED_CONFLICT", allowed.errorCode())
                } else {
                    assertTrue(allowed.allowed(), "Action '$type' must be allowed on independent footprint: ${allowed.reason()}")
                }
            } else {
                // Non-mutating actions remain allowed (including branch/loop with safe condition/body)
                val allowed = UnresolvedDependencyGuard.checkSingleStep(
                    candidate, "job-new", null, POLICY, null, POS_A,
                    listOf(OperationJournal.UnresolvedFootprint("op-any", "job-u", "take", "minecraft:iron_ingot", POS_A, setOf(POS_A), DIM, false, false)),
                    UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
                )
                assertTrue(allowed.allowed(), "Non-mutating action '$type' should be allowed: ${allowed.reason()}")
            }
        }
    }

    @Test
    fun `R2 guard blocks colliding use_block, menu_click, tag, entity, and cross-dimension edge cases while allowing disjoint targets`() {
        val unresolvedUseA = OperationJournal.UnresolvedFootprint(
            "op-u-a", "job-1", "use_block", "minecraft:lever", POS_A, setOf(POS_A), DIM, false, false
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("use_block", pos = POS_A), "job-2", null, POLICY, null, null, listOf(unresolvedUseA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                step("use_block", pos = POS_B), "job-2", null, POLICY, null, null, listOf(unresolvedUseA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        val unresolvedMcA = OperationJournal.UnresolvedFootprint(
            "op-mc-a", "job-1", "menu_click", "minecraft:iron_ingot", POS_A, setOf(POS_A), DIM, false, false
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("menu_click", pos = POS_A, slotIndex = 0), "job-2", null, POLICY, null, POS_A, listOf(unresolvedMcA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        // Same item (iron_ingot) on another container still collides via shared inventory footprint
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("menu_click", pos = POS_B, itemId = "minecraft:iron_ingot", slotIndex = 0, expectedMenuGen = 2L),
                "job-2", null, POLICY, null, POS_B, listOf(unresolvedMcA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        // Disjoint container, menu generation, AND item -> allowed
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                step("menu_click", pos = POS_B, itemId = "minecraft:gold_ingot", slotIndex = 0, expectedMenuGen = 2L),
                "job-2", null, POLICY, null, POS_B, listOf(unresolvedMcA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // item_tag cannot be proven disjoint from unresolved inventory write -> block
        val unresolvedIron = OperationJournal.UnresolvedFootprint(
            "op-iron", "job-1", "drop", "minecraft:iron_ingot", null, emptySet(), DIM, false, false
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("transfer_item", pos = POS_B, itemId = null, itemTag = "minecraft:logs"),
                "job-2", null, POLICY, null, POS_B, listOf(unresolvedIron),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // move_to with allowClear=true collides with unresolved world write in same dimension
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("move_to", pos = POS_B, allowClear = true), "job-2", null, POLICY, null, null, listOf(unresolvedUseA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                step("move_to", pos = POS_B, allowClear = false), "job-2", null, POLICY, null, null, listOf(unresolvedUseA),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // Enriched footprint fields: double-chest cluster, cross-dimension, entity UUID, and slot collision
        val half1 = BlockPosDto(3, 64, 3)
        val half2 = BlockPosDto(4, 64, 3)
        val doubleChestTake = OperationJournal.UnresolvedFootprint(
            "op-dc", "job-1", "take", "minecraft:iron_ingot", half1, setOf(half1, half2), DIM, false, false,
            7, 5L, 0, -1, null
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("use_block", pos = half2), "job-2", null, POLICY, null, null, listOf(doubleChestTake),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                PlanStepDto(
                    "u-nether", "use_block", half1, null, null, null, null, null,
                    null, null, null, null, null, null,
                    emptyList(), emptyList(), emptyList(), null, emptyMap(),
                    null, null, null, null, null, null,
                    null, null, null, null, null, "minecraft:the_nether",
                    null, null, null, null, null, null, null, null
                ),
                "job-2", null, POLICY, null, null, listOf(doubleChestTake),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        // Reopening chest with newer menuGeneration does NOT bypass cluster collision
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("menu_click", pos = half1, slotIndex = 0, expectedMenuGen = 6L),
                "job-2", null, POLICY, null, half1, listOf(doubleChestTake),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        val uuidA = java.util.UUID.fromString("11111111-1111-4111-8111-111111111111")
        val uuidB = java.util.UUID.fromString("22222222-2222-4222-8222-222222222222")
        val entityOp = OperationJournal.UnresolvedFootprint(
            "op-ent", "job-1", "attack_entity", "minecraft:cow", null, emptySet(), DIM, false, false,
            0, 0L, null, 42, uuidA
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("attack_entity", entityUuid = uuidA.toString()), "job-2", null, POLICY, null, null, listOf(entityOp),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                step("attack_entity", entityUuid = uuidB.toString()), "job-2", null, POLICY, null, null, listOf(entityOp),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // Slot-specific hotbar guard: offhand slot 45 allows hotbar 0 (menu slot 36), blocks slot 36
        val offhandFootprint = OperationJournal.UnresolvedFootprint(
            "op-oh", "job-1", "use_item", "minecraft:bucket", null, emptySet(), DIM, false, false,
            0, 0L, 45, -1, null
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                step("select_hotbar", hotbarSlot = 0), "job-2", null, POLICY, null, null, listOf(offhandFootprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        val hotbar0Footprint = OperationJournal.UnresolvedFootprint(
            "op-hb0", "job-1", "use_item", "minecraft:ender_pearl", null, emptySet(), DIM, false, false,
            0, 0L, 36, -1, null
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("select_hotbar", hotbarSlot = 0), "job-2", null, POLICY, null, null, listOf(hotbar0Footprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // menu_click with omitted itemId/itemTag must still block against unresolved inventory writes
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                step("menu_click", pos = POS_B, itemId = null, itemTag = null, slotIndex = 0, expectedMenuGen = 2L),
                "job-2", null, POLICY, null, POS_B, listOf(unresolvedIron),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )

        // menu_click SWAP collides with unresolved slot-sensitive use_item on swapped hotbar (0 -> 36) / offhand (40 -> 45)
        fun swapStep(button: Int) = PlanStepDto(
            "mc-swap-$button", "menu_click", POS_B, null, null, null, "minecraft:gold_ingot", 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            0, button, "SWAP", 2L, null, null, null, null, null, null, null, DIM,
            null, null, null, null, null, null, null, null
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                swapStep(0), "job-2", null, POLICY, null, POS_B, listOf(hotbar0Footprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertTrue(
            UnresolvedDependencyGuard.checkSingleStep(
                swapStep(0), "job-2", null, POLICY, null, POS_B, listOf(offhandFootprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSingleStep(
                swapStep(40), "job-2", null, POLICY, null, POS_B, listOf(offhandFootprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
    }

    @Test
    fun `F2 pending adjacent placement survives export and blocks a second face aimed there`() {
        val journal = OperationJournal()
        val target = BlockPosDto(10, 65, 10)
        val op = journal.beginBlockOp(OperationJournal.OpKind.USE_BLOCK, "old", "a", DIM, BlockPosDto(11, 65, 10), "minecraft:dirt", null, 1L)
        journal.setSecondaryBlockTarget(op.opId, target, "minecraft:air", null)
        journal.markTransferClickIssued(op.opId, true)
        journal.markOpMissingTimeout(op.opId, 31L, "held")
        val restored = OperationJournal().apply { restoreUnresolvedRecords(journal.exportUnresolvedRecords()) }
        for (current in listOf(journal, restored)) {
            val pending = current.allUnresolvedFootprints
            fun allowed(s: PlanStepDto) = UnresolvedDependencyGuard.checkSingleStep(
                s, "new", null, POLICY, null, null, pending, UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
            assertFalse(allowed(step("break_block", pos = target)))
            assertFalse(allowed(step("use_block", pos = POS_A)))
            assertTrue(allowed(step("use_block", pos = BlockPosDto(50, 64, 50))))
        }
        assertFalse(restored.markRestoredInventoryVerified(null))
        assertFalse(restored.markRestoredContainerVerified(DIM, listOf(op.containerPos), null))
        assertFalse(restored.markRestoredContainerVerified("minecraft:the_nether", listOf(target), null))
        assertEquals(1, restored.allUnresolvedFootprints.size)
        assertTrue(restored.markRestoredContainerVerified(DIM, listOf(target), null))
        assertTrue(restored.allUnresolvedFootprints.isEmpty())
    }

    @Test
    fun `F2 ambiguous block packet cannot confirm two operations sharing a secondary target`() {
        val journal = OperationJournal()
        val target = BlockPosDto(10, 65, 10)
        val ops = listOf(POS_A, BlockPosDto(11, 65, 10)).mapIndexed { i, pos ->
            val op = journal.beginBlockOp(OperationJournal.OpKind.USE_BLOCK, "job-$i", "s", DIM, pos, "minecraft:dirt", null, 1L)
            journal.setSecondaryBlockTarget(op.opId, target, "minecraft:air", null)
            journal.markTransferClickIssued(op.opId, true)
            journal.markOpMissingTimeout(op.opId, 31L, "held")
            op
        }
        val packet = PacketEvidenceBus.BlockUpdateEvidence("shared", 34L, target, "minecraft:stone", DIM)
        repeat(2) { journal.onEvidence(packet) }
        assertTrue(ops.all { it.effects == EffectsState.UNKNOWN && !it.settled })
    }

    @Test
    fun `ActionRegistry describeActions returns versioned metadata driven by registry for all 29 actions`() {
        val all = ActionRegistry.describeActions(null)
        assertEquals("1.1.0", ActionRegistry.DEFINITION_VERSION)
        assertEquals(ActionRegistry.DEFINITION_VERSION, all["definition_version"])
        assertEquals(29, all["total_count"])
        assertEquals(29, all["matched_count"])
        @Suppress("UNCHECKED_CAST")
        val actions = all["actions"] as List<Map<String, Any>>
        assertEquals(29, actions.size)
        for (entry in actions) {
            val type = entry["type"] as String
            val spec = ActionRegistry.get(type)!!
            assertEquals(spec.category(), entry["category"])
            assertEquals(spec.requiresBreakBudget(), entry["requires_break_budget"])
            assertEquals(spec.requiresPlaceBudget(), entry["requires_place_budget"])
            assertTrue(entry.containsKey("required_params"))
            assertTrue(entry.containsKey("defaults"))
            assertTrue(entry.containsKey("mutual_exclusions"))
            @Suppress("UNCHECKED_CAST")
            val example = entry["example"] as Map<String, Any>
            assertEquals(type, example["type"], "Example type mismatch for $type")
        }

        val transfer = ActionRegistry.describeActions("transfer_item")
        assertEquals(1, transfer["matched_count"])
        @Suppress("UNCHECKED_CAST")
        val tEntry = (transfer["actions"] as List<Map<String, Any>>).single()
        assertEquals(listOf("item_id|item_tag"), tEntry["required_params"])
        assertEquals(mapOf("direction" to "take", "count" to 1), tEntry["defaults"])

        val breakBlock = ActionRegistry.describeActions("break_block")
        @Suppress("UNCHECKED_CAST")
        val bEntry = (breakBlock["actions"] as List<Map<String, Any>>).single()
        assertEquals(listOf("pos"), bEntry["required_params"])
        assertEquals(true, bEntry["requires_break_budget"])

        val prefix = ActionRegistry.describeActions("use_")
        @Suppress("UNCHECKED_CAST")
        val useTypes = (prefix["actions"] as List<Map<String, Any>>).map { it["type"] }
        assertEquals(listOf("use_block", "use_item", "use_entity"), useTypes)

        val missing = ActionRegistry.describeActions("nonexistent_action")
        assertEquals(0, missing["matched_count"])
        assertEquals(emptyList<Any>(), missing["actions"])
    }

    @Test
    fun `C1 harvest_blocks, equip_item, modifiers, on_fail, and composite budget validate strictly`() {
        fun fullStep(
            id: String,
            type: String,
            pos: BlockPosDto? = null,
            itemId: String? = null,
            itemTag: String? = null,
            hotbarSlot: Int? = null,
            bodySteps: List<PlanStepDto> = emptyList(),
            radius: Int? = null,
            blockIds: List<String>? = null,
            order: String? = null,
            maxBlocks: Int? = null,
            autoApproach: Boolean? = null,
            autoEquip: Boolean? = null,
            skipIfAir: Boolean? = null,
            onFail: String? = null,
            rawExtras: Map<String, Any> = emptyMap()
        ) = PlanStepDto(
            id, type, pos, null, null, null, itemId, null,
            null, null, 1, "hi", null, null,
            emptyList(), emptyList(), bodySteps, 1, rawExtras,
            null, null, null, null, null, hotbarSlot,
            null, itemTag, null, null, null, DIM,
            null, null, null, null, null,
            null, null, null,
            null, null,
            radius, blockIds, order, maxBlocks, autoApproach, autoEquip, skipIfAir, onFail
        )

        val origin = BlockPosDto(12, 66, -4)
        val validHarvest = fullStep(
            "hb1", "harvest_blocks", pos = origin, radius = 3,
            blockIds = listOf(" minecraft:oak_log "), maxBlocks = 6
        )
        assertEquals(null, ActionRegistry.validate(validHarvest))
        val canonHarvest = ActionRegistry.canonicalizeDefaults(validHarvest)
        assertEquals("nearest", canonHarvest.order())
        assertEquals(listOf("minecraft:oak_log"), canonHarvest.blockIds())
        assertEquals(true, canonHarvest.autoApproach())
        assertEquals(true, canonHarvest.autoEquip())
        assertEquals(true, canonHarvest.skipIfAir())
        assertEquals("fail", canonHarvest.onFail())
        assertEquals(3, canonHarvest.radius())
        assertEquals(6, canonHarvest.maxBlocks())

        // Invalid harvest_blocks cases
        assertTrue(ActionRegistry.validate(fullStep("hb-nopos", "harvest_blocks", radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-r0", "harvest_blocks", pos = origin, radius = 0, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-r9", "harvest_blocks", pos = origin, radius = 9, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-rnull", "harvest_blocks", pos = origin, radius = null, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-empty", "harvest_blocks", pos = origin, radius = 3, blockIds = emptyList(), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-tag", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("#minecraft:logs"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-tag2", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("tag:minecraft:logs"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-wild", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:*_log"), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-blank", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("   "), maxBlocks = 6)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-m0", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 0)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-m65", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 65)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-mnull", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = null)) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-ord", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6, order = "sideways")) != null)
        assertTrue(ActionRegistry.validate(fullStep("hb-ord-blank", "harvest_blocks", pos = origin, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 6, order = " ")) != null)
        assertEquals(null, ActionRegistry.validate(fullStep("hb-bot", "harvest_blocks", pos = origin, radius = 8, blockIds = listOf("minecraft:oak_log"), maxBlocks = 64, order = "bottom_up", onFail = "skip")))
        assertEquals(null, ActionRegistry.validate(fullStep("hb-top", "harvest_blocks", pos = origin, radius = 1, blockIds = listOf("minecraft:oak_log"), maxBlocks = 1, order = "TOP_DOWN", onFail = "fail")))

        // equip_item valid/invalid
        val validEquip = fullStep("eq1", "equip_item", itemId = " minecraft:iron_axe ", hotbarSlot = 0)
        assertEquals(null, ActionRegistry.validate(validEquip))
        val canonEquip = ActionRegistry.canonicalizeDefaults(validEquip)
        assertEquals("minecraft:iron_axe", canonEquip.itemId())
        assertEquals(0, canonEquip.hotbarSlot())
        assertEquals("fail", canonEquip.onFail())
        val validEquipNoSlot = fullStep("eq2", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = null)
        assertNull(ActionRegistry.validate(validEquipNoSlot))
        assertNull(ActionRegistry.canonicalizeDefaults(validEquipNoSlot).hotbarSlot())

        assertTrue(ActionRegistry.validate(fullStep("eq-null", "equip_item", itemId = null)) != null)
        assertTrue(ActionRegistry.validate(fullStep("eq-blank", "equip_item", itemId = "  ")) != null)
        assertNull(ActionRegistry.validate(fullStep("eq-tag", "equip_item", itemId = "#minecraft:axes")))
        assertNull(ActionRegistry.validate(fullStep("eq-tag2", "equip_item", itemId = "tag:minecraft:axes")))
        assertNull(ActionRegistry.validate(fullStep("eq-itag-only", "equip_item", itemId = null, itemTag = "#minecraft:axes")))
        assertNull(ActionRegistry.validate(fullStep("eq-itag", "equip_item", itemId = "minecraft:iron_axe", itemTag = "minecraft:axes")))
        assertNull(ActionRegistry.validate(fullStep("eq-slot-ok", "equip_item", itemId = "minecraft:shield", rawExtras = mapOf("slot" to "offhand"))))
        assertNull(ActionRegistry.validate(fullStep("eq-slot-auto", "equip_item", itemTag = "#minecraft:axes", rawExtras = mapOf("slot" to "auto"))))
        assertTrue(ActionRegistry.validate(fullStep("eq-slot-bad", "equip_item", itemId = "minecraft:iron_axe", rawExtras = mapOf("slot" to "belt"))) != null)
        assertTrue(ActionRegistry.validate(fullStep("eq-low", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = -1)) != null)
        assertTrue(ActionRegistry.validate(fullStep("eq-high", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = 9)) != null)

        // Modifier allowance & atomic defaults
        val breakDefault = ActionRegistry.canonicalizeDefaults(fullStep("b-def", "break_block", pos = POS_A))
        assertEquals(true, breakDefault.autoApproach())
        assertEquals(false, breakDefault.autoEquip())
        assertEquals(false, breakDefault.skipIfAir())
        assertEquals("fail", breakDefault.onFail())
        assertEquals(null, ActionRegistry.validate(fullStep("b-ok", "break_block", pos = POS_A, autoApproach = true, autoEquip = true, skipIfAir = true, onFail = "skip")))
        assertEquals(null, ActionRegistry.validate(fullStep("p-ok", "place_block", pos = POS_A, autoApproach = true, autoEquip = true, onFail = "skip")))
        assertEquals(null, ActionRegistry.validate(fullStep("u-ok", "use_block", pos = POS_A, autoApproach = true, onFail = "skip")))

        assertTrue(ActionRegistry.validate(fullStep("s-app", "say", autoApproach = true)) != null)
        assertTrue(ActionRegistry.validate(fullStep("s-app-f", "say", autoApproach = false)) != null)
        assertTrue(ActionRegistry.validate(fullStep("s-eq", "say", autoEquip = true)) != null)
        assertTrue(ActionRegistry.validate(fullStep("u-eq", "use_block", pos = POS_A, autoEquip = true)) != null)
        assertTrue(ActionRegistry.validate(fullStep("p-air", "place_block", pos = POS_A, skipIfAir = true)) != null)
        assertTrue(ActionRegistry.validate(fullStep("u-air", "use_block", pos = POS_A, skipIfAir = true)) != null)
        assertTrue(ActionRegistry.validate(fullStep("b-badfail", "break_block", pos = POS_A, onFail = "ignore")) != null)
        assertTrue(ActionRegistry.validate(fullStep("b-blankfail", "break_block", pos = POS_A, onFail = " ")) != null)
        assertTrue(ActionRegistry.validate(fullStep("w-skip", "wait", onFail = "skip")) != null)
        assertTrue(ActionRegistry.validate(fullStep("br-skip", "branch", onFail = "skip")) != null)
        assertTrue(ActionRegistry.validate(fullStep("lp-skip", "loop", bodySteps = listOf(step("wait")), onFail = "skip")) != null)
        assertEquals(null, ActionRegistry.validate(fullStep("w-fail", "wait", onFail = "fail")))

        // describeActions for harvest_blocks & equip_item
        val hbDesc = ActionRegistry.describeActions("harvest_blocks")
        assertEquals("1.1.0", hbDesc["definition_version"])
        assertEquals(1, hbDesc["matched_count"])
        @Suppress("UNCHECKED_CAST")
        val hbEntry = (hbDesc["actions"] as List<Map<String, Any>>).single()
        assertEquals("world", hbEntry["category"])
        assertEquals(true, hbEntry["mutates_world"])
        assertEquals(true, hbEntry["requires_break_budget"])
        assertEquals(listOf("pos", "radius", "block_ids", "max_blocks"), hbEntry["required_params"])
        assertEquals(
            mapOf("order" to "nearest", "auto_approach" to true, "auto_equip" to true, "skip_if_air" to true, "on_fail" to "fail"),
            hbEntry["defaults"]
        )

        val eqDesc = ActionRegistry.describeActions("equip_item")
        assertEquals(1, eqDesc["matched_count"])
        @Suppress("UNCHECKED_CAST")
        val eqEntry = (eqDesc["actions"] as List<Map<String, Any>>).single()
        assertEquals("inventory", eqEntry["category"])
        assertEquals(true, eqEntry["mutates_inventory"])
        assertEquals(listOf("item_id|item_tag"), eqEntry["required_params"])

        val cdDesc = ActionRegistry.describeActions("collect_drops")
        assertEquals(1, cdDesc["matched_count"])
        @Suppress("UNCHECKED_CAST")
        val cdEntry = (cdDesc["actions"] as List<Map<String, Any>>).single()
        assertEquals("world", cdEntry["category"])
        assertEquals(false, cdEntry["mutates_world"])
        assertEquals(false, cdEntry["mutates_inventory"])

        // PlanBudgetDto.validateForComposite keeps legacy defaults unchanged
        val defaults = io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto.defaults()
        assertEquals(64, defaults.maxSteps())
        assertEquals(2400, defaults.maxTicks())
        assertEquals(10, defaults.maxLoops())
        assertEquals(0, defaults.breakBudget())
        assertEquals(0, defaults.placeBudget())
        assertEquals(null, io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(0, 0, 0, -1, -1).validateForComposite(false))
        assertEquals(null, io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(1, 1, 0, 0, 0).validateForComposite(true))
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(0, 100, 1, 1, 0).validateForComposite(true) != null)
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(-1, 100, 1, 1, 0).validateForComposite(true) != null)
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(10, 0, 1, 1, 0).validateForComposite(true) != null)
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(10, -5, 1, 1, 0).validateForComposite(true) != null)
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(10, 100, 1, -1, 0).validateForComposite(true) != null)
        assertTrue(io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto(10, 100, 1, 0, -1).validateForComposite(true) != null)
    }
}
