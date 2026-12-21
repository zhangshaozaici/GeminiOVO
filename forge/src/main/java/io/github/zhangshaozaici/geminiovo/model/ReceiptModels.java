package io.github.zhangshaozaici.geminiovo.model;

import javax.annotation.Nullable;
import java.util.List;
import java.util.Map;

/**
 * Shared immutable Java value models for cross-language Java <-> Kotlin planning,
 * evidence accounting, and MCP contract serialization. Single source of truth for
 * all status, pause reason, receipt, and step specifications.
 */
public final class ReceiptModels {
    private ReceiptModels() {}

    public enum EffectsState {
        CONFIRMED("confirmed"),
        UNKNOWN("unknown"),
        NONE("none");

        private final String wire;
        EffectsState(String wire) { this.wire = wire; }
        public String wire() { return wire; }
    }

    public enum EvidenceSource {
        SERVER_INBOUND_PACKET("server_inbound_packet"),
        MISSING("missing"),
        AMBIGUOUS("ambiguous");

        private final String wire;
        EvidenceSource(String wire) { this.wire = wire; }
        public String wire() { return wire; }
    }

    public enum JobStatus {
        QUEUED("queued"),
        RUNNING("running"),
        WAITING("waiting"),
        PAUSED("paused"),
        BLOCKED("blocked"),
        STOPPED("stopped"),
        COMPLETED("completed"),
        FAILED("failed"),
        INVALIDATED("invalidated");

        private final String wire;
        JobStatus(String wire) { this.wire = wire; }
        public String wire() { return wire; }

        public boolean isTerminal() {
            return this == COMPLETED || this == FAILED || this == STOPPED || this == INVALIDATED;
        }

        public boolean isSettled() {
            return isTerminal() || this == BLOCKED || this == PAUSED;
        }
    }

    public enum PauseReason {
        UNKNOWN_EFFECTS("unknown_effects"),
        PROTECTION_DENIED("protection_denied"),
        INSUFFICIENT_STOCK("insufficient_stock"),
        PATH_BLOCKED("path_blocked"),
        OWNER_STOPPED("owner_stopped"),
        BUDGET_EXHAUSTED("budget_exhausted"),
        DELIVERY_UNCONFIRMED("delivery_unconfirmed"),
        WORLD_INTERRUPTED("world_interrupted"),
        AMBIGUOUS_SLOT("ambiguous_slot"),
        RECIPE_UNAVAILABLE("recipe_unavailable"),
        DANGER_RETREAT("danger_retreat"),
        PROPOSAL_REQUIRED("proposal_required");

        private final String wire;
        PauseReason(String wire) { this.wire = wire; }
        public String wire() { return wire; }
    }

    public record PlanBudgetDto(
        int maxSteps,
        int maxTicks,
        int maxLoops,
        int breakBudget,
        int placeBudget
    ) {
        public static PlanBudgetDto defaults() {
            return new PlanBudgetDto(64, 2400, 10, 0, 0);
        }

        @Nullable
        public String validateForComposite(boolean hasCompositeSteps) {
            if (!hasCompositeSteps) {
                return null;
            }
            if (maxSteps <= 0) {
                return "Composite plan budget requires max_steps > 0";
            }
            if (maxTicks <= 0) {
                return "Composite plan budget requires max_ticks > 0";
            }
            if (breakBudget < 0) {
                return "Composite plan budget requires break_budget >= 0";
            }
            if (placeBudget < 0) {
                return "Composite plan budget requires place_budget >= 0";
            }
            return null;
        }
    }

    public record PlanStepDto(
        String id,
        String type,
        BlockPosDto targetPos,
        Double range,
        Boolean sprint,
        String direction,
        String itemId,
        Integer count,
        Boolean allowPartial,
        Integer maxWaitTicks,
        Integer ticks,
        String text,
        Long replyTo,
        String condition,
        List<PlanStepDto> thenSteps,
        List<PlanStepDto> elseSteps,
        List<PlanStepDto> bodySteps,
        Integer maxIterations,
        Map<String, Object> rawExtras,
        Integer slotIndex,
        Integer button,
        String clickType,
        Long expectedMenuGen,
        String face,
        Integer hotbarSlot,
        String hand,
        String itemTag,
        String shortagePolicy,
        Boolean sourceRestricted,
        Boolean confirmAmbiguous,
        String dimensionId,
        String recipeId,
        String fuelItemId,
        String entityUuid,
        String entityType,
        Integer useTicks,
        Boolean allowInterleave,
        String wakeOn,
        String fromStepRef,
        String memoryKey,
        String memorySource,
        String memorySummary,
        String reusableName,
        String proposalId,
        Integer detourBudgetTicks,
        Boolean allowClear,
        String menuOrigin,
        String selfViewId,
        Integer radius,
        List<String> blockIds,
        String order,
        Integer maxBlocks,
        Boolean autoApproach,
        Boolean autoEquip,
        Boolean skipIfAir,
        String onFail
    ) {
        public PlanStepDto(
            String id,
            String type,
            BlockPosDto targetPos,
            Double range,
            Boolean sprint,
            String direction,
            String itemId,
            Integer count,
            Boolean allowPartial,
            Integer maxWaitTicks,
            Integer ticks,
            String text,
            Long replyTo,
            String condition,
            List<PlanStepDto> thenSteps,
            List<PlanStepDto> elseSteps,
            List<PlanStepDto> bodySteps,
            Integer maxIterations,
            Map<String, Object> rawExtras
        ) {
            this(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras,
                null, null, null, null, null, null, null, null, null, null, null, null,
                null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
                null, null,
                null, null, null, null, null, null, null, null
            );
        }

        public PlanStepDto(
            String id,
            String type,
            BlockPosDto targetPos,
            Double range,
            Boolean sprint,
            String direction,
            String itemId,
            Integer count,
            Boolean allowPartial,
            Integer maxWaitTicks,
            Integer ticks,
            String text,
            Long replyTo,
            String condition,
            List<PlanStepDto> thenSteps,
            List<PlanStepDto> elseSteps,
            List<PlanStepDto> bodySteps,
            Integer maxIterations,
            Map<String, Object> rawExtras,
            Integer slotIndex,
            Integer button,
            String clickType,
            Long expectedMenuGen,
            String face,
            Integer hotbarSlot,
            String hand,
            String itemTag,
            String shortagePolicy,
            Boolean sourceRestricted,
            Boolean confirmAmbiguous,
            String dimensionId
        ) {
            this(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras,
                slotIndex, button, clickType, expectedMenuGen, face, hotbarSlot,
                hand, itemTag, shortagePolicy, sourceRestricted, confirmAmbiguous, dimensionId,
                null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
                null, null,
                null, null, null, null, null, null, null, null
            );
        }

        public PlanStepDto(
            String id,
            String type,
            BlockPosDto targetPos,
            Double range,
            Boolean sprint,
            String direction,
            String itemId,
            Integer count,
            Boolean allowPartial,
            Integer maxWaitTicks,
            Integer ticks,
            String text,
            Long replyTo,
            String condition,
            List<PlanStepDto> thenSteps,
            List<PlanStepDto> elseSteps,
            List<PlanStepDto> bodySteps,
            Integer maxIterations,
            Map<String, Object> rawExtras,
            Integer slotIndex,
            Integer button,
            String clickType,
            Long expectedMenuGen,
            String face,
            Integer hotbarSlot,
            String hand,
            String itemTag,
            String shortagePolicy,
            Boolean sourceRestricted,
            Boolean confirmAmbiguous,
            String dimensionId,
            String recipeId,
            String fuelItemId,
            String entityUuid,
            String entityType,
            Integer useTicks,
            Boolean allowInterleave,
            String wakeOn,
            String fromStepRef,
            String memoryKey,
            String memorySource,
            String memorySummary,
            String reusableName,
            String proposalId,
            Integer detourBudgetTicks,
            Boolean allowClear
        ) {
            this(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras,
                slotIndex, button, clickType, expectedMenuGen, face, hotbarSlot,
                hand, itemTag, shortagePolicy, sourceRestricted, confirmAmbiguous, dimensionId,
                recipeId, fuelItemId, entityUuid, entityType, useTicks, allowInterleave,
                wakeOn, fromStepRef, memoryKey, memorySource, memorySummary,
                reusableName, proposalId, detourBudgetTicks, allowClear,
                null, null,
                null, null, null, null, null, null, null, null
            );
        }

        public PlanStepDto(
            String id,
            String type,
            BlockPosDto targetPos,
            Double range,
            Boolean sprint,
            String direction,
            String itemId,
            Integer count,
            Boolean allowPartial,
            Integer maxWaitTicks,
            Integer ticks,
            String text,
            Long replyTo,
            String condition,
            List<PlanStepDto> thenSteps,
            List<PlanStepDto> elseSteps,
            List<PlanStepDto> bodySteps,
            Integer maxIterations,
            Map<String, Object> rawExtras,
            Integer slotIndex,
            Integer button,
            String clickType,
            Long expectedMenuGen,
            String face,
            Integer hotbarSlot,
            String hand,
            String itemTag,
            String shortagePolicy,
            Boolean sourceRestricted,
            Boolean confirmAmbiguous,
            String dimensionId,
            String recipeId,
            String fuelItemId,
            String entityUuid,
            String entityType,
            Integer useTicks,
            Boolean allowInterleave,
            String wakeOn,
            String fromStepRef,
            String memoryKey,
            String memorySource,
            String memorySummary,
            String reusableName,
            String proposalId,
            Integer detourBudgetTicks,
            Boolean allowClear,
            String menuOrigin,
            String selfViewId
        ) {
            this(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras,
                slotIndex, button, clickType, expectedMenuGen, face, hotbarSlot,
                hand, itemTag, shortagePolicy, sourceRestricted, confirmAmbiguous, dimensionId,
                recipeId, fuelItemId, entityUuid, entityType, useTicks, allowInterleave,
                wakeOn, fromStepRef, memoryKey, memorySource, memorySummary,
                reusableName, proposalId, detourBudgetTicks, allowClear,
                menuOrigin, selfViewId,
                null, null, null, null, null, null, null, null
            );
        }

        public PlanStepDto {
            thenSteps = thenSteps == null ? List.of() : List.copyOf(thenSteps);
            elseSteps = elseSteps == null ? List.of() : List.copyOf(elseSteps);
            bodySteps = bodySteps == null ? List.of() : List.copyOf(bodySteps);
            rawExtras = rawExtras == null ? Map.of() : Map.copyOf(rawExtras);
            blockIds = blockIds == null ? List.of() : List.copyOf(blockIds);
        }
    }

    public record OperationReceiptView(
        String opId,
        String stepId,
        String kind,
        String itemId,
        int requestedCount,
        int takenCount,
        int putCount,
        int droppedCount,
        int deliveredCount,
        int pendingUnknownCount,
        int deficitCount,
        EffectsState effects,
        EvidenceSource evidenceSource,
        boolean lateEvidenceApplied,
        long issuedAtTick,
        long settledAtTick,
        String detail
    ) {}

    public record JobReceiptView(
        EffectsState effects,
        EvidenceSource evidenceSource,
        int takenCount,
        int putCount,
        int droppedCount,
        int deliveredCount,
        int pendingUnknownCount,
        int deficitCount,
        List<OperationReceiptView> operations
    ) {
        public JobReceiptView(
            EffectsState effects,
            EvidenceSource evidenceSource,
            int takenCount,
            int droppedCount,
            int deliveredCount,
            int pendingUnknownCount,
            int deficitCount,
            List<OperationReceiptView> operations
        ) {
            this(effects, evidenceSource, takenCount, 0, droppedCount, deliveredCount, pendingUnknownCount, deficitCount, operations);
        }

        public JobReceiptView {
            operations = operations == null ? List.of() : List.copyOf(operations);
        }

        public static JobReceiptView empty() {
            return new JobReceiptView(
                EffectsState.NONE,
                EvidenceSource.SERVER_INBOUND_PACKET,
                0, 0, 0, 0, 0, 0,
                List.of()
            );
        }
    }

    public record DecisionTraceView(
        String engineLanguage,
        int kotlinDecisionCount,
        String lastRule,
        List<String> recentDecisions
    ) {
        public DecisionTraceView {
            recentDecisions = recentDecisions == null ? List.of() : List.copyOf(recentDecisions);
        }
    }

    public record TaskMetricsView(
        int modelWakeups,
        int mcpRoundtrips,
        long taskDurationMs,
        String tokenInput,
        String tokenOutput
    ) {}

    public record GameMetricsView(
        double tickMedianMs,
        double tickP95Ms,
        double maxMainThreadStallMs,
        double stopLatencyMs,
        double memoryUsedMb,
        int loadedChunksCount
    ) {}
}
