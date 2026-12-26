package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.PositionSets
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory.Scope
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

class PositionReferenceTest {
    private val scope = Scope("world", UUID.randomUUID(), UUID.randomUUID(), "minecraft:overworld")

    private fun control(dir: Path): ActionControl {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        return ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
    }

    private fun submit(control: ActionControl, args: JsonObject, context: Scope = scope): ActionControl.SubmitOutcome {
        val input = args.getAsJsonArray("steps")
        val budget = ServerRuntime.parseBudget(args.getAsJsonObject("budget"))
        val id = args["request_id"].asString
        val goal = args["goal"]?.asString ?: ""
        val layouts = mutableListOf<PositionSets.Batch>()
        val signature = PositionBatch.referenceSignature(input, context.world(), context.owner().toString(), null, goal, budget)
        val request = control.prepareRequest(id, signature) {
            val steps = ServerRuntime.parseSteps(PositionBatch.expand(input, layouts, control::findPositionSet))
            ActionControl.preparePlan(context.world(), id, goal, budget, steps, null, null)
        }
        return control.submitPrepared(request, true, null, true, true, PositionSets(context, layouts))
    }

    @Test fun `a published selector is bound to this world owner companion and dimension`(@TempDir dir: Path) {
        val control = control(dir)
        fun args(id: String, spec: String) = JsonParser.parseString("""
            {"request_id":"$id","steps":[{"id":"a","for_each_pos":$spec,"body_steps":[{"type":"look_at"}]}]}
        """).asJsonObject
        val original = submit(control, args("layout", """[{"x":0,"y":50,"z":1}]"""))
        assertTrue(original.ok())
        assertTrue(control.queryJobOffThread(original.jobId(), null)!!.positionSets().isEmpty())
        control.triggerStop("fixture", 1, null)
        val ref = control.queryJobOffThread(original.jobId(), null)!!.positionSets().getValue("a").ref()
        val selection = args("read", """{"ref":"$ref","select":"targets","offset":[2,-1,0]}""")
        for (other in listOf(
            Scope("different", scope.companion(), scope.owner(), scope.dimension()),
            Scope(scope.world(), UUID.randomUUID(), scope.owner(), scope.dimension()),
            Scope(scope.world(), scope.companion(), UUID.randomUUID(), scope.dimension()),
            Scope(scope.world(), scope.companion(), scope.owner(), "minecraft:the_nether")
        )) {
            assertEquals("POSITION_REF_FORBIDDEN", submit(control, selection, other).errorCode())
            assertNull(control.queryJobOffThread(null, "read"))
        }
        assertThrows(PositionSets.Unavailable::class.java) { submit(control(dir), selection) }
        val accepted = submit(control, selection)
        assertTrue(accepted.ok(), accepted.message())
        val replay = submit(control, args("read", """{"offset":[2,-1,0],"select":"targets","ref":"$ref"}"""))
        assertTrue(replay.deduplicated())
        assertEquals(accepted.jobId(), replay.jobId())
    }

    @Test fun `selection is explicit and expansion keeps the existing integer and count limits`(@TempDir dir: Path) {
        val control = control(dir)
        fun args(spec: String, body: String) = JsonParser.parseString("""
            {"request_id":"sample","steps":[{"id":"area","for_each_pos":$spec,"body_steps":[$body]}]}
        """).asJsonObject
        val look = """{"type":"look_at"}"""
        val original = args("""{"origin":{"x":2,"y":60,"z":1},"size":[16,1,9]}""", look)
        original.addProperty("request_id", "initial")
        original.add("budget", JsonParser.parseString("""{"max_steps":144}"""))
        val job = submit(control, original)
        assertTrue(job.ok(), job.message())
        control.triggerStop("fixture", 1, null)
        val ref = control.queryJobOffThread(job.jobId(), null)!!.positionSets().getValue("area").ref()
        for (spec in listOf(
            """{"ref":"$ref"}""", """{"ref":"$ref","select":"latest"}""",
            """{"ref":"$ref","select":"written"}""", """{"ref":"$ref","select":"satisfied"}""",
            """{"ref":"$ref","select":"targets","offset":[0.5,0,0]}""",
            """{"ref":"$ref","select":"targets","offset":[2147483647,0,0]}""",
            """{"ref":"$ref","select":"targets","size":[1,1,1]}"""
        )) assertThrows(IllegalArgumentException::class.java) { submit(control, args(spec, look)) }
        val over = args("""{"ref":"$ref","select":"targets"}""", "$look,$look")
        assertThrows(IllegalArgumentException::class.java) { submit(control, over) }
        assertNull(control.queryJobOffThread(null, "sample"))
    }

    @Test fun `play skill can shift a published layout without expanding the gap`(@TempDir dir: Path) {
        val skill = Files.readString(Path.of("../plugin/skills/play-minecraft/SKILL.md"))
        val control = control(dir)
        val layout = skill.lineSequence().first { it.startsWith("""{"request_id":"layers-1"""") }
        val original = submit(control, JsonParser.parseString(layout).asJsonObject)
        assertTrue(original.ok(), original.message())
        control.triggerStop("fixture", 1, null)
        val ref = control.queryJobOffThread(original.jobId(), null)!!.positionSets().getValue("ends").ref()
        val example = Regex("""`(\{"request_id":"layers-2".*?})`""").find(skill)
        assertNotNull(example, "Missing executable follow-up using the published ends.ref")
        val next = JsonParser.parseString(example!!.groupValues[1].replace("<ends.ref>", ref)).asJsonObject
        val shifted = submit(control, next)
        assertTrue(shifted.ok(), shifted.message())
        control.triggerStop("fixture", 2, null)
        val points = control.queryJobOffThread(shifted.jobId(), null)!!.positionSets().getValue("above").targets()
        assertEquals(listOf(BlockPosDto(-2, 68, -4), BlockPosDto(0, 68, -4),
            BlockPosDto(-2, 69, -4), BlockPosDto(0, 69, -4)), points)
    }
}
