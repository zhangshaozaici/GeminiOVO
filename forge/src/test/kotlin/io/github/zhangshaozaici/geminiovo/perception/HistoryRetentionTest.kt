package io.github.zhangshaozaici.geminiovo.perception

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal.BlockWrite
import io.github.zhangshaozaici.geminiovo.model.BlockChange
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.nbt.CompoundTag
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class HistoryRetentionTest {
    @Test fun `an evicted job remains unknown to its own scope after save and reload`() {
        val store = CompanionStore()
        val scope = BlockHistory.Scope("world", store.companionUuid, UUID.randomUUID(), "minecraft:overworld")
        val recent = BlockHistory.Scope("world", scope.companion(), UUID.randomUUID(), scope.dimension())
        val change = BlockChange(scope.dimension(), BlockPosDto(0, 64, 1),
            BlockChange.State("minecraft:air", emptyMap()), BlockChange.State("minecraft:stone", emptyMap()))
        for (n in 0..BlockHistory.MAX_WRITES) {
            store.blockHistory().record(if (n == 0) scope else recent,
                BlockWrite("job-$n", "row", "op-$n", "place_block", "target", n.toLong(), change))
        }
        val query = BlockHistory.Query(null, 0, 0, null, "job-0", null, 1)
        for (history in listOf(store.blockHistory(), CompanionStore.load(store.save(CompoundTag())).blockHistory())) {
            fun read(owner: BlockHistory.Scope) = history.query(owner, AccessPolicy(), query) { error("evicted") }
            assertEquals(emptyList<Any>(), read(scope)["entries"])
            assertEquals(true, read(scope)["history_incomplete"])
            assertNotEquals(true, read(recent)["history_incomplete"])
        }
    }
}
