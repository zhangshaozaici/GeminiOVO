package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.*
import io.github.zhangshaozaici.geminiovo.planning.SupplySearch.Rule
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class ObjectiveTest {
    private fun parse(s: String) = ServerRuntime.parseObjective(JsonParser.parseString(s).asJsonObject, "world")
    private val objective = parse("""{"objective":{"main_hand":"example:a","inventory":{"example:b":2}}}""")
    private val input = PlanTickInput("world", 1, false, true, true, BlockPosDto(0, 1, 0),
        false, null, null, StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true)
    private val initial = PlanState.createInitial("job", "req", "world", "", PlanBudgetDto.defaults(), emptyList())
        .withObjective(objective)

    @Test fun `play skill objectives pass the production parser and admission checks`() {
        val content = java.nio.file.Files.readString(java.nio.file.Path.of("../plugin/skills/play-minecraft/SKILL.md"))
        val examples = Regex("""(?s)```json\s*(.*?)\s*```""").findAll(content)
            .map { JsonParser.parseString(it.groupValues[1]).asJsonObject }.filter { it.has("objective") }.toList()
        assertTrue(examples.isNotEmpty())
        for (example in examples) {
            val parsed = ServerRuntime.parseObjective(example, "world")
            val budget = ServerRuntime.parseBudget(example.getAsJsonObject("budget"))
            io.github.zhangshaozaici.geminiovo.control.ActionControl.preparePlan(
                "world", example["request_id"].asString, example["goal"].asString, budget, emptyList(), null, parsed)
        }
    }

    @Test fun `objective rejects ambiguous authorization and lossy values`() {
        for (s in listOf("""{"steps":[],"objective":{"main_hand":"x:y"}}""",
            """{"objective":{"inventory":{"a:b":0.5}}}""", """{"objective":{"allow_craft":true}}""",
            """{"objective":{"main_hand":"x:y","allow_craft":"true"}}""",
            """{"objective":{"position":{"x":1,"y":0,"z":1},"allow_break":true}}""",
            """{"objective":{"main_hand":"a:b","pickup_radius":17}}""")) {
            assertThrows(IllegalArgumentException::class.java) { parse(s) }
        }
        assertFalse(objective.allowCraft())
        assertEquals(0, objective.pickupRadius())
        assertEquals(mapOf("example:a" to 1, "example:b" to 2), objective.inventory())
    }

    @Test fun `success of the last issued action never substitutes for a verified goal`() {
        val step = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"a","type":"equip_item","item_id":"example:a"}]""").asJsonArray).single()
        val issued = PlanEngine.tick(initial, input.copy(objectiveAdvice = Objective.Advice(step, null, "choose", false)))
        assertTrue(issued.decision is PlanDecision.IssueAction)
        val settled = PlanEngine.tick(issued.state, input.copy(currentTick = 2, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        assertEquals(1, settled.state.completedSteps)
        assertFalse(settled.state.status.isSettled)
        val check = input.copy(currentTick = 3, objectiveAdvice = Objective.Advice.ready())
        assertEquals(JobStatus.PAUSED, PlanEngine.tick(settled.state, check.copy(objectiveAdvice = null)).state.status)
        assertEquals(JobStatus.STOPPED, PlanEngine.tick(settled.state, check.copy(stopped = true)).state.status)
        assertEquals(JobStatus.COMPLETED, PlanEngine.tick(settled.state, check).state.status)
        assertEquals(JobStatus.PAUSED, PlanEngine.tick(settled.state.copy(budget = PlanBudgetDto(1, 10, 1, 0, 0)),
            check.copy(objectiveAdvice = Objective.Advice(step, null, "again", false))).state.status)
    }

    @Test fun `rolling supply decision changes after external input without replaying completed work`() {
        val rules = listOf(Rule("final", "out", 2, listOf(listOf("part", "alternative"), listOf("part")), false),
            Rule("produce", "part", 2, listOf(listOf("input")), false)).groupBy { it.output() }
        fun decide(stock: Map<String, Int>, drops: Map<String, Int> = emptyMap()) =
            SupplySearch(rules, stock, drops, true).solve(mapOf("out" to 2), 5)
        assertEquals("produce", decide(mapOf("input" to 1)).recipe())
        assertEquals("final", decide(mapOf("part" to 2)).recipe())
        assertEquals("final", decide(mapOf("alternative" to 1, "part" to 1)).recipe())
        assertNull(decide(mapOf("part" to 1)))
        assertEquals("input", decide(emptyMap(), mapOf("input" to 1)).output())
        assertNull(SupplySearch(rules, mapOf("input" to 1), emptyMap(), true)
            .solve(mapOf("out" to 2, "input" to 1), 5))
    }

    @Test fun `a directly feasible recipe wins over a longer production chain`() {
        val rules = listOf(Rule("slow", "out", 1, listOf(listOf("part")), false),
            Rule("part", "part", 1, listOf(listOf("raw")), false),
            Rule("fast", "out", 1, listOf(listOf("raw")), false)).groupBy { it.output() }
        val best = SupplySearch(rules, mapOf("raw" to 1), emptyMap(), true).solve(mapOf("out" to 1), 4)
        assertEquals("fast", best.recipe())
        assertEquals(mapOf("raw" to 1), best.inputs())
    }

    @Test fun `supply cost counts one action per native craft`() {
        val plan = Objective(mapOf("out" to 1), "out", BlockPosDto(12, 1, 2), true, 0, "world")
        val rules = listOf(Rule("make", "out", 1, listOf(listOf("raw")), false)).groupBy { it.output() }
        val choice = SupplySearch(rules, mapOf("raw" to 1), emptyMap(), false).solve(plan.inventory(), 1)
        assertEquals(1, choice.operations())
    }

    @Test fun `independent cyclic rules obey search and action caps`() {
        val rules = listOf(Rule("ab", "b", 1, listOf(listOf("a")), false),
            Rule("ba", "a", 1, listOf(listOf("b")), false),
            Rule("bc", "c", 1, listOf(listOf("b")), true)).groupBy { it.output() }
        fun solve(have: Int, table: Boolean, n: Int) = SupplySearch(rules, mapOf("a" to have), emptyMap(), table)
            .solve(mapOf("c" to 1), n)
        assertNull(solve(0, true, 32))
        assertNull(solve(1, true, 1))
        assertNull(solve(1, false, 2))
        assertEquals("ab", solve(1, true, 2).recipe())
    }

    @Test fun `timing separates rolling percentiles from lifetime peaks and strict overruns`() {
        val timing = MainThreadTimings.Window()
        timing.add(250_000_000, 7)
        timing.add(100_000_000, 8)
        repeat(2048) { timing.add(1_000_000, 10L + it) }
        val data = timing.snapshot()
        assertEquals(7L, data["peak_tick"])
        assertEquals(250.0, data["peak_ms"])
        assertEquals(1.0, data["p999_ms"])
        assertEquals(2L, data["over_50"])
        assertEquals(250.0, data["excess_50_ms"])
        assertEquals(2L, data["longest_over_50"])
        assertEquals(1L, data["over_100"])
        assertEquals(1L, data["over_200"])
    }
}
