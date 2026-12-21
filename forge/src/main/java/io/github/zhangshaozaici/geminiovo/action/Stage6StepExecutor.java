package io.github.zhangshaozaici.geminiovo.action;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import io.github.zhangshaozaici.geminiovo.control.ActionControl;
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor;
import io.github.zhangshaozaici.geminiovo.memory.ForgetResult;
import io.github.zhangshaozaici.geminiovo.memory.MemorySource;
import io.github.zhangshaozaici.geminiovo.memory.ReusableStepTemplate;
import io.github.zhangshaozaici.geminiovo.memory.ReusableSteps;
import io.github.zhangshaozaici.geminiovo.memory.SharedMemories;
import io.github.zhangshaozaici.geminiovo.memory.SharedMemoryEntry;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import net.minecraft.server.level.ServerPlayer;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Executes Stage 6 non-world step types (save_memory, forget_memory, save_reusable_step,
 * propose_opportunistic) outside ServerRuntime so runtime/MCP stays free of action switches.
 */
public final class Stage6StepExecutor {

    private final String worldId;
    private final OwnerRegistry ownerRegistry;
    private final SharedMemories sharedMemories;
    private final ReusableSteps reusableSteps;
    private final ActionControl actionControl;
    private final EventCursor eventCursor;
    private final Runnable persistDurableState;

    public Stage6StepExecutor(
        String worldId,
        OwnerRegistry ownerRegistry,
        SharedMemories sharedMemories,
        ReusableSteps reusableSteps,
        ActionControl actionControl,
        EventCursor eventCursor,
        Runnable persistDurableState
    ) {
        this.worldId = worldId;
        this.ownerRegistry = ownerRegistry;
        this.sharedMemories = sharedMemories;
        this.reusableSteps = reusableSteps;
        this.actionControl = actionControl;
        this.eventCursor = eventCursor;
        this.persistDurableState = persistDurableState;
    }

    public ActionExecutor.TickOutcome execute(
        String jobId,
        PlanStepDto step,
        @Nullable ServerPlayer boundOwner,
        long currentTick
    ) {
        String ownerUuidStr = ownerRegistry.getOwnerUuid() != null ? ownerRegistry.getOwnerUuid().toString() : null;
        return switch (step.type()) {
            case "save_memory" -> executeSaveMemory(ownerUuidStr, step, currentTick);
            case "forget_memory" -> executeForgetMemory(ownerUuidStr, step);
            case "save_reusable_step" -> executeSaveReusableStep(step, currentTick);
            case "propose_opportunistic" -> executeProposeOpportunistic(jobId, ownerUuidStr, step, currentTick);
            default -> new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "Unhandled Stage 6 step: " + step.type());
        };
    }

    private ActionExecutor.TickOutcome executeSaveMemory(@Nullable String ownerUuidStr, PlanStepDto step, long currentTick) {
        if (ownerUuidStr == null) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "No bound owner for save_memory");
        }
        String key = (step.memoryKey() != null && !step.memoryKey().isBlank()) ? step.memoryKey().trim() : step.id();
        String summary = (step.memorySummary() != null && !step.memorySummary().isBlank())
            ? step.memorySummary().trim() : (step.text() != null ? step.text().trim() : "");
        if (summary.isEmpty()) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "save_memory requires memory_summary or text");
        }
        MemorySource src;
        try {
            src = step.memorySource() != null && !step.memorySource().isBlank()
                ? MemorySource.fromWire(step.memorySource())
                : MemorySource.OWNER_TOLD;
        } catch (IllegalArgumentException e) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, e.getMessage());
        }
        sharedMemories.save(new SharedMemoryEntry(
            key, worldId, ownerUuidStr, src, true, currentTick, SharedMemories.NEVER_RECALLED_TICK,
            AccessPolicy.normalizeDimension(step.dimensionId()), step.targetPos(), summary, List.of()
        ));
        persistDurableState.run();
        return new ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "Saved shared memory '" + key + "'");
    }

    private ActionExecutor.TickOutcome executeForgetMemory(@Nullable String ownerUuidStr, PlanStepDto step) {
        if (ownerUuidStr == null) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "No bound owner for forget_memory");
        }
        String query = (step.memoryKey() != null && !step.memoryKey().isBlank()) ? step.memoryKey().trim()
            : (step.text() != null ? step.text().trim() : "");
        ForgetResult res = sharedMemories.forget(worldId, ownerUuidStr, query);
        if (res instanceof ForgetResult.Deleted del) {
            persistDurableState.run();
            return new ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "Forgot memory '" + del.getEntry().getId() + "'");
        } else if (res instanceof ForgetResult.Ambiguous amb) {
            String ids = amb.getCandidates().stream().map(SharedMemoryEntry::getId).reduce((a, b) -> a + "," + b).orElse("");
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "Ambiguous forget query; candidates=" + ids);
        }
        return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "Memory not found for '" + query + "'");
    }

    private ActionExecutor.TickOutcome executeSaveReusableStep(PlanStepDto step, long currentTick) {
        String name = (step.reusableName() != null && !step.reusableName().isBlank()) ? step.reusableName().trim() : step.id();
        String rawJson = (step.text() != null && !step.text().isBlank())
            ? step.text().trim()
            : serializeStepsJson(step.bodySteps());
        if (rawJson.isEmpty() || "[]".equals(rawJson)) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "save_reusable_step requires non-empty body_steps or JSON steps");
        }
        try {
            List<String> reqRecipes = new ArrayList<>();
            List<String> reqMods = new ArrayList<>();
            if (step.recipeId() != null && !step.recipeId().isBlank()) {
                reqRecipes.add(step.recipeId().trim());
            }
            JsonElement parsedEnv = JsonParser.parseString(rawJson);
            if (parsedEnv.isJsonObject()) {
                JsonObject envObj = parsedEnv.getAsJsonObject();
                if (envObj.has("required_recipe_ids") && envObj.get("required_recipe_ids").isJsonArray()) {
                    for (JsonElement rEl : envObj.getAsJsonArray("required_recipe_ids")) {
                        if (rEl.isJsonPrimitive() && rEl.getAsJsonPrimitive().isString()) {
                            reqRecipes.add(rEl.getAsString());
                        }
                    }
                }
                if (envObj.has("required_mod_ids") && envObj.get("required_mod_ids").isJsonArray()) {
                    for (JsonElement mEl : envObj.getAsJsonArray("required_mod_ids")) {
                        if (mEl.isJsonPrimitive() && mEl.getAsJsonPrimitive().isString()) {
                            reqMods.add(mEl.getAsString());
                        }
                    }
                }
            }
            CompanionStore.ReusableStepRecord rec = new CompanionStore.ReusableStepRecord(
                name,
                step.memorySummary() != null ? step.memorySummary().trim() : "",
                worldId,
                rawJson,
                reqRecipes,
                reqMods,
                currentTick
            );
            reusableSteps.save(ReusableStepTemplate.fromRecord(rec));
            persistDurableState.run();
            return new ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "Saved reusable step '" + name + "'");
        } catch (IllegalArgumentException | com.google.gson.JsonParseException e) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, e.getMessage());
        }
    }

    private ActionExecutor.TickOutcome executeProposeOpportunistic(
        String jobId,
        @Nullable String ownerUuidStr,
        PlanStepDto step,
        long currentTick
    ) {
        if (ownerUuidStr == null) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "No bound owner for propose_opportunistic");
        }
        String proposalId = (step.proposalId() != null && !step.proposalId().isBlank()) ? step.proposalId().trim() : step.id();
        String journeyId = actionControl.getJourneyIdForJob(jobId);
        if (journeyId == null) journeyId = jobId;
        List<PlanStepDto> detourSteps = !step.bodySteps().isEmpty()
            ? step.bodySteps()
            : (!step.thenSteps().isEmpty()
                ? step.thenSteps()
                : List.of(new PlanStepDto("noop", "say", null, null, null, null, null, null, null, null, null, step.text(), null, null, List.of(), List.of(), List.of(), null, Map.of())));
        var res = actionControl.getOpportunisticCoordinator().propose(
            proposalId,
            ownerUuidStr,
            worldId,
            journeyId,
            step.text() != null ? step.text() : proposalId,
            detourSteps,
            step.targetPos(),
            currentTick,
            step.detourBudgetTicks(),
            step.maxWaitTicks() != null ? step.maxWaitTicks().longValue() : null,
            actionControl.isStopped(),
            actionControl.getStopGeneration()
        );
        if (!res.getOk()) {
            return new ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, res.getCode().name() + ": " + res.getDetail());
        }
        eventCursor.publish("opportunistic_proposed", currentTick, Map.of(
            "proposal_id", proposalId,
            "journey_id", journeyId,
            "summary", step.text() != null ? step.text() : proposalId
        ));
        return new ActionExecutor.TickOutcome(
            StepExecutionStatus.OPPORTUNISTIC_PENDING,
            "Proposal '" + proposalId + "' awaiting bound owner approval"
        );
    }

    static String serializeStepsJson(List<PlanStepDto> steps) {
        return serializeStepsArray(steps).toString();
    }

    private static JsonArray serializeStepsArray(List<PlanStepDto> steps) {
        JsonArray arr = new JsonArray();
        if (steps == null || steps.isEmpty()) return arr;
        for (PlanStepDto s : steps) {
            JsonObject o = new JsonObject();
            o.addProperty("id", s.id());
            o.addProperty("type", s.type());
            if (s.targetPos() != null) {
                JsonObject p = new JsonObject();
                p.addProperty("x", s.targetPos().x());
                p.addProperty("y", s.targetPos().y());
                p.addProperty("z", s.targetPos().z());
                o.add("pos", p);
            }
            if (s.range() != null) o.addProperty("range", s.range());
            if (s.sprint() != null) o.addProperty("sprint", s.sprint());
            if (s.direction() != null) o.addProperty("direction", s.direction());
            if (s.itemId() != null) o.addProperty("item_id", s.itemId());
            if (s.count() != null) o.addProperty("count", s.count());
            if (s.allowPartial() != null) o.addProperty("allow_partial", s.allowPartial());
            if (s.maxWaitTicks() != null) o.addProperty("max_wait_ticks", s.maxWaitTicks());
            if (s.ticks() != null) o.addProperty("ticks", s.ticks());
            if (s.text() != null) o.addProperty("text", s.text());
            if (s.replyTo() != null) o.addProperty("reply_to", s.replyTo());
            if (s.condition() != null) o.addProperty("condition", s.condition());
            if (s.maxIterations() != null) o.addProperty("max_iterations", s.maxIterations());
            // Transient fields (slot_index, expected_menu_gen, entity_uuid, self_view_id) are intentionally omitted.
            if (s.button() != null) o.addProperty("button", s.button());
            if (s.clickType() != null) o.addProperty("click_type", s.clickType());
            if (s.face() != null) o.addProperty("face", s.face());
            if (s.hotbarSlot() != null) o.addProperty("hotbar_slot", s.hotbarSlot());
            if (s.hand() != null) o.addProperty("hand", s.hand());
            if (s.itemTag() != null) o.addProperty("item_tag", s.itemTag());
            if (s.shortagePolicy() != null) o.addProperty("shortage_policy", s.shortagePolicy());
            if (s.sourceRestricted() != null) o.addProperty("source_restricted", s.sourceRestricted());
            if (s.confirmAmbiguous() != null) o.addProperty("confirm_ambiguous", s.confirmAmbiguous());
            if (s.dimensionId() != null) o.addProperty("dimension_id", s.dimensionId());
            if (s.recipeId() != null) o.addProperty("recipe_id", s.recipeId());
            if (s.fuelItemId() != null) o.addProperty("fuel_item_id", s.fuelItemId());
            if (s.entityType() != null) o.addProperty("entity_type", s.entityType());
            if (s.useTicks() != null) o.addProperty("use_ticks", s.useTicks());
            if (s.allowInterleave() != null) o.addProperty("allow_interleave", s.allowInterleave());
            if (s.wakeOn() != null) o.addProperty("wake_on", s.wakeOn());
            if (s.fromStepRef() != null) o.addProperty("from_step_ref", s.fromStepRef());
            if (s.memoryKey() != null) o.addProperty("memory_key", s.memoryKey());
            if (s.memorySource() != null) o.addProperty("memory_source", s.memorySource());
            if (s.memorySummary() != null) o.addProperty("memory_summary", s.memorySummary());
            if (s.reusableName() != null) o.addProperty("reusable_name", s.reusableName());
            if (s.proposalId() != null) o.addProperty("proposal_id", s.proposalId());
            if (s.detourBudgetTicks() != null) o.addProperty("detour_budget_ticks", s.detourBudgetTicks());
            if (s.allowClear() != null) o.addProperty("allow_clear", s.allowClear());
            if (s.menuOrigin() != null) o.addProperty("menu_origin", s.menuOrigin());
            if (s.radius() != null) o.addProperty("radius", s.radius());
            if (s.blockIds() != null && !s.blockIds().isEmpty()) {
                JsonArray blockIds = new JsonArray();
                for (String blockId : s.blockIds()) {
                    blockIds.add(blockId);
                }
                o.add("block_ids", blockIds);
            }
            if (s.order() != null) o.addProperty("order", s.order());
            if (s.maxBlocks() != null) o.addProperty("max_blocks", s.maxBlocks());
            if (s.autoApproach() != null) o.addProperty("auto_approach", s.autoApproach());
            if (s.autoEquip() != null) o.addProperty("auto_equip", s.autoEquip());
            if (s.skipIfAir() != null) o.addProperty("skip_if_air", s.skipIfAir());
            if (s.onFail() != null) o.addProperty("on_fail", s.onFail());
            if (s.thenSteps() != null && !s.thenSteps().isEmpty()) {
                o.add("then_steps", serializeStepsArray(s.thenSteps()));
            }
            if (s.elseSteps() != null && !s.elseSteps().isEmpty()) {
                o.add("else_steps", serializeStepsArray(s.elseSteps()));
            }
            if (s.bodySteps() != null && !s.bodySteps().isEmpty()) {
                o.add("body_steps", serializeStepsArray(s.bodySteps()));
            }
            arr.add(o);
        }
        return arr;
    }
}
