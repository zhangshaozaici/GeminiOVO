package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.lang.reflect.RecordComponent
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths

class ForgeArchitectureGuardTest {

    private fun forgeDir(): Path {
        val cwd = Paths.get("").toAbsolutePath().normalize()
        return if (Files.isDirectory(cwd.resolve("src/main/java"))) cwd else cwd.resolve("forge")
    }

    private fun mainSourceFiles(): List<Path> =
        listOf("src/main/java", "src/main/kotlin").flatMap { rel ->
            val root = forgeDir().resolve(rel)
            if (!Files.isDirectory(root)) emptyList()
            else Files.walk(root).use { stream ->
                stream.filter {
                    Files.isRegularFile(it) && (it.toString().endsWith(".java") || it.toString().endsWith(".kt"))
                }.sorted().toList()
            }
        }

    @Test
    fun `client imports stay strictly inside client package`() {
        val importPattern = Regex("""^\s*import\s+net\.minecraft\.client\.""")
        val hits = mainSourceFiles().flatMap { file ->
            val rel = forgeDir().relativize(file).toString().replace('\\', '/')
            if (rel.contains("/client/")) emptyList()
            else Files.readAllLines(file).mapIndexedNotNull { idx, line ->
                if (importPattern.containsMatchIn(line)) "$rel:${idx + 1}: ${line.trim()}" else null
            }
        }
        assertTrue(hits.isEmpty(), "Dedicated server hazard: client imports outside client/ package:\n${hits.joinToString("\n")}")
    }

    @Test
    fun `GeminiNetwork guards custom packet sends with isRemotePresent`() {
        val netFile = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/network/GeminiNetwork.java")
        val src = Files.readString(netFile)
        assertTrue(src.contains("isRemotePresent("), "GeminiNetwork must call ch.isRemotePresent(...) before sending")
        val sendCalls = Regex("""\bch\.send\(""").findAll(src).count()
        assertTrue(sendCalls > 0, "Expected GeminiNetwork to dispatch packets through SimpleChannel.send")
        assertTrue(
            Regex("""private\s+static\s+void\s+sendTo\([^)]*\)\s*\{[^}]*isModdedClient\(ch,\s*target\)""").containsMatchIn(src),
            "GeminiNetwork.sendTo must gate ch.send behind isModdedClient"
        )
        assertTrue(
            Regex("""private\s+static\s+void\s+broadcast\([^)]*\)\s*\{[\s\S]*?if\s*\(isModdedClient\(ch,\s*player\)\)""").containsMatchIn(src),
            "GeminiNetwork.broadcast must gate ch.send behind isModdedClient"
        )
    }

    @Test
    fun `ActionRegistry types have metadata and action handler dispatch parity`() {
        val actionDir = forgeDir().resolve("src/main/java/io/github/zhangshaozaici/geminiovo/action")
        val handlerSrc = Files.list(actionDir).use { stream ->
            stream.filter {
                Files.isRegularFile(it) && it.toString().endsWith(".java") && it.fileName.toString() != "ActionRegistry.java"
            }.sorted().map { Files.readString(it) }.toList().joinToString("\n")
        }
        val controlFlowInKotlin = setOf("branch", "loop", "wait")

        fun missingFor(types: Collection<String>): List<String> = buildList {
            for (type in types) {
                if (ActionRegistry.get(type) == null) {
                    add("$type: missing ActionSpec")
                    continue
                }
                @Suppress("UNCHECKED_CAST")
                val described = ActionRegistry.describeActions(type)["actions"] as? List<Map<String, Any?>> ?: emptyList()
                if (described.none { it["type"] == type && it["example"] is Map<*, *> }) {
                    add("$type: missing metadata/example")
                }
                if (type !in controlFlowInKotlin && !handlerSrc.contains("\"$type\"")) {
                    add("$type: missing dispatch case in action/*.java")
                }
            }
        }

        assertTrue(missingFor(listOf("unwired_demo_action")).isNotEmpty(), "Verifier must reject unwired action names")
        val realMissing = missingFor(ActionRegistry.allTypes())
        assertTrue(realMissing.isEmpty(), "ActionRegistry parity violations:\n${realMissing.joinToString("\n")}")

        val openMethods = MenuTransfers::class.java.declaredMethods.filter { it.name == "openContainer" }
        assertEquals(1, openMethods.size, "MenuTransfers must expose exactly one openContainer overload")
        assertEquals(4, openMethods[0].parameterCount, "MenuTransfers.openContainer must use the 4-arg tracker signature")
    }

    @Test
    fun `PlanStepDto copy paths preserve all RecordComponents including allowPlace`() {
        val components = PlanStepDto::class.java.recordComponents
        assertTrue(components.any { it.name == "allowPlace" }, "PlanStepDto must include allowPlace")
        val args = sentinelArgs(components)
        val ctor = PlanStepDto::class.java.getDeclaredConstructor(*components.map { it.type }.toTypedArray())
        val sentinel = ctor.newInstance(*args)

        fun assertPreserved(label: String, actual: PlanStepDto, allowedChanges: Set<String>) {
            val diffs = components.mapNotNull { rc ->
                if (rc.name in allowedChanges) null
                else {
                    val before = rc.accessor.invoke(sentinel)
                    val after = rc.accessor.invoke(actual)
                    if (before != after) "${rc.name}: expected=<$before> actual=<$after>" else null
                }
            }
            assertTrue(diffs.isEmpty(), "$label dropped or altered PlanStepDto field(s):\n${diffs.joinToString("\n")}")
        }

        // Negative self-check: dropping allowPlace must be caught
        val droppedArgs = args.clone().also { arr ->
            val idx = components.indexOfFirst { it.name == "allowPlace" }
            arr[idx] = null
        }
        assertThrows(AssertionError::class.java) {
            assertPreserved("dropped_allowPlace", ctor.newInstance(*droppedArgs), emptySet())
        }

        val copyMethod = PlanEngine::class.java.declaredMethods
            .first { it.name == "copyStepWithResolvedRefs" }.apply { isAccessible = true }
        val resolvedPos = BlockPosDto(99, 70, -99)
        val copied = copyMethod.invoke(
            PlanEngine, sentinel, resolvedPos, "minecraft:diamond", 7,
            sentinel.id(), sentinel.itemTag(), sentinel.fromStepRef()
        ) as PlanStepDto
        assertPreserved("PlanEngine.copyStepWithResolvedRefs", copied, setOf("targetPos", "itemId", "count"))
        assertEquals(resolvedPos, copied.targetPos())
        assertEquals("minecraft:diamond", copied.itemId())

        val canon = ActionRegistry.canonicalizeDefaults(sentinel)
        assertPreserved("ActionRegistry.canonicalizeDefaults", canon, emptySet())
    }

    @Test
    fun `no Unsafe test hacks and no resurrected legacy symbols in main sources`() {
        val unsafeToken = "sun.misc." + "Unsafe"
        val allocToken = "allocate" + "Instance"
        val testRoot = forgeDir().resolve("src/test")
        val testHits = Files.walk(testRoot).use { stream ->
            stream.filter {
                Files.isRegularFile(it) && (it.toString().endsWith(".kt") || it.toString().endsWith(".java"))
            }.sorted().toList()
        }.flatMap { file ->
            val rel = forgeDir().relativize(file).toString().replace('\\', '/')
            Files.readAllLines(file).mapIndexedNotNull { idx, line ->
                if (line.contains(unsafeToken) || line.contains(allocToken)) "$rel:${idx + 1}: ${line.trim()}" else null
            }
        }
        assertTrue(testHits.isEmpty(), "Forbidden fake-object allocations in tests:\n${testHits.joinToString("\n")}")

        val bannedMain = listOf(
            "Unresolved" + "DependencyGuard",
            "BlockWrite" + "Runner",
            "onServerPacket" + "ToCompanion",
            "executePrepared" + "CraftClicks"
        )
        val mainHits = mainSourceFiles().flatMap { file ->
            val rel = forgeDir().relativize(file).toString().replace('\\', '/')
            Files.readAllLines(file).mapIndexedNotNull { idx, line ->
                val hit = bannedMain.firstOrNull { line.contains(it) }
                if (hit != null) "$rel:${idx + 1}: [$hit] ${line.trim()}" else null
            }
        }
        assertTrue(mainHits.isEmpty(), "Resurrected legacy symbol(s) in forge/src/main/:\n${mainHits.joinToString("\n")}")
    }

    private fun sentinelArgs(components: Array<RecordComponent>): Array<Any?> {
        val child = PlanStepDto(
            "child", "wait", null, null, null, null, null, null,
            null, null, 1, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        return Array(components.size) { idx ->
            val rc = components[idx]
            when (rc.name) {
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
                    else -> error("Unhandled PlanStepDto component: ${rc.name}: ${rc.type}")
                }
            }
        }
    }
}
