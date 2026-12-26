package io.github.zhangshaozaici.geminiovo.runtime

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class OwnerIntentTest {
    @Test fun `an explicit command stop supersedes a checked decision even without a chat event`() {
        val events = EventCursor()
        val before = events.currentCursor()
        val stopped = events.publish("plan_stopped", 6, mapOf("reason" to "owner_command_stop", "stop_generation" to 1L))
        assertFalse(events.ownerIntentCurrent(before))
        assertTrue(events.ownerIntentCurrent(stopped.seq()))
    }

    @Test fun `a command uses the current local binding even when a name is reused`(@TempDir dir: Path) {
        val former = UUID.randomUUID()
        val current = UUID.randomUUID()
        val owners = OwnerRegistry(HomePaths(dir))
        owners.bind(former, "Owner")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(owners, policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        OwnerRegistry(HomePaths(dir)).bind(current, "Owner")
        assertNull(control.triggerStopByOwner(former, "owner_command_stop", 10L, null))
        assertNotNull(control.triggerStopByOwner(current, "owner_command_stop", 11L, null))
    }
}
