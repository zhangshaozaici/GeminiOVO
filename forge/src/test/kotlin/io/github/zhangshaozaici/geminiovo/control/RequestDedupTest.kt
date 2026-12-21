package io.github.zhangshaozaici.geminiovo.control

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.RandomAccessFile
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

class RequestDedupTest {

    private fun step(
        id: String = "s1",
        type: String = "wait",
        targetPos: BlockPosDto? = null,
        range: Double? = null,
        sprint: Boolean? = null,
        direction: String? = null,
        itemId: String? = null,
        count: Int? = null,
        allowPartial: Boolean? = null,
        maxWaitTicks: Int? = null,
        ticks: Int? = null,
        text: String? = null,
        replyTo: Long? = null,
        condition: String? = null,
        thenSteps: List<PlanStepDto> = emptyList(),
        elseSteps: List<PlanStepDto> = emptyList(),
        bodySteps: List<PlanStepDto> = emptyList(),
        maxIterations: Int? = null,
        rawExtras: Map<String, Any> = emptyMap()
    ): PlanStepDto = PlanStepDto(
        id, type, targetPos, range, sprint, direction, itemId, count,
        allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
        thenSteps, elseSteps, bodySteps, maxIterations, rawExtras
    )

    @Test
    fun `canonical hash equates default-normalized fields and key orders`() {
        val waitDefault = listOf(step(id = "w1", type = "wait", ticks = null))
        val waitExplicit = listOf(step(id = "w1", type = "wait", ticks = 1))

        val hNull = RequestDedupIndex.computeCanonicalHash("w1", null, "g", null, waitDefault)
        val hEmpty = RequestDedupIndex.computeCanonicalHash("w1", "", "g", PlanBudgetDto.defaults(), waitExplicit)
        val hSpaced = RequestDedupIndex.computeCanonicalHash("w1", "  NORMAL ", "g", PlanBudgetDto.defaults(), waitExplicit)
        assertEquals(hNull, hEmpty)
        assertEquals(hNull, hSpaced)

        val chest = BlockPosDto(4, 64, -2)
        val takeNull = listOf(
            step(
                id = "t1",
                type = "transfer_item",
                targetPos = chest,
                direction = null,
                itemId = "minecraft:iron_ingot",
                count = null,
                allowPartial = null
            )
        )
        val takeTake = listOf(
            step(
                id = "t1",
                type = "transfer_item",
                targetPos = chest,
                direction = "take",
                itemId = " minecraft:iron_ingot ",
                count = 1,
                allowPartial = true
            )
        )
        val takeUpper = listOf(
            step(
                id = "t1",
                type = "transfer_item",
                targetPos = chest,
                direction = "TAKE",
                itemId = "minecraft:iron_ingot",
                count = 1,
                allowPartial = true
            )
        )
        val takeExplicitFalse = listOf(
            step(
                id = "t1",
                type = "transfer_item",
                targetPos = chest,
                direction = "take",
                itemId = "minecraft:iron_ingot",
                count = 1,
                allowPartial = false
            )
        )
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", null, takeNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", PlanBudgetDto.defaults(), takeTake)
        )
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", null, takeTake),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", null, takeUpper)
        )
        assertNotEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", null, takeNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", null, takeExplicitFalse)
        )

        val deliverNull = listOf(
            step(id = "d1", type = "deliver_to_owner", itemId = "minecraft:bread", count = null, maxWaitTicks = null)
        )
        val deliverExplicit = listOf(
            step(id = "d1", type = "deliver_to_owner", itemId = "minecraft:bread", count = 1, maxWaitTicks = 160)
        )
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "deliver", null, deliverNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "deliver", null, deliverExplicit)
        )

        val moveNull = listOf(step(id = "m1", type = "move_to", targetPos = chest, range = null))
        val moveExplicit = listOf(step(id = "m1", type = "move_to", targetPos = chest, range = 2.2))
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "move", null, moveNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "move", null, moveExplicit)
        )

        val followNull = listOf(step(id = "f1", type = "follow", range = null))
        val followExplicit = listOf(step(id = "f1", type = "follow", range = 2.5))
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "follow", null, followNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "follow", null, followExplicit)
        )

        val loopNull = listOf(step(id = "l1", type = "loop", maxIterations = null))
        val loopExplicit = listOf(step(id = "l1", type = "loop", maxIterations = 1))
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "loop", null, loopNull),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "loop", null, loopExplicit)
        )

        val extrasA = linkedMapOf<String, Any>(
            "z" to 1,
            "a" to linkedMapOf("second" to true, "first" to "hello")
        )
        val extrasB = linkedMapOf<String, Any>(
            "a" to linkedMapOf("first" to "hello", "second" to true),
            "z" to 1L
        )
        val hExtrasA = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "extras", null, listOf(step(rawExtras = extrasA))
        )
        val hExtrasB = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "extras", null, listOf(step(rawExtras = extrasB))
        )
        assertEquals(hExtrasA, hExtrasB)
    }

    @Test
    fun `priority differences conflict and invalid priorities are rejected`() {
        val steps = listOf(step(id = "w1", type = "wait", ticks = 5))
        val hNormal = RequestDedupIndex.computeCanonicalHash("w1", "normal", "goal", null, steps)
        val hPreempt = RequestDedupIndex.computeCanonicalHash("w1", "preempt", "goal", null, steps)
        val hUrgent = RequestDedupIndex.computeCanonicalHash("w1", "urgent", "goal", null, steps)

        val idxNormal = RequestDedupIndex()
        idxNormal.record("req-np", "job-1", hNormal, 1, JobStatus.QUEUED)
        val npConflict = idxNormal.lookup("req-np", hPreempt)
        assertTrue(npConflict.found)
        assertTrue(npConflict.conflict)
        assertEquals("job-1", npConflict.jobId)

        val nuConflict = idxNormal.lookup("req-np", hUrgent)
        assertTrue(nuConflict.found)
        assertTrue(nuConflict.conflict)
        assertEquals("job-1", nuConflict.jobId)

        val idxPreempt = RequestDedupIndex()
        idxPreempt.record("req-pu", "job-2", hPreempt, 1, JobStatus.RUNNING)
        val puConflict = idxPreempt.lookup("req-pu", hUrgent)
        assertTrue(puConflict.found)
        assertTrue(puConflict.conflict)
        assertEquals("job-2", puConflict.jobId)

        assertThrows(IllegalArgumentException::class.java) {
            RequestDedupIndex.normalizeAndValidatePriority("high")
        }
        assertThrows(IllegalArgumentException::class.java) {
            RequestDedupIndex.normalizeAndValidatePriority("asap")
        }
        assertThrows(IllegalArgumentException::class.java) {
            RequestDedupIndex.computeCanonicalHash("w1", "high", "goal", null, steps)
        }
    }

    @Test
    fun `capacity limit refuses new key and retains existing entries`() {
        val index = RequestDedupIndex(3)
        val baseSteps = listOf(step(id = "w", type = "wait", ticks = 2))
        val altSteps = listOf(step(id = "w", type = "wait", ticks = 9))
        val h1 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "g1", null, baseSteps)
        val h2 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "g2", null, baseSteps)
        val h3 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "g3", null, baseSteps)
        val h4 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "g4", null, baseSteps)
        val hConflict = RequestDedupIndex.computeCanonicalHash("w1", "urgent", "g1", null, altSteps)

        assertTrue(index.canAcceptNew("r1"))
        index.record("r1", "j1", h1, 1, JobStatus.QUEUED)
        assertTrue(index.canAcceptNew("r2"))
        index.record("r2", "j2", h2, 1, JobStatus.QUEUED)
        assertTrue(index.canAcceptNew("r3"))
        index.record("r3", "j3", h3, 1, JobStatus.QUEUED)

        assertEquals(3, index.size())
        assertEquals(3, index.maxEntries())
        assertFalse(index.canAcceptNew("r4"))
        assertTrue(index.canAcceptNew("r1"))
        assertThrows(IllegalStateException::class.java) {
            index.record("r4", "j4", h4, 1, JobStatus.QUEUED)
        }
        assertEquals(3, index.size())

        val r1Match = index.lookup("r1", h1)
        assertTrue(r1Match.found && !r1Match.conflict)
        assertEquals("j1", r1Match.jobId)

        val r2Conflict = index.lookup("r2", hConflict)
        assertTrue(r2Conflict.found && r2Conflict.conflict)
        assertEquals("j2", r2Conflict.jobId)

        val r3Match = index.lookup("r3", h3)
        assertTrue(r3Match.found && !r3Match.conflict)
        assertEquals("j3", r3Match.jobId)

        val r4Missing = index.lookup("r4", h4)
        assertFalse(r4Missing.found)
        assertNull(r4Missing.jobId)
    }

    @Test
    fun `updateStatus updates revision and status and ignores unknown keys`() {
        val index = RequestDedupIndex()
        val hash = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "status", null, listOf(step(ticks = 3))
        )
        index.record("r1", "j1", hash, 1, JobStatus.QUEUED)
        index.updateStatus("r1", 3, JobStatus.COMPLETED)
        index.updateStatus("missing", 9, JobStatus.FAILED)

        val hit = index.lookup("r1", hash)
        assertTrue(hit.found && !hit.conflict)
        assertEquals("j1", hit.jobId)
        assertEquals(3, hit.lastPlanRev)
        assertEquals(JobStatus.COMPLETED, hit.lastStatus)
    }

    @Test
    fun `prototype benchmark compares in-memory index against append-only temp file`(@TempDir dir: Path) {
        val count = 5_000
        val reqIds = Array(count) { "req-$it" }
        val jobIds = Array(count) { "job-$it" }
        val hashes = Array(count) {
            RequestDedupIndex.computeCanonicalHash(
                "w1", "normal", "bench-$it", PlanBudgetDto.defaults(), listOf(step(id = "s-$it", ticks = it + 1))
            )
        }

        val rt = Runtime.getRuntime()
        val memHeapBefore = rt.totalMemory() - rt.freeMemory()
        val memIndex = RequestDedupIndex(count)

        val memInsertStartNs = System.nanoTime()
        for (i in 0 until count) {
            memIndex.record(reqIds[i], jobIds[i], hashes[i], 1, JobStatus.COMPLETED)
        }
        val memInsertMs = (System.nanoTime() - memInsertStartNs) / 1_000_000.0
        val memHeapAfter = rt.totalMemory() - rt.freeMemory()

        val memLookupStartNs = System.nanoTime()
        for (i in 0 until count) {
            val res = memIndex.lookup(reqIds[i], hashes[i])
            assertTrue(res.found && !res.conflict)
            assertEquals(jobIds[i], res.jobId)
            assertEquals(1, res.lastPlanRev)
            assertEquals(JobStatus.COMPLETED, res.lastStatus)
        }
        val memLookupMs = (System.nanoTime() - memLookupStartNs) / 1_000_000.0

        val filePath = dir.resolve("dedup-index.log")
        val fileOffsets = HashMap<String, Long>(count * 2)
        val fileHeapBefore = rt.totalMemory() - rt.freeMemory()
        val fileInsertStartNs = System.nanoTime()
        RandomAccessFile(filePath.toFile(), "rw").use { raf ->
            for (i in 0 until count) {
                val offset = raf.filePointer
                fileOffsets[reqIds[i]] = offset
                val line = "${reqIds[i]}\t${jobIds[i]}\t${hashes[i]}\t1\t${JobStatus.COMPLETED.name}\n"
                raf.write(line.toByteArray(StandardCharsets.UTF_8))
            }
        }
        val fileInsertMs = (System.nanoTime() - fileInsertStartNs) / 1_000_000.0
        val fileHeapAfter = rt.totalMemory() - rt.freeMemory()
        val fileSizeBytes = Files.size(filePath)

        val fileLookupStartNs = System.nanoTime()
        RandomAccessFile(filePath.toFile(), "r").use { raf ->
            for (i in 0 until count) {
                val offset = fileOffsets[reqIds[i]] ?: error("Missing offset for ${reqIds[i]}")
                raf.seek(offset)
                val line = raf.readLine() ?: error("Unexpected EOF at $offset")
                val parts = line.split('\t')
                assertEquals(5, parts.size)
                assertEquals(reqIds[i], parts[0])
                assertEquals(jobIds[i], parts[1])
                assertEquals(hashes[i], parts[2])
                assertEquals(1, parts[3].toInt())
                assertEquals(JobStatus.COMPLETED, JobStatus.valueOf(parts[4]))
            }
        }
        val fileLookupMs = (System.nanoTime() - fileLookupStartNs) / 1_000_000.0

        println(
            "RequestDedupBench n=$count | " +
                "inMemory: insert=${"%.2f".format(memInsertMs)}ms lookup=${"%.2f".format(memLookupMs)}ms " +
                "heapDeltaBytes=${memHeapAfter - memHeapBefore} | " +
                "appendFile(offsetIdx): insert=${"%.2f".format(fileInsertMs)}ms lookup=${"%.2f".format(fileLookupMs)}ms " +
                "fileBytes=$fileSizeBytes heapDeltaBytes=${fileHeapAfter - fileHeapBefore}"
        )
    }

    @Suppress("UNCHECKED_CAST")
    private fun parseStepsViaRuntime(json: String): List<PlanStepDto> {
        val arr = JsonParser.parseString(json).asJsonArray
        val method = ServerRuntime::class.java.getDeclaredMethod("parseSteps", com.google.gson.JsonArray::class.java)
        method.isAccessible = true
        return method.invoke(null, arr) as List<PlanStepDto>
    }

    private fun newControl(tempDir: Path): ActionControl {
        val registry = OwnerRegistry(HomePaths(tempDir))
        registry.bind(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "Owner")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        return ActionControl(registry, policy, journal, executor, { _, _ -> })
    }

    private fun cloneWithComponent(base: PlanStepDto, fieldName: String, replacement: Any?): PlanStepDto {
        val components = PlanStepDto::class.java.recordComponents
        val args = arrayOfNulls<Any>(components.size)
        val paramTypes = arrayOfNulls<Class<*>>(components.size)
        var replaced = false
        for (i in components.indices) {
            val c = components[i]
            paramTypes[i] = c.type
            if (c.name == fieldName) {
                args[i] = replacement
                replaced = true
            } else {
                args[i] = c.accessor.invoke(base)
            }
        }
        assertTrue(replaced, "Unknown PlanStepDto component: $fieldName")
        val ctor = PlanStepDto::class.java.getDeclaredConstructor(*paramTypes)
        return ctor.newInstance(*args)
    }

    @Test
    fun `reflection covers every PlanStepDto record component for REQUEST_CONFLICT`() {
        val components = PlanStepDto::class.java.recordComponents
        assertEquals(56, components.size, "Expected all 56 PlanStepDto components to be verified")

        val nestedAlt = listOf(step(id = "nested", type = "wait", ticks = 2))
        val base = PlanStepDto(
            "s-base", "wait", BlockPosDto(1, 64, 1), 2.5, false, "take", "minecraft:iron_ingot", 2,
            true, 40, 5, "hello", 10L, "owner_present",
            emptyList(), emptyList(), emptyList(), 1, mapOf("k" to "v"),
            0, 0, "PICKUP", 1L, "up", 0,
            "main_hand", "minecraft:logs", "deliver_available", false, false, "minecraft:overworld",
            "minecraft:oak_planks", "minecraft:coal", "11111111-1111-4111-8111-111111111111", "minecraft:cow", 4, false,
            "owner_nearby", "s0.pos", "mem-key", "owner_told", "summary",
            "tpl-1", "prop-1", 600, false,
            "external", "self-v1-1-1",
            3, listOf("minecraft:oak_log"), "nearest", 6, false, false, false, "fail"
        )
        val baseHash = RequestDedupIndex.computeCanonicalHash("w1", "normal", "goal", PlanBudgetDto.defaults(), listOf(base))
        val index = RequestDedupIndex()
        index.record("req-reflect", "job-base", baseHash, 1, JobStatus.QUEUED)

        val mutatedValues: Map<String, Any?> = mapOf(
            "id" to "s-other",
            "type" to "say",
            "targetPos" to BlockPosDto(2, 64, 1),
            "range" to 3.5,
            "sprint" to true,
            "direction" to "put",
            "itemId" to "minecraft:gold_ingot",
            "count" to 3,
            "allowPartial" to false,
            "maxWaitTicks" to 80,
            "ticks" to 6,
            "text" to "world",
            "replyTo" to 11L,
            "condition" to "has_deficit",
            "thenSteps" to nestedAlt,
            "elseSteps" to nestedAlt,
            "bodySteps" to nestedAlt,
            "maxIterations" to 2,
            "rawExtras" to mapOf("k" to "v2"),
            "slotIndex" to 2,
            "button" to 1,
            "clickType" to "QUICK_MOVE",
            "expectedMenuGen" to 2L,
            "face" to "north",
            "hotbarSlot" to 3,
            "hand" to "off_hand",
            "itemTag" to "minecraft:planks",
            "shortagePolicy" to "require_full",
            "sourceRestricted" to true,
            "confirmAmbiguous" to true,
            "dimensionId" to "minecraft:the_nether",
            "recipeId" to "minecraft:birch_planks",
            "fuelItemId" to "minecraft:charcoal",
            "entityUuid" to "22222222-2222-4222-8222-222222222222",
            "entityType" to "minecraft:pig",
            "useTicks" to 12,
            "allowInterleave" to true,
            "wakeOn" to "furnace_output_ready",
            "fromStepRef" to "s0.item_id",
            "memoryKey" to "mem-key-2",
            "memorySource" to "agent_inferred",
            "memorySummary" to "summary-2",
            "reusableName" to "tpl-2",
            "proposalId" to "prop-2",
            "detourBudgetTicks" to 300,
            "allowClear" to true,
            "menuOrigin" to "self",
            "selfViewId" to "self-v2-1-2",
            "radius" to 4,
            "blockIds" to listOf("minecraft:birch_log"),
            "order" to "bottom_up",
            "maxBlocks" to 8,
            "autoApproach" to true,
            "autoEquip" to true,
            "skipIfAir" to true,
            "onFail" to "skip"
        )
        assertEquals(components.map { it.name }.toSet(), mutatedValues.keys, "Mutated test map must cover all 56 components")

        val nonConflicting = mutableListOf<String>()
        for (c in components) {
            val mutated = cloneWithComponent(base, c.name, mutatedValues[c.name])
            val mutatedHash = RequestDedupIndex.computeCanonicalHash("w1", "normal", "goal", PlanBudgetDto.defaults(), listOf(mutated))
            val lookup = index.lookup("req-reflect", mutatedHash)
            if (!lookup.conflict) {
                nonConflicting.add(c.name)
            }
        }
        assertTrue(nonConflicting.isEmpty(), "These PlanStepDto components did NOT trigger REQUEST_CONFLICT: $nonConflicting")
    }

    @Test
    fun `ServerRuntime parseSteps to ActionControl submitPlan conflicts on slot entity and explicit false and blocks eviction replay`(@TempDir tempDir: Path) {
        val control = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

        // Slot 1 vs slot 2 (menu_click)
        val slot1 = parseStepsViaRuntime("""[{"id":"c1","type":"menu_click","slot_index":1}]""")
        val slot2 = parseStepsViaRuntime("""[{"id":"c1","type":"menu_click","slot_index":2}]""")
        val slot1DefaultExplicit = parseStepsViaRuntime("""[{"id":"c1","type":"menu_click","slot_index":1,"button":0,"click_type":"pickup"}]""")
        val rSlot1 = control.submitPlan("w1", "req-slot", "click", PlanBudgetDto.defaults(), slot1, true)
        assertTrue(rSlot1.ok)
        val rSlot1Retry = control.submitPlan("w1", "req-slot", "click", PlanBudgetDto.defaults(), slot1DefaultExplicit, true)
        assertTrue(rSlot1Retry.ok && rSlot1Retry.deduplicated)
        assertEquals(rSlot1.jobId, rSlot1Retry.jobId)
        val rSlot2 = control.submitPlan("w1", "req-slot", "click", PlanBudgetDto.defaults(), slot2, true)
        assertFalse(rSlot2.ok)
        assertEquals("REQUEST_CONFLICT", rSlot2.errorCode, "menu_click slot_index 1 vs 2 must conflict")
        assertEquals(rSlot1.jobId, rSlot2.jobId)

        // Entity cow vs pig (attack_entity)
        val cow = parseStepsViaRuntime("""[{"id":"a1","type":"attack_entity","entity_type":"minecraft:cow"}]""")
        val cowDefaultRange = parseStepsViaRuntime("""[{"id":"a1","type":"attack_entity","entity_type":"minecraft:cow","range":3.0}]""")
        val pig = parseStepsViaRuntime("""[{"id":"a1","type":"attack_entity","entity_type":"minecraft:pig"}]""")
        val rCow = control.submitPlan("w1", "req-entity", "attack", PlanBudgetDto.defaults(), cow, true)
        assertTrue(rCow.ok)
        val rCowRetry = control.submitPlan("w1", "req-entity", "attack", PlanBudgetDto.defaults(), cowDefaultRange, true)
        assertTrue(rCowRetry.ok && rCowRetry.deduplicated)
        val rPig = control.submitPlan("w1", "req-entity", "attack", PlanBudgetDto.defaults(), pig, true)
        assertFalse(rPig.ok)
        assertEquals("REQUEST_CONFLICT", rPig.errorCode, "attack_entity cow vs pig must conflict")

        // transfer_item allow_partial omitted (runtime default true) vs explicit false vs explicit true
        val takeOmitted = parseStepsViaRuntime("""[{"id":"t1","type":"transfer_item","item_id":"minecraft:iron_ingot"}]""")
        val takeTrue = parseStepsViaRuntime("""[{"id":"t1","type":"transfer_item","direction":"take","item_id":"minecraft:iron_ingot","count":1,"allow_partial":true}]""")
        val takeFalse = parseStepsViaRuntime("""[{"id":"t1","type":"transfer_item","item_id":"minecraft:iron_ingot","allow_partial":false}]""")
        val rTake = control.submitPlan("w1", "req-partial", "take", PlanBudgetDto.defaults(), takeOmitted, true)
        assertTrue(rTake.ok)
        val rTakeTrue = control.submitPlan("w1", "req-partial", "take", PlanBudgetDto.defaults(), takeTrue, true)
        assertTrue(rTakeTrue.ok && rTakeTrue.deduplicated, "omitted allow_partial defaults to true per PlanEngine.shouldAllowPartial")
        val rTakeFalse = control.submitPlan("w1", "req-partial", "take", PlanBudgetDto.defaults(), takeFalse, true)
        assertFalse(rTakeFalse.ok)
        assertEquals("REQUEST_CONFLICT", rTakeFalse.errorCode, "explicit allow_partial=false must conflict with omitted null")
        assertNotEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", PlanBudgetDto.defaults(), takeOmitted),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "take", PlanBudgetDto.defaults(), takeFalse)
        )

        // smelt allow_partial omitted vs explicit false, and craft/place_block defaults
        val smeltOmitted = parseStepsViaRuntime("""[{"id":"sm1","type":"smelt","item_id":"minecraft:iron_ingot"}]""")
        val smeltTrue = parseStepsViaRuntime("""[{"id":"sm1","type":"smelt","item_id":"minecraft:iron_ingot","count":1,"allow_partial":true,"shortage_policy":"deliver_available"}]""")
        val smeltFalse = parseStepsViaRuntime("""[{"id":"sm1","type":"smelt","item_id":"minecraft:iron_ingot","allow_partial":false}]""")
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "smelt", PlanBudgetDto.defaults(), smeltOmitted),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "smelt", PlanBudgetDto.defaults(), smeltTrue)
        )
        assertNotEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "smelt", PlanBudgetDto.defaults(), smeltOmitted),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "smelt", PlanBudgetDto.defaults(), smeltFalse)
        )
        val placeOmitted = parseStepsViaRuntime("""[{"id":"p1","type":"place_block","pos":{"x":1,"y":64,"z":1}}]""")
        val placeDefaultHand = parseStepsViaRuntime("""[{"id":"p1","type":"place_block","pos":{"x":1,"y":64,"z":1},"hand":"main_hand"}]""")
        assertEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "place", PlanBudgetDto.defaults(), placeOmitted),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "place", PlanBudgetDto.defaults(), placeDefaultHand)
        )

        // Control: wait.ticks 1 vs 5
        val w1 = parseStepsViaRuntime("""[{"id":"w","type":"wait","ticks":1}]""")
        val w5 = parseStepsViaRuntime("""[{"id":"w","type":"wait","ticks":5}]""")
        assertTrue(control.submitPlan("w1", "req-wait", "wait", PlanBudgetDto.defaults(), w1, true).ok)
        assertEquals("REQUEST_CONFLICT", control.submitPlan("w1", "req-wait", "wait", PlanBudgetDto.defaults(), w5, true).errorCode)

        // Post-eviction non-replay & conflict check (> MAX_RETAINED_TERMINAL_JOBS = 256)
        var evictedFirstJobId: String? = null
        for (i in 1..270) {
            val res = control.submitPlan("w1", "req-evict-$i", "evict", PlanBudgetDto.defaults(), w1, true)
            if (i == 1) {
                assertTrue(res.ok)
                evictedFirstJobId = res.jobId
            }
            control.triggerStop("evict-$i", i.toLong(), null)
            control.unlockByBoundOwnerInGame(owner, "chat", i.toLong())
        }
        val replayAfterEvict = control.submitPlan("w1", "req-evict-1", "evict", PlanBudgetDto.defaults(), w1, true)
        assertTrue(replayAfterEvict.ok && replayAfterEvict.deduplicated)
        assertEquals(evictedFirstJobId, replayAfterEvict.jobId)
        assertNull(control.activeJobId)
        val conflictAfterEvict = control.submitPlan("w1", "req-evict-1", "evict", PlanBudgetDto.defaults(), w5, true)
        assertFalse(conflictAfterEvict.ok)
        assertEquals("REQUEST_CONFLICT", conflictAfterEvict.errorCode)
        assertNull(control.activeJobId)
    }

    @Test
    fun `canonical hash and ActionRegistry distinguish menu_origin and self_view_id`() {
        fun menuClick(
            slot: Int = 9,
            button: Int = 0,
            clickType: String? = "SWAP",
            expectedGen: Long? = null,
            pos: BlockPosDto? = null,
            menuOrigin: String? = null,
            selfViewId: String? = null
        ): PlanStepDto = PlanStepDto(
            "mc1", "menu_click", pos, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            slot, button, clickType, expectedGen, null, null,
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, null, null, null, null,
            null, null, null, null,
            menuOrigin, selfViewId
        )

        val selfV1 = menuClick(menuOrigin = "self", selfViewId = "self-v1-1-1")
        val selfV1Spaced = menuClick(clickType = "swap", menuOrigin = " SELF ", selfViewId = " self-v1-1-1 ")
        val selfV2 = menuClick(menuOrigin = "self", selfViewId = "self-v2-1-2")
        val externalExplicit = menuClick(menuOrigin = "external", selfViewId = null)
        val omittedOrigin = menuClick(menuOrigin = null, selfViewId = null)

        val hV1 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "swap", PlanBudgetDto.defaults(), listOf(selfV1))
        val hV1Spaced = RequestDedupIndex.computeCanonicalHash("w1", "normal", "swap", PlanBudgetDto.defaults(), listOf(selfV1Spaced))
        val hV2 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "swap", PlanBudgetDto.defaults(), listOf(selfV2))
        val hExt = RequestDedupIndex.computeCanonicalHash("w1", "normal", "swap", PlanBudgetDto.defaults(), listOf(externalExplicit))
        val hOmitted = RequestDedupIndex.computeCanonicalHash("w1", "normal", "swap", PlanBudgetDto.defaults(), listOf(omittedOrigin))

        assertEquals(hV1, hV1Spaced)
        assertNotEquals(hV1, hV2)
        assertNotEquals(hV1, hExt)
        assertNotEquals(hV1, hOmitted)
        assertNotEquals(hExt, hOmitted)

        val reg = io.github.zhangshaozaici.geminiovo.action.ActionRegistry.get("menu_click")!!
        assertNull(reg.validate(selfV1))
        assertNull(reg.validate(externalExplicit))
        assertNull(reg.validate(omittedOrigin))
        assertTrue(reg.validate(menuClick(menuOrigin = "self", selfViewId = null)) != null)
        assertTrue(reg.validate(menuClick(clickType = "PICKUP", menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(clickType = null, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(slot = 5, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(slot = 45, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(slot = 1, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(button = 40, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(expectedGen = 1L, menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(pos = BlockPosDto(1, 64, 1), menuOrigin = "self", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(menuOrigin = "external", selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(menuOrigin = null, selfViewId = "self-v1-1-1")) != null)
        assertTrue(reg.validate(menuClick(menuOrigin = "bogus")) != null)

        val canonical = reg.canonicalizeDefaults(selfV1Spaced)
        assertEquals("self", canonical.menuOrigin())
        assertEquals("self-v1-1-1", canonical.selfViewId())
        assertEquals("SWAP", canonical.clickType())

        val described = io.github.zhangshaozaici.geminiovo.action.ActionRegistry.describeActions("menu_click")
        @Suppress("UNCHECKED_CAST")
        val actions = described["actions"] as List<Map<String, Any>>
        @Suppress("UNCHECKED_CAST")
        val optParams = actions.single()["optional_params"] as List<String>
        assertTrue(optParams.contains("menu_origin"))
        assertTrue(optParams.contains("self_view_id"))
    }

    @Test
    fun `canonical hash v4 dedups equivalent C1 defaults and conflicts on every override`(@TempDir tempDir: Path) {
        fun fullStep(
            id: String,
            type: String,
            pos: BlockPosDto? = BlockPosDto(12, 66, -4),
            itemId: String? = null,
            hotbarSlot: Int? = null,
            count: Int? = null,
            fromStepRef: String? = null,
            radius: Int? = 3,
            blockIds: List<String>? = listOf("minecraft:oak_log"),
            order: String? = null,
            maxBlocks: Int? = 6,
            autoApproach: Boolean? = null,
            autoEquip: Boolean? = null,
            skipIfAir: Boolean? = null,
            onFail: String? = null
        ) = PlanStepDto(
            id, type, pos, null, null, null, itemId, count,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, hotbarSlot,
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, fromStepRef, null, null, null,
            null, null, null, null,
            null, null,
            radius, blockIds, order, maxBlocks, autoApproach, autoEquip, skipIfAir, onFail
        )

        val hOmitted = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "tree", PlanBudgetDto(32, 600, 10, 6, 0),
            listOf(fullStep("hb1", "harvest_blocks", blockIds = listOf(" minecraft:oak_log ")))
        )
        val hExplicit = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "tree", PlanBudgetDto(32, 600, 10, 6, 0),
            listOf(
                fullStep(
                    "hb1", "harvest_blocks", blockIds = listOf("minecraft:oak_log"),
                    order = " NEAREST ", autoApproach = true, autoEquip = true, skipIfAir = true, onFail = " FAIL "
                )
            )
        )
        assertEquals(hOmitted, hExplicit)

        val harvestVariants = listOf(
            fullStep("hb1", "harvest_blocks", radius = 4),
            fullStep("hb1", "harvest_blocks", radius = null),
            fullStep("hb1", "harvest_blocks", blockIds = listOf("minecraft:birch_log")),
            fullStep("hb1", "harvest_blocks", blockIds = listOf("minecraft:oak_log", "minecraft:birch_log")),
            fullStep("hb1", "harvest_blocks", order = "bottom_up"),
            fullStep("hb1", "harvest_blocks", order = "top_down"),
            fullStep("hb1", "harvest_blocks", maxBlocks = 1),
            fullStep("hb1", "harvest_blocks", maxBlocks = null),
            fullStep("hb1", "harvest_blocks", autoApproach = false),
            fullStep("hb1", "harvest_blocks", autoEquip = false),
            fullStep("hb1", "harvest_blocks", skipIfAir = false),
            fullStep("hb1", "harvest_blocks", onFail = "skip")
        )
        for (variant in harvestVariants) {
            val h = RequestDedupIndex.computeCanonicalHash("w1", "normal", "tree", PlanBudgetDto(32, 600, 10, 6, 0), listOf(variant))
            assertNotEquals(hOmitted, h, "Variant must conflict with default harvest_blocks: $variant")
        }

        // Atomic break_block omitted modifiers equal explicit false / fail and differ from true / skip
        val brOmitted = RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null)))
        val brExplicitFalse = RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null, autoApproach = false, autoEquip = false, skipIfAir = false, onFail = "fail")))
        assertEquals(brOmitted, brExplicitFalse)
        assertNotEquals(brOmitted, RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null, autoApproach = true))))
        assertNotEquals(brOmitted, RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null, autoEquip = true))))
        assertNotEquals(brOmitted, RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null, skipIfAir = true))))
        assertNotEquals(brOmitted, RequestDedupIndex.computeCanonicalHash("w1", "normal", "b", PlanBudgetDto.defaults(), listOf(fullStep("b1", "break_block", radius = null, blockIds = null, maxBlocks = null, onFail = "skip"))))

        // equip_item preserves null vs 0 hotbarSlot and trims itemId
        val eqNullSlot = RequestDedupIndex.computeCanonicalHash("w1", "normal", "eq", PlanBudgetDto.defaults(), listOf(fullStep("e1", "equip_item", pos = null, itemId = " minecraft:iron_axe ", hotbarSlot = null, radius = null, blockIds = null, maxBlocks = null)))
        val eqNullSlotClean = RequestDedupIndex.computeCanonicalHash("w1", "normal", "eq", PlanBudgetDto.defaults(), listOf(fullStep("e1", "equip_item", pos = null, itemId = "minecraft:iron_axe", hotbarSlot = null, radius = null, blockIds = null, maxBlocks = null, onFail = "fail")))
        val eqSlot0 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "eq", PlanBudgetDto.defaults(), listOf(fullStep("e1", "equip_item", pos = null, itemId = "minecraft:iron_axe", hotbarSlot = 0, radius = null, blockIds = null, maxBlocks = null)))
        assertEquals(eqNullSlot, eqNullSlotClean)
        assertNotEquals(eqNullSlot, eqSlot0)

        // Whole-step ref preserves null vs 1 count semantics
        val refCountNull = RequestDedupIndex.computeCanonicalHash("w1", "normal", "ref", PlanBudgetDto.defaults(), listOf(fullStep("t1", "transfer_item", itemId = "minecraft:oak_log", count = null, fromStepRef = "s0", radius = null, blockIds = null, maxBlocks = null)))
        val refCount1 = RequestDedupIndex.computeCanonicalHash("w1", "normal", "ref", PlanBudgetDto.defaults(), listOf(fullStep("t1", "transfer_item", itemId = "minecraft:oak_log", count = 1, fromStepRef = "s0", radius = null, blockIds = null, maxBlocks = null)))
        assertNotEquals(refCountNull, refCount1)

        // radius=null vs 1 and maxBlocks=null vs 1 remain distinct
        assertNotEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "h", PlanBudgetDto.defaults(), listOf(fullStep("h1", "harvest_blocks", radius = null, maxBlocks = 1))),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "h", PlanBudgetDto.defaults(), listOf(fullStep("h1", "harvest_blocks", radius = 1, maxBlocks = 1)))
        )
        assertNotEquals(
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "h", PlanBudgetDto.defaults(), listOf(fullStep("h1", "harvest_blocks", radius = 1, maxBlocks = null))),
            RequestDedupIndex.computeCanonicalHash("w1", "normal", "h", PlanBudgetDto.defaults(), listOf(fullStep("h1", "harvest_blocks", radius = 1, maxBlocks = 1)))
        )

        // Submit through ActionControl to confirm end-to-end dedup and REQUEST_CONFLICT
        val control = newControl(tempDir)
        val hbDefault = listOf(fullStep("hb1", "harvest_blocks"))
        val hbExplicit = listOf(fullStep("hb1", "harvest_blocks", order = "nearest", autoApproach = true, autoEquip = true, skipIfAir = true, onFail = "fail"))
        val hbChanged = listOf(fullStep("hb1", "harvest_blocks", autoEquip = false))
        val first = control.submitPlan("w1", "req-hb-v4", "tree", PlanBudgetDto(32, 600, 10, 6, 0), hbDefault, true)
        assertTrue(first.ok)
        val deduped = control.submitPlan("w1", "req-hb-v4", "tree", PlanBudgetDto(32, 600, 10, 6, 0), hbExplicit, true)
        assertTrue(deduped.ok && deduped.deduplicated)
        assertEquals(first.jobId, deduped.jobId)
        val conflict = control.submitPlan("w1", "req-hb-v4", "tree", PlanBudgetDto(32, 600, 10, 6, 0), hbChanged, true)
        assertFalse(conflict.ok)
        assertEquals("REQUEST_CONFLICT", conflict.errorCode)
    }
}
