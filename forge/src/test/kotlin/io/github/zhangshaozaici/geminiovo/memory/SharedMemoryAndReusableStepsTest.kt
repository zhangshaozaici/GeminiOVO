package io.github.zhangshaozaici.geminiovo.memory

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.SharedConstants
import net.minecraft.nbt.NbtIo
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class SharedMemoryAndReusableStepsTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
        }
    }

    @Test
    fun `shared memories strictly isolate worldId and ownerUuid even with identical ids`() {
        val store = SharedMemories()
        val a1 = SharedMemoryEntry(
            id = "base",
            worldId = "world-a",
            ownerUuid = "owner-1",
            source = MemorySource.SHARED_EXPERIENCE,
            createdTick = 10L,
            dimensionId = "minecraft:overworld",
            pos = BlockPosDto(1, 64, 2),
            summary = "Defeated the pillager patrol together"
        )
        val a2 = SharedMemoryEntry(
            id = "base",
            worldId = "world-a",
            ownerUuid = "owner-2",
            source = MemorySource.OWNER_TOLD,
            createdTick = 20L,
            summary = "Prefers spruce doors"
        )
        val b1 = SharedMemoryEntry(
            id = "base",
            worldId = "world-b",
            ownerUuid = "owner-1",
            source = MemorySource.OWNER_TOLD,
            createdTick = 30L,
            summary = "Different world secret note"
        )

        store.save(a1)
        store.save(a2)
        store.save(b1)

        assertEquals(listOf(a1), store.list("world-a", "owner-1"))
        assertEquals(listOf(a2), store.list("world-a", "owner-2"))
        assertEquals(listOf(b1), store.list("world-b", "owner-1"))
        assertNull(store.get("world-b", "owner-2", "base"))
        assertTrue(store.list(" ", "owner-1").isEmpty())

        // Cross-scope forget cannot touch another owner or world
        assertEquals(ForgetResult.NotFound, store.forget("world-a", "owner-1", "spruce"))
        assertNotNull(store.get("world-a", "owner-2", "base"))
        assertEquals(ForgetResult.NotFound, store.forget("world-a", "owner-1", "Different world"))
        assertNotNull(store.get("world-b", "owner-1", "base"))
    }

    @Test
    fun `shared memory source distinguishes shared experience from owner told phrasing`() {
        val shared = SharedMemoryEntry(
            id = "dragon",
            worldId = "world-1",
            ownerUuid = "owner-1",
            source = MemorySource.SHARED_EXPERIENCE,
            createdTick = 100L,
            summary = "一起击败了末影龙"
        )
        val told = SharedMemoryEntry(
            id = "pref",
            worldId = "world-1",
            ownerUuid = "owner-1",
            source = MemorySource.OWNER_TOLD,
            createdTick = 101L,
            summary = "喜欢橡木建筑"
        )
        val alreadyPhrased = told.copy(id = "pref2", summary = "你说过不要动北边农场")

        assertEquals("一起击败了末影龙", shared.formatForOwner())
        assertEquals("你说过：喜欢橡木建筑", told.formatForOwner())
        assertEquals("你说过不要动北边农场", alreadyPhrased.formatForOwner())
        assertEquals(MemorySource.SHARED_EXPERIENCE, MemorySource.fromWire("SHARED_EXPERIENCE"))
        assertEquals(MemorySource.OWNER_TOLD, MemorySource.fromWire("owner_told"))
        assertThrows(IllegalArgumentException::class.java) {
            MemorySource.fromWire("unverified_chat")
        }
    }

    @Test
    fun `auto-curated memories cap at 50 per scope while pinned entries survive eviction`() {
        val store = SharedMemories()
        val pinned1 = store.save(
            SharedMemoryEntry(
                id = "pin-1",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.OWNER_TOLD,
                pinned = true,
                createdTick = 1L,
                summary = "Always keep this pinned rule"
            )
        )
        val pinned2 = store.save(
            SharedMemoryEntry(
                id = "pin-2",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.SHARED_EXPERIENCE,
                pinned = true,
                createdTick = 2L,
                summary = "First shelter milestone"
            )
        )

        for (i in 1..55) {
            store.save(
                SharedMemoryEntry(
                    id = "auto-$i",
                    worldId = "world-1",
                    ownerUuid = "owner-1",
                    source = MemorySource.SHARED_EXPERIENCE,
                    pinned = false,
                    createdTick = 100L + i,
                    summary = "Auto memory #$i"
                )
            )
        }
        // Separate owner gets its own 50-entry quota
        store.save(
            SharedMemoryEntry(
                id = "other-auto",
                worldId = "world-1",
                ownerUuid = "owner-2",
                source = MemorySource.OWNER_TOLD,
                pinned = false,
                createdTick = 5L,
                summary = "Owner 2 entry"
            )
        )

        val owner1Entries = store.list("world-1", "owner-1")
        assertEquals(52, owner1Entries.size)
        assertEquals(50, owner1Entries.count { !it.pinned })
        assertEquals(2, owner1Entries.count { it.pinned })
        assertEquals(pinned1, store.get("world-1", "owner-1", "pin-1"))
        assertEquals(pinned2, store.get("world-1", "owner-1", "pin-2"))
        for (evicted in 1..5) {
            assertNull(store.get("world-1", "owner-1", "auto-$evicted"))
        }
        for (kept in 6..55) {
            assertNotNull(store.get("world-1", "owner-1", "auto-$kept"))
        }
        assertNotNull(store.get("world-1", "owner-2", "other-auto"))
    }

    @Test
    fun `active recall enforces 36000 tick cooldown and once per online session per event id`() {
        val store = SharedMemories()
        store.save(
            SharedMemoryEntry(
                id = "bridge",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.SHARED_EXPERIENCE,
                createdTick = 100L,
                summary = "Built the river bridge"
            )
        )
        store.save(
            SharedMemoryEntry(
                id = "bridge",
                worldId = "world-1",
                ownerUuid = "owner-2",
                source = MemorySource.SHARED_EXPERIENCE,
                createdTick = 100L,
                summary = "Owner 2 bridge memory"
            )
        )

        assertTrue(store.canActivelyRecall("world-1", "owner-1", "bridge", 200L))
        val first = store.tryActiveRecall("world-1", "owner-1", "bridge", 200L)
        assertNotNull(first)
        assertEquals(200L, first!!.lastRecalledTick)
        assertTrue(store.isRecalledInCurrentSession("world-1", "owner-1", "bridge"))

        // Other owner with the same event ID is unaffected
        assertTrue(store.canActivelyRecall("world-1", "owner-2", "bridge", 200L))

        // Blocked within same session even after 36,000+ ticks
        assertFalse(store.canActivelyRecall("world-1", "owner-1", "bridge", 50_000L))
        assertNull(store.tryActiveRecall("world-1", "owner-1", "bridge", 50_000L))

        // Reset session, still blocked before 36,000 ticks elapsed
        store.markOnlineSessionReset()
        assertFalse(store.isRecalledInCurrentSession("world-1", "owner-1", "bridge"))
        assertFalse(store.canActivelyRecall("world-1", "owner-1", "bridge", 36_199L))
        assertNull(store.tryActiveRecall("world-1", "owner-1", "bridge", 36_199L))

        // Allowed at exactly +36,000 ticks after session reset
        assertTrue(store.canActivelyRecall("world-1", "owner-1", "bridge", 36_200L))
        val second = store.tryActiveRecall("world-1", "owner-1", "bridge", 36_200L)
        assertNotNull(second)
        assertEquals(36_200L, second!!.lastRecalledTick)

        // World tick rollback never bypasses cooldown
        store.markOnlineSessionReset("world-1", "owner-1")
        assertFalse(store.canActivelyRecall("world-1", "owner-1", "bridge", 10_000L))

        // Recall at tick 0 still enforces cooldown on subsequent calls
        store.save(
            SharedMemoryEntry(
                id = "tick0",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.SHARED_EXPERIENCE,
                createdTick = 0L,
                summary = "Spawn event"
            )
        )
        assertNotNull(store.tryActiveRecall("world-1", "owner-1", "tick0", 0L))
        store.markOnlineSessionReset()
        assertFalse(store.canActivelyRecall("world-1", "owner-1", "tick0", 35_999L))
        assertTrue(store.canActivelyRecall("world-1", "owner-1", "tick0", 36_000L))
    }

    @Test
    fun `public chat privacy filter strips coordinates, container contents, stock counts, and other owners`() {
        val store = SharedMemories()
        val speakerUuid = "11111111-1111-1111-1111-111111111111"
        val otherUuid = "22222222-2222-2222-2222-222222222222"

        store.save(
            SharedMemoryEntry(
                id = "bob_secret",
                worldId = "world-1",
                ownerUuid = otherUuid,
                source = MemorySource.SHARED_EXPERIENCE,
                createdTick = 10L,
                summary = "found ancient debris vault"
            )
        )
        store.save(
            SharedMemoryEntry(
                id = "speaker_note",
                worldId = "world-1",
                ownerUuid = speakerUuid,
                source = MemorySource.OWNER_TOLD,
                createdTick = 20L,
                summary = "Chest at 120, 64, -305 holds 64 diamonds and 32 minecraft:iron_ingot while Bob ($otherUuid) found ancient debris vault"
            )
        )

        val filtered = store.formatForPublicChat(
            worldId = "world-1",
            speakerOwnerUuid = speakerUuid,
            id = "speaker_note",
            knownOtherOwnerNames = setOf("Bob")
        )
        assertNotNull(filtered)
        val out = filtered!!
        assertFalse(out.contains("120"), out)
        assertFalse(out.contains("-305"), out)
        assertFalse(out.contains("64"), out)
        assertFalse(out.contains("diamonds"), out)
        assertFalse(out.contains("minecraft:iron_ingot"), out)
        assertFalse(out.contains("Bob"), out)
        assertFalse(out.contains(otherUuid), out)
        assertFalse(out.contains("ancient debris vault"), out)

        // Cannot emit another owner's memory through formatForPublicChat
        assertNull(store.formatForPublicChat("world-1", speakerUuid, "bob_secret"))

        // Chinese coordinates, container contents, and stock counts
        val zh = store.sanitizeForPublicChat(
            text = "基地坐标 x=10, y=64, z=-20，箱子里有 12 个钻石，铁锭 x32，库存: 48；槽位 3 有金锭",
            worldId = "world-1",
            speakerOwnerUuid = speakerUuid,
            knownOtherOwnerUuids = setOf("owner-9"),
            knownOtherOwnerNames = setOf("小李")
        )
        assertFalse(zh.contains("x=10"), zh)
        assertFalse(zh.contains("-20"), zh)
        assertFalse(zh.contains("12 个钻石"), zh)
        assertFalse(zh.contains("铁锭 x32"), zh)
        assertFalse(zh.contains("48"), zh)
        assertFalse(zh.contains("金锭"), zh)

        // Safe conversational memory stays intact
        val safe = store.sanitizeForPublicChat(
            text = "我们昨天一起修建了河边小屋，你说过喜欢橡木风格。",
            worldId = "world-1",
            speakerOwnerUuid = speakerUuid,
            knownOtherOwnerNames = setOf("Bob")
        )
        assertEquals("我们昨天一起修建了河边小屋，你说过喜欢橡木风格。", safe)
    }

    @Test
    fun `forget returns candidates on ambiguous query and deletes store plus recall index on unique match`() {
        val store = SharedMemories()
        val e1 = store.save(
            SharedMemoryEntry(
                id = "farm_east",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.SHARED_EXPERIENCE,
                createdTick = 10L,
                summary = "Wheat farm near east river",
                tags = listOf("farm")
            )
        )
        val e2 = store.save(
            SharedMemoryEntry(
                id = "farm_west",
                worldId = "world-1",
                ownerUuid = "owner-1",
                source = MemorySource.OWNER_TOLD,
                createdTick = 20L,
                summary = "Carrot farm near west hill",
                tags = listOf("farm")
            )
        )

        val recalledE1 = store.tryActiveRecall("world-1", "owner-1", "farm_east", 100L)
        assertNotNull(recalledE1)
        assertTrue(store.isRecalledInCurrentSession("world-1", "owner-1", "farm_east"))

        val ambiguous = store.forget("world-1", "owner-1", "farm")
        assertTrue(ambiguous is ForgetResult.Ambiguous)
        assertEquals(listOf(recalledE1!!, e2), (ambiguous as ForgetResult.Ambiguous).candidates)
        assertEquals(2, store.list("world-1", "owner-1").size)
        assertTrue(store.isRecalledInCurrentSession("world-1", "owner-1", "farm_east"))

        val deleted = store.forget("world-1", "owner-1", "farm_east")
        assertTrue(deleted is ForgetResult.Deleted)
        assertEquals("farm_east", (deleted as ForgetResult.Deleted).entry.id)
        assertNull(store.get("world-1", "owner-1", "farm_east"))
        assertFalse(store.isRecalledInCurrentSession("world-1", "owner-1", "farm_east"))
        assertFalse(store.exportRecords().any { it.id() == "farm_east" })

        // Re-creating the same id starts with a clean recall index
        store.save(e1.copy(summary = "Rebuilt east farm"))
        assertTrue(store.canActivelyRecall("world-1", "owner-1", "farm_east", 150L))

        // Unique fuzzy match deletes cleanly
        val fuzzyDeleted = store.forget("world-1", "owner-1", "carrot")
        assertTrue(fuzzyDeleted is ForgetResult.Deleted)
        assertEquals("farm_west", (fuzzyDeleted as ForgetResult.Deleted).entry.id)
    }

    @Test
    fun `shared memories round trip losslessly through CompanionStore schema v5`(@TempDir tempDir: Path) {
        val memoryStore = SharedMemories()
        val e1 = memoryStore.save(
            SharedMemoryEntry(
                id = "m1",
                worldId = "world-rt",
                ownerUuid = "owner-1",
                source = MemorySource.SHARED_EXPERIENCE,
                pinned = true,
                createdTick = 100L,
                lastRecalledTick = 500L,
                dimensionId = "minecraft:the_nether",
                pos = BlockPosDto(10, 64, -20),
                summary = "Nether hub shelter",
                tags = listOf("nether", "hub")
            )
        )
        val e2 = memoryStore.save(
            SharedMemoryEntry(
                id = "m2",
                worldId = "world-rt",
                ownerUuid = "owner-2",
                source = MemorySource.OWNER_TOLD,
                pinned = false,
                createdTick = 200L,
                dimensionId = "minecraft:overworld",
                pos = null,
                summary = "Keep sheep near base"
            )
        )

        val file = tempDir.resolve("shared_rt.dat").toFile()
        val disk = CompanionStore()
        disk.setSharedMemories(memoryStore.exportRecords())
        disk.save(file)

        val reloadedDisk = CompanionStore.load(NbtIo.readCompressed(file).getCompound("data"))
        val reloaded = SharedMemories()
        reloaded.loadRecords(reloadedDisk.listSharedMemories())
        assertEquals(e1, reloaded.get("world-rt", "owner-1", "m1"))
        assertEquals(e2, reloaded.get("world-rt", "owner-2", "m2"))
        assertEquals(SharedMemories.NEVER_RECALLED_TICK, reloaded.get("world-rt", "owner-2", "m2")!!.lastRecalledTick)
    }

    @Test
    fun `reusable steps strip forbidden fields and reject menu_click or unparameterized entity steps`() {
        val store = ReusableSteps()
        val saved = store.save(
            ReusableStepTemplate(
                name = "trade_villager",
                description = "Interact with nearby villager after crafting",
                worldId = "world-1",
                stepsJson = """[
                    {
                        "id": "s1",
                        "type": "craft",
                        "recipe_id": "minecraft:oak_planks",
                        "slot_index": 3,
                        "expected_menu_gen": 99,
                        "container_id": 42,
                        "auth_token": "secret-token",
                        "proposal_id": "prop-1",
                        "confirm_ambiguous": true,
                        "raw_extras": {
                            "window_id": 7,
                            "entity_uuid": "99999999-9999-9999-9999-999999999999",
                            "authorization": "yes"
                        }
                    },
                    {
                        "id": "s2",
                        "type": "use_entity",
                        "entity_type": "minecraft:villager",
                        "entityUuid": "88888888-8888-8888-8888-888888888888",
                        "slotIndex": 1,
                        "expectedMenuGen": 12
                    }
                ]""",
                parameters = listOf("count"),
                preconditions = listOf("has_crafting_table"),
                requiredModIds = listOf("minecraft"),
                expectedReceiptKind = "craft",
                validatedAtTick = 500L
            )
        )

        // Extracted recipe_id automatically merged into requiredRecipeIds
        assertTrue(saved.requiredRecipeIds.contains("minecraft:oak_planks"))

        val parsed = JsonParser.parseString(saved.stepsJson).asJsonArray
        val s1 = parsed[0].asJsonObject
        val s2 = parsed[1].asJsonObject
        for (forbidden in listOf("slot_index", "expected_menu_gen", "container_id", "auth_token", "proposal_id", "confirm_ambiguous", "raw_extras")) {
            assertFalse(s1.has(forbidden), "s1 should strip $forbidden: $s1")
        }
        for (forbidden in listOf("entityUuid", "slotIndex", "expectedMenuGen")) {
            assertFalse(s2.has(forbidden), "s2 should strip $forbidden: $s2")
        }
        assertEquals("minecraft:villager", s2.get("entity_type").asString)

        // menu_click is rejected outright
        assertThrows(IllegalArgumentException::class.java) {
            store.save(
                ReusableStepTemplate(
                    name = "bad_menu",
                    worldId = "world-1",
                    stepsJson = """[{"id":"m1","type":"menu_click","slot_index":0,"expected_menu_gen":1}]"""
                )
            )
        }

        // Entity step without entity_type fails after entity_uuid is stripped
        assertThrows(IllegalArgumentException::class.java) {
            store.save(
                ReusableStepTemplate(
                    name = "bad_entity",
                    worldId = "world-1",
                    stepsJson = """[{"id":"e1","type":"attack_entity","entity_uuid":"88888888-8888-8888-8888-888888888888"}]"""
                )
            )
        }
    }

    @Test
    fun `reusable steps revalidate recipes mods and permissions and mark stale when modpack changes`() {
        val store = ReusableSteps()
        store.save(
            ReusableStepTemplate(
                name = "craft_gear",
                description = "Craft modded gear",
                worldId = "world-1",
                stepsJson = """[{"id":"s1","type":"craft","recipe_id":"create:cogwheel","count":2}]""",
                requiredRecipeIds = listOf("create:cogwheel"),
                requiredModIds = listOf("create"),
                expectedReceiptKind = "craft",
                validatedAtTick = 100L
            )
        )

        val valid = store.lookupAndValidate(
            worldId = "world-1",
            name = "craft_gear",
            availableRecipeIds = setOf("create:cogwheel", "minecraft:oak_planks"),
            loadedModIds = setOf("minecraft", "create"),
            currentTick = 200L
        )
        assertNotNull(valid)
        assertTrue(valid!!.usable)
        assertEquals(TemplateStatus.VALID, valid.status)
        assertEquals(200L, valid.template.validatedAtTick)

        // Permission callback denied does not corrupt template staleness
        val denied = store.lookupAndValidate(
            worldId = "world-1",
            name = "craft_gear",
            availableRecipeIds = setOf("create:cogwheel"),
            loadedModIds = setOf("minecraft", "create"),
            currentTick = 210L,
            permissionCheck = { false }
        )
        assertNotNull(denied)
        assertFalse(denied!!.usable)
        assertNotNull(denied.permissionDeniedReason)
        assertEquals(TemplateStatus.VALID, store.get("world-1", "craft_gear")!!.status)

        // Recipe removed -> marked STALE
        val stale = store.lookupAndValidate(
            worldId = "world-1",
            name = "craft_gear",
            availableRecipeIds = setOf("minecraft:oak_planks"),
            loadedModIds = setOf("minecraft", "create"),
            currentTick = 300L
        )
        assertNotNull(stale)
        assertFalse(stale!!.usable)
        assertEquals(TemplateStatus.STALE, stale.status)
        assertEquals(listOf("create:cogwheel"), stale.missingRecipeIds)
        assertEquals(TemplateStatus.STALE, store.get("world-1", "craft_gear")!!.status)

        // Mod removed -> marked INVALID
        val invalid = store.lookupAndValidate(
            worldId = "world-1",
            name = "craft_gear",
            availableRecipeIds = emptySet(),
            loadedModIds = setOf("minecraft"),
            currentTick = 400L
        )
        assertNotNull(invalid)
        assertFalse(invalid!!.usable)
        assertEquals(TemplateStatus.INVALID, invalid.status)
        assertEquals(listOf("create"), invalid.missingModIds)
        assertEquals(TemplateStatus.INVALID, store.get("world-1", "craft_gear")!!.status)

        // Restoring mod & recipe clears stale/invalid status on next validation
        val restored = store.lookupAndValidate(
            worldId = "world-1",
            name = "craft_gear",
            availableRecipeIds = setOf("create:cogwheel"),
            loadedModIds = setOf("minecraft", "create"),
            currentTick = 500L
        )
        assertTrue(restored!!.usable)
        assertEquals(TemplateStatus.VALID, store.get("world-1", "craft_gear")!!.status)
    }

    @Test
    fun `reusable steps round trip through CompanionStore schema v5 and accept legacy array records`(@TempDir tempDir: Path) {
        val store = ReusableSteps()
        val original = store.save(
            ReusableStepTemplate(
                name = "smelt_iron",
                description = "Smelt raw iron with coal",
                worldId = "world-rt",
                stepsJson = """[{"id":"s1","type":"smelt","recipe_id":"minecraft:iron_ingot_from_smelting_raw_iron","fuel_item_id":"minecraft:coal","count":4}]""",
                parameters = listOf("count", "fuel_item_id"),
                preconditions = listOf("has_furnace_nearby", "has_fuel"),
                requiredRecipeIds = listOf("minecraft:iron_ingot_from_smelting_raw_iron"),
                requiredModIds = listOf("minecraft"),
                expectedReceiptKind = "smelt",
                validatedAtTick = 1200L
            )
        )

        val file = tempDir.resolve("reusable_rt.dat").toFile()
        val disk = CompanionStore()
        disk.setReusableSteps(store.exportRecords())
        disk.save(file)

        val reloadedDisk = CompanionStore.load(NbtIo.readCompressed(file).getCompound("data"))
        val reloaded = ReusableSteps()
        reloaded.loadRecords(reloadedDisk.listReusableSteps())
        assertEquals(original, reloaded.get("world-rt", "smelt_iron"))

        // Legacy raw JSON array record from Schema v5 migration test also loads cleanly & strips forbidden keys
        val legacy = CompanionStore.ReusableStepRecord(
            "fetch_planks",
            "Take planks from chest",
            "world-rt",
            """[{"id":"s1","type":"transfer_item","direction":"take","item_tag":"#minecraft:planks","count":4,"slot_index":2}]""",
            listOf("minecraft:oak_planks"),
            listOf("minecraft"),
            200L
        )
        val parsedLegacy = ReusableStepTemplate.fromRecord(legacy)
        assertEquals("fetch_planks", parsedLegacy.name)
        assertTrue(parsedLegacy.preconditions.isEmpty())
        assertFalse(parsedLegacy.stepsJson.contains("slot_index"))
    }
}
