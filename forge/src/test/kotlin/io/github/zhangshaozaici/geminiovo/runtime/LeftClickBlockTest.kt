package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import java.nio.file.Path
import org.junit.jupiter.api.io.TempDir
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class LeftClickBlockTest {
    private fun click(extra: String) = ServerRuntime.parseSteps(JsonParser.parseString(
        """[{"id":"tap","type":"left_click_block","pos":{"x":1,"y":64,"z":2},$extra}]"""
    ).asJsonArray)

    @Test fun `single left click is discoverable and distinct areas are distinct requests`() {
        val actions = ActionRegistry.describeActions("left_click_block")["actions"] as List<*>
        assertEquals(1, actions.size)
        val top = click(""""face":"north","aim":{"u":0.5,"v":0.75},"empty_hand":true,"sneak":true""")
        val bottom = click(""""face":"north","aim":{"u":0.5,"v":0.25},"item_id":"minecraft:stick"""")
        assertNull(PlanEngine.validateSteps(top))
        assertNull(PlanEngine.validateSteps(bottom))
        assertNotEquals(top, click(""""face":"north","aim":{"u":0.5,"v":0.25},"empty_hand":true,"sneak":true"""))
    }

    @Test fun `a retry that spells out the default main hand is the same tap`() {
        val implicit = click(""""face":"north"""").single()
        val explicit = click(""""face":"north","hand":"main_hand","auto_approach":true""").single()
        assertEquals(ActionRegistry.canonicalizeDefaults(explicit), ActionRegistry.canonicalizeDefaults(implicit))
    }

    @Test fun `a left tap can cost one break but does not require a break in advance`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        val job = control.submitPlan("world", "tap", "", PlanBudgetDto(2, 40, 1, 0, 0), click(""""face":"north""""), true)
        assertTrue(job.ok(), job.message())
        val facts = DecisionObservation.read(job.jobId(), control.decisionJob(job.jobId()), true, emptySet(), emptyMap())
        val requirements = (facts["job"] as Map<*, *>)["requirements"] as Map<*, *>
        assertEquals(mapOf("steps" to 1), requirements["fixed"])
        assertEquals(mapOf("steps" to 1, "breaks" to 1), requirements["upper"])
    }

    @Test fun `left tap cannot silently accept a different hand or sustained input`() {
        for (invalid in listOf(
            """"hand":"off_hand"""", """"use_ticks":2""", """"end_mode":"hold"""",
            """"empty_hand":true,"item_id":"minecraft:stick"""", """"item_tag":"minecraft:logs"""",
            """"face":"side"""", """"empty_hand":"true""""
        )) assertNotNull(PlanEngine.validateSteps(click(invalid)), invalid)
        assertThrows(IllegalArgumentException::class.java) { click(""""aim":{"u":0.3,"v":0.5}""") }
    }
}
