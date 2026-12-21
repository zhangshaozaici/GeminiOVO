package io.github.zhangshaozaici.geminiovo.storage

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import net.minecraft.SharedConstants
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.ListTag
import net.minecraft.nbt.NbtIo
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class CompanionStoreMigrationTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
        }
    }

    @Test
    fun `v4 to v5 migration creates verified v4 backup and round trips shared memory and reusable steps`(@TempDir tempDir: Path) {
        val dataFile = tempDir.resolve("geminiovo_world.dat").toFile()
        val v4Inner = CompoundTag().apply {
            putInt("schemaVersion", 4)
            putString("worldId", "world-v4")
            put("privateChests", ListTag().apply {
                add(CompoundTag().apply {
                    putString("dimensionId", "minecraft:the_nether")
                    putInt("x", 1)
                    putInt("y", 64)
                    putInt("z", 2)
                })
            })
            put("environmentMemories", ListTag().apply {
                add(CompoundTag().apply {
                    putString("dimensionId", "minecraft:overworld")
                    putString("ownerUuid", "owner-1")
                    putInt("x", 5)
                    putInt("y", 64)
                    putInt("z", -5)
                    putString("blockId", "minecraft:chest")
                    putLong("observedAtTick", 42L)
                    putString("source", "observed_clue")
                })
            })
        }
        NbtIo.writeCompressed(CompoundTag().apply { put("data", v4Inner) }, dataFile)
        val origV4Bytes = dataFile.readBytes()

        val store = CompanionStore.load(v4Inner)
        assertEquals(4, store.loadedSchemaVersion)
        assertFalse(store.isWriteBlockedByUnknownSchema)
        assertTrue(store.listSharedMemories().isEmpty())
        assertTrue(store.listReusableSteps().isEmpty())

        val memWithPos = CompanionStore.SharedMemoryRecord(
            "mem-1", "world-v4", "owner-1", "owner_chat", true,
            100L, 120L, "minecraft:overworld", BlockPosDto(10, 64, 20),
            "East chest holds iron tools", listOf("storage", "tools")
        )
        val memNoPos = CompanionStore.SharedMemoryRecord(
            "mem-2", "world-v4", "owner-1", "observed_clue", false,
            150L, 150L, "minecraft:the_nether", null,
            "Owner prefers oak planks", listOf("preference")
        )
        val reusable = CompanionStore.ReusableStepRecord(
            "fetch_planks", "Take planks from base chest", "world-v4",
            """[{"id":"s1","type":"transfer_item","direction":"take","item_tag":"#minecraft:planks","count":4}]""",
            listOf("minecraft:oak_planks"), listOf("minecraft"), 200L
        )
        store.setSharedMemories(listOf(memWithPos, memNoPos))
        store.setReusableSteps(listOf(reusable))
        store.save(dataFile)

        val backup = tempDir.resolve("geminiovo_world.dat.v4.bak").toFile()
        assertTrue(backup.exists(), "Expected verified v4 backup before v5 migration overwrite")
        assertTrue(origV4Bytes.contentEquals(backup.readBytes()))
        assertEquals(5, CompanionStore.CURRENT_SCHEMA_VERSION)
        assertEquals(5, store.loadedSchemaVersion)

        val reloadedTag = NbtIo.readCompressed(dataFile).getCompound("data")
        assertEquals(5, reloadedTag.getInt("schemaVersion"))
        val reloaded = CompanionStore.load(reloadedTag)
        assertEquals(listOf(memWithPos, memNoPos), reloaded.listSharedMemories())
        assertNull(reloaded.listSharedMemories()[1].pos())
        assertEquals(listOf(reusable), reloaded.listReusableSteps())
        assertEquals(1, reloaded.listEnvironmentMemories().size)
    }

    @Test
    fun `v1 through v4 schemas load cleanly and unknown schema v6 refuses overwrite`(@TempDir tempDir: Path) {
        val v1 = CompanionStore.load(CompoundTag().apply { putString("worldId", "w-v1") })
        assertEquals(1, v1.loadedSchemaVersion)
        assertFalse(v1.isWriteBlockedByUnknownSchema)

        for (ver in listOf(2, 3, 4)) {
            val loaded = CompanionStore.load(CompoundTag().apply {
                putInt("schemaVersion", ver)
                putString("worldId", "w-v$ver")
            })
            assertEquals(ver, loaded.loadedSchemaVersion)
            assertFalse(loaded.isWriteBlockedByUnknownSchema)
            assertTrue(loaded.listSharedMemories().isEmpty())
            assertTrue(loaded.listReusableSteps().isEmpty())
        }

        val dataFile = tempDir.resolve("geminiovo_v6.dat").toFile()
        val v6Inner = CompoundTag().apply {
            putInt("schemaVersion", 6)
            putString("worldId", "future-v6")
        }
        NbtIo.writeCompressed(CompoundTag().apply { put("data", v6Inner) }, dataFile)
        val beforeBytes = dataFile.readBytes()

        val blocked = CompanionStore.load(v6Inner)
        assertTrue(blocked.isWriteBlockedByUnknownSchema)
        assertEquals(6, blocked.loadedSchemaVersion)
        blocked.setSharedMemories(listOf(
            CompanionStore.SharedMemoryRecord(
                "m", "future-v6", "o", "owner", true, 1L, 1L,
                AccessPolicy.DEFAULT_DIMENSION, null, "should not write", listOf()
            )
        ))
        blocked.setReusableSteps(listOf(
            CompanionStore.ReusableStepRecord("r", "d", "future-v6", "[]", listOf(), listOf(), 1L)
        ))
        blocked.save(dataFile)
        assertTrue(beforeBytes.contentEquals(dataFile.readBytes()), "schemaVersion=6 file must not be overwritten")
    }

    @Test
    fun `A3 restart before and after live inventory reconcile preserves conservative v5 unresolved record`(@TempDir tempDir: Path) {
        val toolSlot = 36
        val stickBase = PacketEvidenceBus.SlotItemSnapshot(toolSlot, "minecraft:stick", 1, 0, "")
        val slots = (9..45).associateWith { s ->
            if (s == toolSlot) stickBase else PacketEvidenceBus.SlotItemSnapshot(s, "minecraft:air", 0, 0, "")
        }
        val emptyCursor = PacketEvidenceBus.SlotItemSnapshot(-1, "minecraft:air", 0, 0, "")

        val journal = OperationJournal()
        val op = journal.beginUseItemOp(
            "job-a3-save", "u1", "minecraft:overworld", "MAIN_HAND",
            stickBase, "session-1", 10L, 10L
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "a3:save:unchanged", 12L, 0, 1,
                slots.values.toList(),
                "minecraft:air", 0, 0L, 0, "", "session-1", 11L
            )
        )
        journal.markOpMissingTimeout(op.opId, 40L, "timeout")

        val beforeFile = tempDir.resolve("before_reconcile.dat").toFile()
        val exportedBefore = journal.exportUnresolvedRecords()
        assertEquals(1, exportedBefore.size)
        CompanionStore().apply {
            setUnresolvedOps(exportedBefore)
            save(beforeFile)
        }

        // Now perform in-session live inventory reconcile
        assertTrue(
            journal.reconcileObservedInventory(
                OperationJournal.ObservedInventorySnapshot(
                    "minecraft:overworld", null, true, false, false,
                    slots, emptyCursor, "session-1", 11L, 12L, 45L
                )
            )
        )
        assertTrue(journal.allUnresolvedFootprints.isEmpty(), "Live footprint should be cleared in-session")

        val afterFile = tempDir.resolve("after_reconcile.dat").toFile()
        val exportedAfter = journal.exportUnresolvedRecords()
        assertEquals(exportedBefore, exportedAfter, "v5 unresolved record must remain identical after in-session reconcile")
        CompanionStore().apply {
            setUnresolvedOps(exportedAfter)
            save(afterFile)
        }

        for (file in listOf(beforeFile, afterFile)) {
            val tag = NbtIo.readCompressed(file).getCompound("data")
            assertEquals(5, tag.getInt("schemaVersion"))
            val loaded = CompanionStore.load(tag)
            assertEquals(exportedBefore, loaded.listUnresolvedOps())

            val restoredJournal = OperationJournal()
            restoredJournal.restoreUnresolvedRecords(loaded.listUnresolvedOps())
            val footprints = restoredJournal.allUnresolvedFootprints
            assertEquals(1, footprints.size)
            assertTrue(footprints[0].restoredFromSave)
            assertEquals(op.opId, footprints[0].opId)
            assertEquals("use_item", footprints[0].kind)
            // Post-restart live reconcile must NOT fabricate missing slot/cursor/seq baselines to clear restored record
            assertFalse(
                restoredJournal.reconcileObservedInventory(
                    OperationJournal.ObservedInventorySnapshot(
                        "minecraft:overworld", null, true, false, false,
                        slots, emptyCursor, "session-1", 11L, 12L, 45L
                    )
                )
            )
            assertEquals(1, restoredJournal.allUnresolvedFootprints.size)
        }
    }
}
