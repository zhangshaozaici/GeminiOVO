package io.github.zhangshaozaici.geminiovo

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.action.Stage6StepExecutor
import io.github.zhangshaozaici.geminiovo.control.RequestDedupIndex
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths

/**
 * Repo-level regression guards created via /correct to make repeated agent mistakes fail fast in CI.
 */
class ForgeArchitectureGuardTest {

    private fun forgeDir(): Path {
        val cwd = Paths.get("").toAbsolutePath().normalize()
        return if (Files.isDirectory(cwd.resolve("src/main/java"))) cwd else cwd.resolve("forge")
    }

    private fun javaMainFiles(): List<Path> =
        Files.walk(forgeDir().resolve("src/main/java")).use { stream ->
            stream.filter { Files.isRegularFile(it) && it.toString().endsWith(".java") }
                .sorted()
                .toList()
        }

    private fun findMatches(file: Path, regex: Regex): List<String> =
        Files.readAllLines(file).mapIndexedNotNull { idx, line ->
            val trimmed = line.trim()
            if (trimmed.startsWith("//") || trimmed.startsWith("*")) null
            else if (regex.containsMatchIn(line)) "${forgeDir().relativize(file)}:${idx + 1}: $trimmed"
            else null
        }

    @Test
    fun `no raw positional PlanState constructor in Java main sources`() {
        val pattern = Regex("""\bnew\s+PlanState\s*\(""")
        val hits = javaMainFiles().flatMap { findMatches(it, pattern) }
        assertTrue(
            hits.isEmpty(),
            "Do not call positional `new PlanState(...)` in Java (silently drops newly added PlanState fields). " +
                "Use `PlanState.createInitial(...)` or a Kotlin copy helper like `state.withStepOutputs(...)` in PlanModels.kt.\n" +
                hits.joinToString("\n")
        )
    }

    @Test
    fun `action outcomes cannot consult the step after reset`() {
        val file = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/action/ActionExecutor.java")
        val source = Files.readString(file)
        val stale = Regex("""\bclearStep\s*\([^;]*\)\s*;\s*return\s+new\s+TickOutcome\s*\([^;{}]*\bstepState\s*\.""")
        val lines = stale.findAll(source).map { source.take(it.range.first).count { ch -> ch == '\n' } + 1 }.toList()
        assertTrue(lines.isEmpty(), "ActionExecutor.java lines $lines read cleared step state. " +
            "Build the TickOutcome before cleanup with finishStep(companion, outcome).")
    }

    @Test
    fun `no ambiguous parseFace helper in ActionExecutor`() {
        val execFile = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/action/ActionExecutor.java")
        val hits = findMatches(execFile, Regex("""\bparseFace\s*\("""))
        assertTrue(
            hits.isEmpty(),
            "Do not use ambiguous `parseFace(null -> UP)` in ActionExecutor.java (breaks auto-face selection when face is omitted). " +
                "Use `parseStrictFace(nonBlankRaw)` for nullable auto-select or `parseFaceOrDefault(raw, Direction.UP)` when an explicit default is intended.\n" +
                hits.joinToString("\n")
        )
    }

    @Test
    fun `ActionRegistry types have complete metadata, executor wiring, and dependency guard coverage`() {
        val executorSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/action/ActionExecutor.java")
        )
        val guardSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/control/UnresolvedDependencyGuard.java")
        )
        val controlFlowHandledInKotlin = setOf("branch", "loop", "wait")

        fun checkCompleteness(types: Collection<String>): List<String> {
            val missing = mutableListOf<String>()
            for (type in types) {
                val spec = ActionRegistry.get(type)
                if (spec == null) {
                    missing.add("$type: missing ActionSpec in ActionRegistry")
                    continue
                }
                val descMap = ActionRegistry.describeActions(type)
                @Suppress("UNCHECKED_CAST")
                val described = descMap["actions"] as? List<Map<String, Any?>> ?: emptyList()
                if (described.none { it["type"] == type && (it["example"] is Map<*, *>) }) {
                    missing.add("$type: missing ActionMetadata/example in ActionRegistry.buildMetadata()")
                }
                if (type !in controlFlowHandledInKotlin && !executorSrc.contains("\"$type\"")) {
                    missing.add("$type: missing dispatch case in ActionExecutor.java")
                }
                if ((spec.mutatesWorld() || spec.mutatesInventory()) && !guardSrc.contains("\"$type\"")) {
                    missing.add("$type: mutating action missing explicit case in UnresolvedDependencyGuard.java")
                }
            }
            return missing
        }

        // Negative self-check: verifier must reject an unregistered/unwired action name
        val fakeMissing = checkCompleteness(listOf("unwired_demo_action"))
        assertTrue(fakeMissing.isNotEmpty(), "Verifier must reject unwired action types")

        val realMissing = checkCompleteness(ActionRegistry.allTypes())
        assertTrue(
            realMissing.isEmpty(),
            "Every action in ActionRegistry.allTypes() must define metadata, executor dispatch, and dependency guard coverage:\n" +
                realMissing.joinToString("\n")
        )
    }

    @Test
    fun `PlanStepDto copy paths preserve every RecordComponent without silent drops`() {
        val components = PlanStepDto::class.java.recordComponents
        val sentinelArgs = sentinelArgs(components, sentinelChildStep())
        val canonicalCtor = PlanStepDto::class.java.getDeclaredConstructor(*components.map { it.type }.toTypedArray())
        val sentinel = canonicalCtor.newInstance(*sentinelArgs)

        fun assertPreservesAllExcept(label: String, actual: PlanStepDto, allowedChanges: Set<String>) {
            val diffs = mutableListOf<String>()
            for (rc in components) {
                if (rc.name in allowedChanges) continue
                val before = rc.accessor.invoke(sentinel)
                val after = rc.accessor.invoke(actual)
                if (before != after) {
                    diffs.add("${rc.name}: expected=<$before> actual=<$after>")
                }
            }
            assertTrue(
                diffs.isEmpty(),
                "$label dropped or altered PlanStepDto field(s). Forward every RecordComponent instead of calling a shorter overload:\n" +
                    diffs.joinToString("\n")
            )
        }

        // Negative self-check: legacy 46-arg constructor copy (past Round 2/3B bug) must fail
        val dropped46 = PlanStepDto(
            sentinel.id(), sentinel.type(), sentinel.targetPos(), sentinel.range(), sentinel.sprint(),
            sentinel.direction(), sentinel.itemId(), sentinel.count(), sentinel.allowPartial(),
            sentinel.maxWaitTicks(), sentinel.ticks(), sentinel.text(), sentinel.replyTo(), sentinel.condition(),
            sentinel.thenSteps(), sentinel.elseSteps(), sentinel.bodySteps(), sentinel.maxIterations(), sentinel.rawExtras(),
            sentinel.slotIndex(), sentinel.button(), sentinel.clickType(), sentinel.expectedMenuGen(), sentinel.face(),
            sentinel.hotbarSlot(), sentinel.hand(), sentinel.itemTag(), sentinel.shortagePolicy(),
            sentinel.sourceRestricted(), sentinel.confirmAmbiguous(), sentinel.dimensionId(), sentinel.recipeId(),
            sentinel.fuelItemId(), sentinel.entityUuid(), sentinel.entityType(), sentinel.useTicks(),
            sentinel.allowInterleave(), sentinel.wakeOn(), sentinel.fromStepRef(), sentinel.memoryKey(),
            sentinel.memorySource(), sentinel.memorySummary(), sentinel.reusableName(), sentinel.proposalId(),
            sentinel.detourBudgetTicks(), sentinel.allowClear()
        )
        assertThrows(AssertionError::class.java) {
            assertPreservesAllExcept("legacy46", dropped46, emptySet())
        }

        // Real check 1: PlanEngine.copyStepWithResolvedRefs must preserve all non-target fields
        val copyMethod = PlanEngine::class.java.declaredMethods.first { it.name == "copyStepWithResolvedRefs" }
            .apply { isAccessible = true }
        val resolvedPos = BlockPosDto(99, 70, -99)
        val copied = copyMethod.invoke(
            PlanEngine,
            sentinel, resolvedPos, "minecraft:diamond", 7,
            sentinel.id(), sentinel.itemTag(), sentinel.fromStepRef()
        ) as PlanStepDto
        assertPreservesAllExcept(
            "PlanEngine.copyStepWithResolvedRefs",
            copied,
            setOf("targetPos", "itemId", "count")
        )
        assertEquals(resolvedPos, copied.targetPos())
        assertEquals("minecraft:diamond", copied.itemId())

        // Real check 2: ActionRegistry.canonicalizeDefaults must preserve all non-canonicalized fields
        val canon = ActionRegistry.canonicalizeDefaults(sentinel)
        assertPreservesAllExcept("ActionRegistry.canonicalizeDefaults", canon, emptySet())
    }

    @Test
    fun `MenuTransfers openContainer clears interaction context even on early return`() {
        val bus = PacketEvidenceBus(false)
        val ctxField = PacketEvidenceBus::class.java.getDeclaredField("activeInteractionContext")
            .apply { isAccessible = true }
        val ctxBefore = ctxField.get(bus) as ThreadLocal<*>
        assertNull(ctxBefore.get())

        // Verify signature strictly requires (ServerLevel, CompanionPlayer, BlockPosDto, PacketEvidenceBus, String)
        val openMethods = MenuTransfers::class.java.declaredMethods.filter { it.name == "openContainer" }
        assertEquals(1, openMethods.size, "MenuTransfers must expose exactly one openContainer overload requiring evidenceBus")
        assertEquals(5, openMethods[0].parameterCount)
        assertEquals(PacketEvidenceBus::class.java, openMethods[0].parameterTypes[3])
        assertEquals(String::class.java, openMethods[0].parameterTypes[4])
        assertFalse(openMethods.any { it.parameterCount == 3 })

        val res = MenuTransfers.openContainer(null, null, BlockPosDto(1, 64, 1), bus, "guard_early_return")
        assertFalse(res.ok())
        assertNull(ctxBefore.get())
    }

    @Test
    fun `Wave D invariants hold in ServerRuntime and ActionControl`() {
        val runtimeFile = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/runtime/ServerRuntime.java")
        val runtimeSrc = Files.readString(runtimeFile)
        assertFalse(runtimeSrc.contains("handleStage6Step"), "Stage 6 execution must stay extracted in Stage6StepExecutor")
        assertFalse(runtimeSrc.contains("case \"save_memory\""), "ServerRuntime must not switch on save_memory")
        assertFalse(runtimeSrc.contains("case \"propose_opportunistic\""), "ServerRuntime must not switch on propose_opportunistic")

        val controlFile = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/control/ActionControl.java")
        val controlSrc = Files.readString(controlFile)
        assertFalse(controlSrc.contains("UnresolvedWriteFootprint"), "ActionControl must use UnresolvedDependencyGuard as single conflict authority")
    }

    @Test
    fun `no fake-object allocation helpers anywhere in Forge tests`() {
        val unsafeToken = "sun.misc." + "Unsafe"
        val allocToken = "allocate" + "Instance"
        val testRoot = forgeDir().resolve("src/test")
        val hits = Files.walk(testRoot).use { stream ->
            stream.filter {
                Files.isRegularFile(it) && (it.toString().endsWith(".kt") || it.toString().endsWith(".java"))
            }.sorted().toList()
        }.flatMap { file ->
            Files.readAllLines(file).mapIndexedNotNull { idx, line ->
                if (line.contains(unsafeToken) || line.contains(allocToken)) {
                    "${forgeDir().relativize(file)}:${idx + 1}: ${line.trim()}"
                } else null
            }
        }
        assertTrue(
            hits.isEmpty(),
            "Fake-object Unsafe allocations are forbidden in forge/src/test/**; write pure contract/state-machine tests or run liveCheck:\n" +
                hits.joinToString("\n")
        )
    }

    @Test
    fun `7-endpoint core action parity covers registry, executor, dependency guard, preempt, and interleave footprint`() {
        val executorSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/action/ActionExecutor.java")
        )
        val guardSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/control/UnresolvedDependencyGuard.java")
        )
        val controlSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/control/ActionControl.java")
        )
        val schedSrc = Files.readString(
            forgeDir().resolve("src/main/kotlin/io/github/zhangshaozaici/geminiovo/planning/InterleaveScheduler.kt")
        )

        val controlFlowHandledInKotlin = setOf("branch", "loop", "wait")
        val missing = mutableListOf<String>()

        val collectStart = schedSrc.indexOf("private fun collectFootprint(")
        assertTrue(collectStart >= 0, "InterleaveScheduler.collectFootprint not found")
        val collectEnd = schedSrc.indexOf("\n    private fun recordItem(", collectStart)
        val collectBody = if (collectEnd > collectStart) schedSrc.substring(collectStart, collectEnd) else schedSrc.substring(collectStart)

        for (type in ActionRegistry.allTypes()) {
            val spec = ActionRegistry.get(type)
            if (spec == null) {
                missing.add("$type: missing ActionSpec")
                continue
            }
            val descMap = ActionRegistry.describeActions(type)
            @Suppress("UNCHECKED_CAST")
            val described = descMap["actions"] as? List<Map<String, Any?>> ?: emptyList()
            if (described.none { it["type"] == type && it["example"] is Map<*, *> }) {
                missing.add("$type: missing metadata/example")
            }
            if (type !in controlFlowHandledInKotlin && !executorSrc.contains("\"$type\"")) {
                missing.add("$type: missing ActionExecutor dispatch")
            }
            if (spec.mutatesAnyWrite() && !guardSrc.contains("\"$type\"")) {
                missing.add("$type: mutating action missing explicit UnresolvedDependencyGuard case")
            }
            if (spec.mutatesAnyWrite() && !collectBody.contains("\"$type\"")) {
                missing.add("$type: mutating action missing explicit InterleaveScheduler.collectFootprint case")
            }
        }
        assertTrue(
            guardSrc.contains("usesAutoEquip"),
            "UnresolvedDependencyGuard must gate auto-equip world actions via usesAutoEquip"
        )

        val preemptStart = controlSrc.indexOf("private boolean isActiveStepUnsafeToPreempt(")
        assertTrue(preemptStart >= 0, "ActionControl.isActiveStepUnsafeToPreempt not found")
        val preemptEnd = controlSrc.indexOf("\n    }", preemptStart)
        val preemptBody = if (preemptEnd > preemptStart) controlSrc.substring(preemptStart, preemptEnd) else controlSrc.substring(preemptStart)
        assertTrue(
            preemptBody.contains("ActionRegistry") && preemptBody.contains("unsafeToPreempt()"),
            "ActionControl.isActiveStepUnsafeToPreempt must delegate to ActionRegistry.ActionSpec.unsafeToPreempt()"
        )
        assertFalse(
            preemptBody.contains("\"transfer_item\"") || preemptBody.contains("\"drop_item\"") || preemptBody.contains("\"deliver_to_owner\""),
            "ActionControl.isActiveStepUnsafeToPreempt must not hardcode action names"
        )

        assertTrue(
            missing.isEmpty(),
            "Core action parity violated:\n" + missing.joinToString("\n")
        )
    }

    @Test
    fun `RequestDedupIndex hash covers every PlanStepDto RecordComponent`() {
        val components = PlanStepDto::class.java.recordComponents
        val baseArgs = sentinelArgs(components, sentinelChildStep())
        val ctor = PlanStepDto::class.java.getDeclaredConstructor(*components.map { it.type }.toTypedArray())
        val baseStep = ctor.newInstance(*baseArgs)
        val baseHash = RequestDedupIndex.computeCanonicalHash(
            "w1", "normal", "goal", PlanBudgetDto.defaults(), listOf(baseStep)
        )

        val uncovered = mutableListOf<String>()
        for ((idx, rc) in components.withIndex()) {
            val mutatedArgs = baseArgs.clone()
            val cur = baseArgs[idx]
            mutatedArgs[idx] = when (rc.name) {
                "thenSteps", "elseSteps", "bodySteps" -> listOf(sentinelChildStep("child_alt"))
                "blockIds" -> listOf("minecraft:birch_log")
                "rawExtras" -> mapOf("emotion" to "sad")
                else -> when (rc.type) {
                    String::class.java -> "${cur}_alt"
                    BlockPosDto::class.java -> (cur as BlockPosDto).let { BlockPosDto(it.x() + 1, it.y(), it.z()) }
                    java.lang.Integer::class.java -> (cur as Int) + 1
                    java.lang.Long::class.java -> (cur as Long) + 1L
                    java.lang.Double::class.java -> (cur as Double) + 1.0
                    java.lang.Boolean::class.java -> !(cur as Boolean)
                    else -> error("Unhandled PlanStepDto field in dedup guard: ${rc.name}: ${rc.type}")
                }
            }
            val mutatedStep = ctor.newInstance(*mutatedArgs)
            val mutatedHash = RequestDedupIndex.computeCanonicalHash(
                "w1", "normal", "goal", PlanBudgetDto.defaults(), listOf(mutatedStep)
            )
            if (mutatedHash == baseHash) {
                uncovered.add(rc.name)
            }
        }
        assertTrue(
            uncovered.isEmpty(),
            "RequestDedupIndex.computeCanonicalHash ignored PlanStepDto field(s): $uncovered"
        )
    }

    @Test
    fun `Stage6StepExecutor serializeStepsJson round-trips all non-transient PlanStepDto fields`() {
        val components = PlanStepDto::class.java.recordComponents
        val baseArgs = sentinelArgs(components, sentinelChildStep())
        val ctor = PlanStepDto::class.java.getDeclaredConstructor(*components.map { it.type }.toTypedArray())
        val sentinel = ctor.newInstance(*baseArgs)

        val serialize = Stage6StepExecutor::class.java.getDeclaredMethod("serializeStepsJson", List::class.java)
            .apply { isAccessible = true }
        val json = serialize.invoke(null, listOf(sentinel)) as String

        for (forbiddenKey in listOf("\"slot_index\"", "\"expected_menu_gen\"", "\"entity_uuid\"", "\"self_view_id\"")) {
            assertFalse(json.contains(forbiddenKey), "Reusable step serializer leaked transient field $forbiddenKey: $json")
        }

        val parse = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val roundTripped = (parse.invoke(null, JsonParser.parseString(json).asJsonArray) as List<PlanStepDto>).single()

        val excluded = setOf("slotIndex", "expectedMenuGen", "entityUuid", "selfViewId", "rawExtras")
        val diffs = mutableListOf<String>()
        for (rc in components) {
            if (rc.name in excluded) continue
            val before = rc.accessor.invoke(sentinel)
            val after = rc.accessor.invoke(roundTripped)
            if (before != after) {
                diffs.add("${rc.name}: expected=<$before> actual=<$after>")
            }
        }
        assertTrue(
            diffs.isEmpty(),
            "Stage6StepExecutor.serializeStepsJson dropped/altered PlanStepDto field(s):\n" + diffs.joinToString("\n")
        )
    }

    @Test
    fun `core lifecycle and transport wiring invariants hold`() {
        val lifecycleSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/companion/CompanionLifecycle.java")
        )
        assertTrue(
            Regex("""\.startNewSession\s*\(""").containsMatchIn(lifecycleSrc),
            "CompanionLifecycle must rotate PacketEvidenceBus sessions via startNewSession()"
        )

        val attentionField = EventCursor::class.java.getDeclaredField("ATTENTION_TYPES").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val attentionTypes = attentionField.get(null) as Set<String>
        assertTrue(
            "stop_unlocked" in attentionTypes,
            "EventCursor.ATTENTION_TYPES must include stop_unlocked so attention waits wake on unlock"
        )

        val mcpSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/mcp/LocalMcpEndpoint.java")
        )
        assertFalse(
            mcpSrc.contains("blockingPollPermits"),
            "LocalMcpEndpoint must not duplicate blockingPollPermits; EventCursor is the single blocking-admission gate"
        )

        val storeSrc = Files.readString(
            forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/storage/CompanionStore.java")
        )
        val syncStart = storeSrc.indexOf("public boolean syncProtectionsFrom(")
        assertTrue(syncStart >= 0, "CompanionStore.syncProtectionsFrom not found")
        val syncEnd = storeSrc.indexOf("\n    }", syncStart)
        val syncBody = if (syncEnd > syncStart) storeSrc.substring(syncStart, syncEnd) else storeSrc.substring(syncStart)
        assertFalse(
            syncBody.contains("List.copyOf(policy.listPrivateChestsWithDimension())"),
            "CompanionStore.syncProtectionsFrom must compare Set against Set, never List.copyOf against Set privateChests"
        )
    }

    private fun sentinelArgs(components: Array<java.lang.reflect.RecordComponent>, child: PlanStepDto): Array<Any?> {
        val sentinelArgs = arrayOfNulls<Any?>(components.size)
        for ((idx, rc) in components.withIndex()) {
            sentinelArgs[idx] = when (rc.name) {
                "type" -> "harvest_blocks"
                "order" -> "top_down"
                "onFail" -> "skip"
                "clickType" -> "SWAP"
                "hand" -> "off_hand"
                "face" -> "down"
                "shortagePolicy" -> "fail_fast"
                "direction" -> "put"
                "menuOrigin" -> "self"
                "wakeOn" -> "furnace_done"
                "thenSteps", "elseSteps", "bodySteps" -> listOf(child)
                "blockIds" -> listOf("minecraft:oak_log")
                "rawExtras" -> mapOf("emotion" to "happy")
                else -> when (rc.type) {
                    String::class.java -> "s_${rc.name}"
                    BlockPosDto::class.java -> BlockPosDto(idx + 1, 64 + (idx % 5), -(idx + 2))
                    java.lang.Integer::class.java -> 10 + idx
                    java.lang.Long::class.java -> 100L + idx
                    java.lang.Double::class.java -> 1.5 + idx
                    java.lang.Boolean::class.java -> true
                    else -> error("Unhandled PlanStepDto record component type: ${rc.name}: ${rc.type}")
                }
            }
        }
        return sentinelArgs
    }

    private fun sentinelChildStep(id: String = "child"): PlanStepDto = PlanStepDto(
        id, "wait", null, null, null, null, null, null,
        null, null, 1, null, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap()
    )
}
