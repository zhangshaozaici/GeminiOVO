package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.SharedConstants
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.ListTag
import net.minecraft.nbt.NbtIo
import net.minecraft.nbt.Tag
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

class CompanionStoreTest {
    @Test
    fun `two restarts preserve both unresolved operations even when the counter restarts`(@TempDir dir: Path) {
        val file = dir.resolve("geminiovo_world.dat").toFile()
        val store = CompanionStore()
        var journal = OperationJournal()
        val items = listOf("minecraft:iron_ingot", "minecraft:gold_ingot")
        for ((index, item) in items.withIndex()) {
            val op = journal.beginTransferOp(
                "job-1", "take", OperationJournal.OpKind.TAKE, BlockPosDto(index, 64, 0),
                7, 27, item, 2, false, 1L, 2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
            )
            journal.markTransferClickIssued(op.opId, true)
            journal.markOpMissingTimeout(op.opId, 32L, "sync missing")
            store.setUnresolvedOps(journal.exportUnresolvedRecords())
            store.save(file)
            val loaded = CompanionStore.load(NbtIo.readCompressed(file).getCompound("data"))
            journal = OperationJournal().apply { restoreUnresolvedRecords(loaded.listUnresolvedOps()) }
            assertEquals(items.take(index + 1).toSet(), journal.allUnresolvedItems,
                "Do not discard independent writes sharing a session-local operation ID")
        }
        assertEquals(2, journal.allUnresolvedContainers.size)
    }


    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
        }
    }

    @Test
    fun `companion store backs up v1 before upgrading and refuses overwriting unknown future schema`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val legacyUuid = UUID.fromString("12345678-1234-4234-8234-123456789012")
        val legacyInner = CompoundTag().apply {
            putString("worldId", "legacy-id")
            putUUID("companionUuid", legacyUuid)
            putString("companionName", "GeminiOVO")
        }
        val legacyRoot = CompoundTag().apply { put("data", legacyInner) }
        NbtIo.writeCompressed(legacyRoot, dataFile)
        val legacyBytes = dataFile.readBytes()

        val migrated = CompanionStore.load(legacyInner)
        assertEquals(1, migrated.loadedSchemaVersion)
        assertFalse(migrated.isWriteBlockedByUnknownSchema)
        migrated.markCompanionSpawned()

        // Simulate temp-file write failure after backup verification: schema version and dirty flag must not advance
        val tmpObstacle = tempDir.resolve("geminiovo_world.dat.tmp")
        val tmpSentinel = tmpObstacle.resolve("keep")
        Files.createDirectories(tmpObstacle)
        Files.writeString(tmpSentinel, "block")
        migrated.save(dataFile)
        assertEquals(1, migrated.loadedSchemaVersion, "Failed migration write must not advance loadedSchemaVersion")
        assertTrue(migrated.isDirty, "Failed migration write must remain dirty")
        assertTrue(legacyBytes.contentEquals(dataFile.readBytes()), "Failed migration write must not alter original v1 file")
        Files.delete(tmpSentinel)
        Files.delete(tmpObstacle)

        // Retry save after clearing obstacle
        migrated.save(dataFile)

        val backup = tempDir.resolve("geminiovo_world.dat.v1.bak").toFile()
        assertTrue(backup.exists(), "Expected verified v1 backup before migration overwrite")
        assertTrue(legacyBytes.contentEquals(backup.readBytes()), "Backup must match original v1 file bytes")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, migrated.loadedSchemaVersion)
        assertFalse(migrated.isDirty)

        val reloadedRoot = NbtIo.readCompressed(dataFile)
        assertTrue(reloadedRoot.contains("DataVersion", Tag.TAG_INT.toInt()), "Saved world data must include DataVersion")
        assertEquals(3465, reloadedRoot.getInt("DataVersion"), "Expected Minecraft 1.20.1 DataVersion 3465")
        val reloaded = reloadedRoot.getCompound("data")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, reloaded.getInt("schemaVersion"))
        assertEquals("legacy-id", reloaded.getString("worldId"))
        assertEquals(legacyUuid, reloaded.getUUID("companionUuid"))
        assertEquals("GeminiOVO", reloaded.getString("companionName"))
        assertTrue(reloaded.getBoolean("companionEverSpawned"))

        // Unknown future schemaVersion=999 must refuse overwriting
        val futureInner = CompoundTag().apply {
            putInt("schemaVersion", 999)
            putString("worldId", "future-id")
        }
        val futureRoot = CompoundTag().apply { put("data", futureInner) }
        NbtIo.writeCompressed(futureRoot, dataFile)
        val beforeBytes = dataFile.readBytes()

        val blocked = CompanionStore.load(futureInner)
        assertTrue(blocked.isWriteBlockedByUnknownSchema)
        assertEquals(999, blocked.loadedSchemaVersion)
        blocked.markCompanionSpawned()
        blocked.save(dataFile)
        assertTrue(beforeBytes.contentEquals(dataFile.readBytes()), "Future schema file must not be overwritten")
    }

    @Test
    fun `companion store persists unresolved op containerPos and operation journal bounds settled history`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val store = CompanionStore()
        val withPos = CompanionStore.UnresolvedOpRecord(
            "op-pos", "job-pos", "take", "minecraft:iron_ingot",
            16, 0, 16, "unknown", 42L, BlockPosDto(4, 64, -2)
        )
        store.setUnresolvedOps(listOf(withPos))
        store.save(dataFile)

        val reloadedTag = NbtIo.readCompressed(dataFile).getCompound("data")
        val reloaded = CompanionStore.load(reloadedTag)
        assertEquals(1, reloaded.listUnresolvedOps().size)
        assertEquals(BlockPosDto(4, 64, -2), reloaded.listUnresolvedOps().first().containerPos())

        // Legacy v2 compound without containerX/Y/Z must load cleanly with null containerPos
        val opsList = reloadedTag.getList("unresolvedOps", Tag.TAG_COMPOUND.toInt())
        val firstOpTag = opsList.getCompound(0)
        firstOpTag.remove("containerX")
        firstOpTag.remove("containerY")
        firstOpTag.remove("containerZ")
        val reloadedLegacyV2 = CompanionStore.load(reloadedTag)
        assertEquals(null, reloadedLegacyV2.listUnresolvedOps().first().containerPos())

        // Restore into OperationJournal and verify guards + export preserve restored record
        val journal = OperationJournal()
        journal.restoreUnresolvedRecords(reloaded.listUnresolvedOps())
        assertTrue(journal.allUnresolvedContainers.contains(BlockPosDto(4, 64, -2)))
        assertTrue(journal.allUnresolvedItems.contains("minecraft:iron_ingot"))
        assertEquals(1, journal.exportUnresolvedRecords().size)

        // Create 1 live unresolved op + 265 settled ops -> oldest settled evicted while unresolved stays retained
        val liveUnknown = journal.beginTransferOp(
            "job-unknown", "t", OperationJournal.OpKind.TAKE, BlockPosDto(1, 64, 1),
            3, 27, "minecraft:gold_ingot", 8, true, 1L,
            8, 0, 0, mapOf(0 to 8), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(liveUnknown.opId, true)
        journal.markOpMissingTimeout(liveUnknown.opId, 31L, "missing sync")

        var firstSettledId = ""
        for (i in 1..265) {
            val settled = journal.beginTransferOp(
                "job-s-$i", "t", OperationJournal.OpKind.TAKE, BlockPosDto(9, 64, 9),
                4, 27, "minecraft:cobblestone", 1, true, 100L + i,
                0, 0, 0, mapOf(0 to 0), mapOf(27 to 0)
            )
            if (i == 1) firstSettledId = settled.opId
            journal.markTransferNothingAvailable(settled.opId, 100L + i)
        }
        assertEquals(null, journal.getOperation(firstSettledId))
        assertNotNull(journal.getOperation(liveUnknown.opId))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(liveUnknown.opId).effects)
    }

    @Test
    fun `v2 to v3 migration creates verified v2 backup and preserves existing fields with defaults`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val companionUuid = UUID.fromString("87654321-4321-4321-8321-210987654321")
        val v2Inner = CompoundTag().apply {
            putInt("schemaVersion", 2)
            putString("worldId", "v2-world-id")
            putUUID("companionUuid", companionUuid)
            putString("companionName", "BuddyV2")
            putBoolean("companionEverSpawned", true)
            putBoolean("companionWasPresentOnShutdown", true)
            put("privateChests", ListTag().apply {
                add(CompoundTag().apply {
                    putInt("x", 3)
                    putInt("y", 65)
                    putInt("z", -7)
                })
            })
            put("zones", ListTag().apply {
                add(CompoundTag().apply {
                    putString("name", "base")
                    putInt("minX", -10)
                    putInt("minY", 60)
                    putInt("minZ", -10)
                    putInt("maxX", 10)
                    putInt("maxY", 80)
                    putInt("maxZ", 10)
                })
            })
            put("unresolvedOps", ListTag().apply {
                add(CompoundTag().apply {
                    putString("opId", "op-v2-1")
                    putString("jobId", "job-v2")
                    putString("kind", "take")
                    putString("itemId", "minecraft:emerald")
                    putInt("requestedCount", 5)
                    putInt("confirmedCount", 1)
                    putInt("pendingUnknownCount", 4)
                    putString("effects", "unknown")
                    putLong("issuedAtTick", 99L)
                    putInt("containerX", 8)
                    putInt("containerY", 64)
                    putInt("containerZ", 12)
                })
            })
        }
        NbtIo.writeCompressed(CompoundTag().apply { put("data", v2Inner) }, dataFile)
        val originalV2Bytes = dataFile.readBytes()

        val migrated = CompanionStore.load(v2Inner)
        assertEquals(2, migrated.loadedSchemaVersion)
        assertFalse(migrated.isWriteBlockedByUnknownSchema)
        assertFalse(migrated.isStopped)
        assertEquals(0L, migrated.stopGeneration)
        assertEquals("", migrated.stopReason)
        assertTrue(migrated.listStoppedTodos().isEmpty())
        assertEquals(1, migrated.listUnresolvedOps().size)
        val preOp = migrated.listUnresolvedOps().first()
        assertNull(preOp.dimensionId())
        assertEquals(listOf(BlockPosDto(8, 64, 12)), preOp.clusterPositions())

        migrated.setDirty()
        migrated.save(dataFile)

        val backup = tempDir.resolve("geminiovo_world.dat.v2.bak").toFile()
        assertTrue(backup.exists(), "Expected verified v2 backup before v3 migration overwrite")
        assertTrue(originalV2Bytes.contentEquals(backup.readBytes()), "Backup must match original v2 file bytes")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, migrated.loadedSchemaVersion)
        assertFalse(migrated.isDirty)

        val reloadedRoot = NbtIo.readCompressed(dataFile)
        assertEquals(3465, reloadedRoot.getInt("DataVersion"))
        val reloadedTag = reloadedRoot.getCompound("data")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, reloadedTag.getInt("schemaVersion"))
        val reloaded = CompanionStore.load(reloadedTag)
        assertEquals("v2-world-id", reloaded.worldId)
        assertEquals(companionUuid, reloaded.companionUuid)
        assertEquals("BuddyV2", reloaded.companionName)
        assertTrue(reloaded.isCompanionEverSpawned)
        assertTrue(reloaded.wasCompanionPresentOnShutdown())
        assertFalse(reloaded.isStopped)
        assertEquals(0L, reloaded.stopGeneration)
        assertEquals("", reloaded.stopReason)
        assertTrue(reloaded.listStoppedTodos().isEmpty())

        val policy = AccessPolicy()
        reloaded.applyProtectionsTo(policy)
        assertEquals(listOf(BlockPosDto(3, 65, -7)), policy.listPrivateChests())
        assertEquals(1, policy.listZones().size)
        assertEquals("base", policy.listZones().first().name())
        assertEquals(BlockPosDto(-10, 60, -10), policy.listZones().first().min())
        assertEquals(BlockPosDto(10, 80, 10), policy.listZones().first().max())

        val op = reloaded.listUnresolvedOps().single()
        assertEquals("op-v2-1", op.opId())
        assertEquals("job-v2", op.jobId())
        assertEquals("minecraft:emerald", op.itemId())
        assertEquals(5, op.requestedCount())
        assertEquals(1, op.confirmedCount())
        assertEquals(4, op.pendingUnknownCount())
        assertEquals(BlockPosDto(8, 64, 12), op.containerPos())
        assertNull(op.dimensionId())
        assertEquals(listOf(BlockPosDto(8, 64, 12)), op.clusterPositions())
    }

    @Test
    fun `schemaVersion zero and negative refuse overwriting original file bytes`(@TempDir tempDir: Path) {
        for (unsupportedVersion in listOf(0, -1)) {
            val dataFile = tempDir.resolve("geminiovo_world_v$unsupportedVersion.dat").toFile()
            val inner = CompoundTag().apply {
                putInt("schemaVersion", unsupportedVersion)
                putString("worldId", "unsupported-$unsupportedVersion")
            }
            NbtIo.writeCompressed(CompoundTag().apply { put("data", inner) }, dataFile)
            val beforeBytes = dataFile.readBytes()

            val blocked = CompanionStore.load(inner)
            assertTrue(blocked.isWriteBlockedByUnknownSchema, "Expected schemaVersion=$unsupportedVersion to block writes")
            assertEquals(unsupportedVersion, blocked.loadedSchemaVersion)

            blocked.markCompanionSpawned()
            blocked.setStopState(true, 9L, "blocked-stop", listOf(
                CompanionStore.StoppedTodoRecord("j", "r", "g", 0, 1, 0, 0, 0, 0, 1, 1, 10L)
            ))
            blocked.setUnresolvedOps(listOf(
                CompanionStore.UnresolvedOpRecord("op-x", "j", "take", "minecraft:iron_ingot", 1, 0, 1, "unknown", 1L, null)
            ))
            blocked.save(dataFile)

            assertFalse(blocked.isDirty)
            assertTrue(beforeBytes.contentEquals(dataFile.readBytes()), "File bytes must remain unchanged for schemaVersion=$unsupportedVersion")
        }
    }

    @Test
    fun `round trips stop state stopped todos and double chest unresolved op metadata`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val store = CompanionStore()
        val todo = CompanionStore.StoppedTodoRecord(
            "job-stop-1", "req-42", "Bring 16 iron ingots from base chest",
            2, 5, 6, 3, 2, 1, 4, 10, 1234L
        )
        store.setStopState(true, 7L, "owner_stop", listOf(todo))

        val leftHalf = BlockPosDto(10, 64, 20)
        val rightHalf = BlockPosDto(11, 64, 20)
        val op = CompanionStore.UnresolvedOpRecord(
            "op-dc-1", "job-stop-1", "take", "minecraft:iron_ingot",
            16, 6, 4, "unknown", 1200L, leftHalf,
            "minecraft:overworld", listOf(leftHalf, rightHalf)
        )
        store.setUnresolvedOps(listOf(op))
        store.save(dataFile)

        val reloadedTag = NbtIo.readCompressed(dataFile).getCompound("data")
        val reloaded = CompanionStore.load(reloadedTag)
        assertTrue(reloaded.isStopped)
        assertEquals(7L, reloaded.stopGeneration)
        assertEquals("owner_stop", reloaded.stopReason)
        assertEquals(listOf(todo), reloaded.listStoppedTodos())

        val reloadedOp = reloaded.listUnresolvedOps().single()
        assertEquals("minecraft:overworld", reloadedOp.dimensionId())
        assertEquals(leftHalf, reloadedOp.containerPos())
        assertEquals(listOf(leftHalf, rightHalf), reloadedOp.clusterPositions())

        // Simulate v2 omission of v3 fields: defaults must remain clean
        reloadedTag.remove("stopped")
        reloadedTag.remove("stopGeneration")
        reloadedTag.remove("stopReason")
        reloadedTag.remove("stoppedTodos")
        val opTag = reloadedTag.getList("unresolvedOps", Tag.TAG_COMPOUND.toInt()).getCompound(0)
        opTag.remove("dimensionId")
        opTag.remove("clusterPositions")
        val v2Like = CompanionStore.load(reloadedTag)
        assertFalse(v2Like.isStopped)
        assertEquals(0L, v2Like.stopGeneration)
        assertEquals("", v2Like.stopReason)
        assertTrue(v2Like.listStoppedTodos().isEmpty())
        val v2LikeOp = v2Like.listUnresolvedOps().single()
        assertNull(v2LikeOp.dimensionId())
        assertEquals(listOf(leftHalf), v2LikeOp.clusterPositions())
    }

    @Test
    fun `two separate world stores do not leak stop state or unresolved ops`(@TempDir tempDir: Path) {
        val fileA = tempDir.resolve("world-a").resolve("geminiovo_world.dat").toFile()
        val fileB = tempDir.resolve("world-b").resolve("geminiovo_world.dat").toFile()

        val storeA = CompanionStore()
        storeA.setStopState(true, 5L, "stop-world-a", listOf(
            CompanionStore.StoppedTodoRecord("job-a", "req-a", "Deliver diamonds", 1, 2, 2, 0, 1, 0, 1, 1, 50L)
        ))
        storeA.setUnresolvedOps(listOf(
            CompanionStore.UnresolvedOpRecord(
                "op-a", "job-a", "take", "minecraft:diamond", 2, 0, 2, "unknown", 40L,
                BlockPosDto(1, 64, 1), "minecraft:overworld", listOf(BlockPosDto(1, 64, 1), BlockPosDto(2, 64, 1))
            )
        ))
        storeA.save(fileA)

        val storeB = CompanionStore()
        storeB.markCompanionSpawned()
        storeB.save(fileB)

        val loadedA = CompanionStore.load(NbtIo.readCompressed(fileA).getCompound("data"))
        val loadedB = CompanionStore.load(NbtIo.readCompressed(fileB).getCompound("data"))

        assertTrue(loadedA.isStopped)
        assertEquals(5L, loadedA.stopGeneration)
        assertEquals("stop-world-a", loadedA.stopReason)
        assertEquals(1, loadedA.listStoppedTodos().size)
        assertEquals(1, loadedA.listUnresolvedOps().size)

        assertFalse(loadedB.isStopped)
        assertEquals(0L, loadedB.stopGeneration)
        assertEquals("", loadedB.stopReason)
        assertTrue(loadedB.listStoppedTodos().isEmpty())
        assertTrue(loadedB.listUnresolvedOps().isEmpty())
    }

    @Test
    fun `post restart verification clears restored op only when item matches and keeps live op`() {
        val leftHalf = BlockPosDto(10, 64, 10)
        val rightHalf = BlockPosDto(11, 64, 10)
        val restored = CompanionStore.UnresolvedOpRecord(
            "op-restored-1", "job-old", "take", "minecraft:iron_ingot",
            8, 0, 8, "unknown", 10L, leftHalf,
            "minecraft:overworld", listOf(leftHalf, rightHalf)
        )

        val journal = OperationJournal()
        journal.restoreUnresolvedRecords(listOf(restored))
        val liveOp = journal.beginTransferOp(
            "job-live", "take", OperationJournal.OpKind.TAKE, leftHalf,
            7, 27, "minecraft:iron_ingot", 4, false, 20L, 4, 0, 0, mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(liveOp.opId, true)
        journal.markOpMissingTimeout(liveOp.opId, 50L, "sync missing")

        // Mismatched itemFilter must NOT clear the restored op
        journal.markRestoredInventoryVerified("minecraft:diamond")
        journal.markRestoredContainerVerified("minecraft:overworld", listOf(leftHalf, rightHalf), "minecraft:diamond")
        assertEquals(setOf("op-restored-1", liveOp.opId), journal.exportUnresolvedRecords().map { it.opId() }.toSet())

        // Matching inventory + container verification clears dead-session restored op while leaving live op intact
        journal.markRestoredInventoryVerified("minecraft:iron_ingot")
        journal.markRestoredContainerVerified("minecraft:overworld", listOf(leftHalf, rightHalf), "minecraft:iron_ingot")
        assertEquals(setOf(liveOp.opId), journal.exportUnresolvedRecords().map { it.opId() }.toSet())
        assertNotNull(journal.getOperation(liveOp.opId))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(liveOp.opId).effects)
    }

    @Test
    fun `access policy isolates private chests and zones by dimension`() {
        val policy = AccessPolicy()
        val pos = BlockPosDto(4, 64, 4)
        policy.setPrivateChest("minecraft:the_nether", pos)
        policy.setZone("nether_vault", "minecraft:the_nether", BlockPosDto(0, 60, 0), BlockPosDto(10, 80, 10))

        assertTrue(policy.isBlockProtectedForModify("minecraft:the_nether", pos))
        assertTrue(policy.isBlockProtectedForModify("minecraft:the_nether", BlockPosDto(5, 65, 5)))
        assertFalse(policy.isBlockProtectedForModify("minecraft:overworld", pos))
        assertFalse(policy.isBlockProtectedForModify("minecraft:overworld", BlockPosDto(5, 65, 5)))
        assertFalse(policy.isBlockProtectedForModify(pos))

        policy.setPrivateChest(pos) // defaults to overworld
        assertTrue(policy.isBlockProtectedForModify("minecraft:overworld", pos))
        policy.removePrivateChest("minecraft:the_nether", pos)
        assertTrue(policy.isBlockProtectedForModify("minecraft:overworld", pos))
        assertFalse(policy.isBlockProtectedForModify("minecraft:the_nether", BlockPosDto(4, 64, 4)) &&
            policy.listPrivateChestsWithDimension().any { it.dimensionId() == "minecraft:the_nether" && it.pos() == pos })
    }

    @Test
    fun `v3 to v4 migration creates verified v3 backup, defaults dimensionId, and round trips environment memories`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val v3Inner = CompoundTag().apply {
            putInt("schemaVersion", 3)
            putString("worldId", "v3-world-id")
            put("privateChests", ListTag().apply {
                add(CompoundTag().apply {
                    putInt("x", 2)
                    putInt("y", 64)
                    putInt("z", -3)
                })
            })
            put("zones", ListTag().apply {
                add(CompoundTag().apply {
                    putString("name", "legacy_zone")
                    putInt("minX", -5)
                    putInt("minY", 60)
                    putInt("minZ", -5)
                    putInt("maxX", 5)
                    putInt("maxY", 70)
                    putInt("maxZ", 5)
                })
            })
        }
        NbtIo.writeCompressed(CompoundTag().apply { put("data", v3Inner) }, dataFile)
        val originalV3Bytes = dataFile.readBytes()

        val migrated = CompanionStore.load(v3Inner)
        assertEquals(3, migrated.loadedSchemaVersion)
        assertFalse(migrated.isWriteBlockedByUnknownSchema)

        val policy = AccessPolicy()
        migrated.applyProtectionsTo(policy)
        assertEquals(
            listOf(AccessPolicy.DimensionPos(AccessPolicy.DEFAULT_DIMENSION, BlockPosDto(2, 64, -3))),
            policy.listPrivateChestsWithDimension()
        )
        assertEquals(AccessPolicy.DEFAULT_DIMENSION, policy.listZones().single().dimensionId())

        // Add nether protection & environment memory before upgrading save
        policy.setPrivateChest("minecraft:the_nether", BlockPosDto(2, 64, -3))
        policy.setZone("nether_zone", "minecraft:the_nether", BlockPosDto(1, 50, 1), BlockPosDto(3, 55, 3))
        migrated.syncProtectionsFrom(policy)
        val mem = CompanionStore.EnvironmentMemoryRecord(
            "minecraft:the_nether",
            "11111111-1111-4111-8111-111111111111",
            BlockPosDto(9, 64, 9),
            "minecraft:chest",
            listOf(CompanionStore.ItemClueRecord("minecraft:quartz", 16, 0)),
            777L,
            "container_observe"
        )
        migrated.setEnvironmentMemories(listOf(mem))
        migrated.save(dataFile)

        val backup = tempDir.resolve("geminiovo_world.dat.v3.bak").toFile()
        assertTrue(backup.exists(), "Expected verified v3 backup before v4 migration overwrite")
        assertTrue(originalV3Bytes.contentEquals(backup.readBytes()), "Backup must match original v3 file bytes")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, migrated.loadedSchemaVersion)
        assertEquals(5, CompanionStore.CURRENT_SCHEMA_VERSION)

        val reloadedTag = NbtIo.readCompressed(dataFile).getCompound("data")
        assertEquals(CompanionStore.CURRENT_SCHEMA_VERSION, reloadedTag.getInt("schemaVersion"))
        val reloaded = CompanionStore.load(reloadedTag)
        val reloadedPolicy = AccessPolicy()
        reloaded.applyProtectionsTo(reloadedPolicy)
        assertEquals(2, reloadedPolicy.listPrivateChestsWithDimension().size)
        assertTrue(reloadedPolicy.isBlockProtectedForModify("minecraft:overworld", BlockPosDto(2, 64, -3)))
        assertTrue(reloadedPolicy.isBlockProtectedForModify("minecraft:the_nether", BlockPosDto(2, 64, -3)))
        assertFalse(reloadedPolicy.isBlockProtectedForModify("minecraft:overworld", BlockPosDto(2, 52, 2)))
        assertTrue(reloadedPolicy.isBlockProtectedForModify("minecraft:the_nether", BlockPosDto(2, 52, 2)))
        assertEquals(listOf(mem), reloaded.listEnvironmentMemories())
    }

    @Test
    fun `syncProtectionsFrom returns false and avoids dirty marking on identical Set protections`() {
        val policy = AccessPolicy()
        policy.setPrivateChest("minecraft:overworld", BlockPosDto(2, 64, 3))
        policy.setZone("base", "minecraft:overworld", BlockPosDto(0, 60, 0), BlockPosDto(4, 70, 4))

        val store = CompanionStore()
        assertTrue(store.syncProtectionsFrom(policy))
        store.setDirty(false)
        assertFalse(store.syncProtectionsFrom(policy), "Identical protections must compare Set vs Set and skip dirtying")
        assertFalse(store.isDirty)
    }

    @Test
    fun `ServerRuntime sync flush gate only flushes on stop lock change or new unresolved op`() {
        val prevIds = setOf("op-1")
        assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(false, 1L, prevIds, false, 1L, prevIds))
        assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(false, 1L, prevIds, false, 1L, emptySet()))
        assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(false, 1L, prevIds, true, 1L, prevIds))
        assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(true, 1L, prevIds, false, 2L, prevIds))
        assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(false, 1L, prevIds, false, 2L, prevIds))
        assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldFlushSynchronously(false, 1L, prevIds, false, 1L, setOf("op-1", "op-2")))
    }

    @Test
    fun `ServerRuntime natural stop phrases ignore negations and stale startup stop clears when no unresolved ops`() {
        val stopPositives = listOf("停停停，就这样", "停", "停下", "先停一下", "快住手", "别动", "please stop", "HALT!")
        for (phrase in stopPositives) {
            assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.isOwnerStopPhrase(phrase), "Expected stop match for '$phrase'")
        }
        val stopNegatives = listOf("别停", "不要停", "不停", "不用停", "先别停", "别住手", "don't stop", "dont stop", "do not stop", "never stop", "stopped", "继续挖")
        for (phrase in stopNegatives) {
            assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.isOwnerStopPhrase(phrase), "Expected NO stop match for '$phrase'")
        }

        assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldKeepStoppedOnStartup(true, emptyList()))
        assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldKeepStoppedOnStartup(true, null))
        assertFalse(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldKeepStoppedOnStartup(false, listOf(
            CompanionStore.UnresolvedOpRecord("op-1", "j", "take", "minecraft:iron_ingot", 1, 0, 1, "unknown", 1L, null)
        )))
        assertTrue(io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime.shouldKeepStoppedOnStartup(true, listOf(
            CompanionStore.UnresolvedOpRecord("op-1", "j", "take", "minecraft:iron_ingot", 1, 0, 1, "unknown", 1L, null)
        )))
    }
}
