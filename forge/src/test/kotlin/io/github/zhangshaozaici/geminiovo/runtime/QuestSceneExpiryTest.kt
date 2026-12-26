package io.github.zhangshaozaici.geminiovo.runtime

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.quest.OfferedQuest
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class QuestSceneExpiryTest {
    @Test fun `losing every candidate silently retires both a specific choice and the plain scene`() {
        val q = OfferedQuest()
        val idle = IdleScene()
        val facts = IdleScene.Facts(BlockPosDto(1, 2, 3), 1L, 0, emptyMap())
        fun refresh(tick: Long) = idle.change(facts, q.owner, 1, tick,
            idle.options(q.directions, null, q.scope, facts))
        val original = refresh(1)!!["scene_id"] as String
        assertNotNull(idle.offer(original)?.select(q.target.codeString))
        assertNull(idle.offer(original)?.select(null))
        assertTrue(idle.current(original, q.owner, 1, facts))
        q.team.locked = true
        assertNull(refresh(21))
        assertNull(idle.offer(original))
        assertFalse(idle.current(original, q.owner, 1, facts))
        assertNull(refresh(41))
        q.team.locked = false
        val fresh = refresh(61)!!["scene_id"] as String
        assertNotEquals(original, fresh)
        assertFalse(idle.current(original, q.owner, 1, facts))
        assertTrue(idle.current(fresh, q.owner, 1, facts))
        assertNotNull(idle.offer(fresh)?.select(q.target.codeString))
        assertNull(refresh(81))
    }
}
