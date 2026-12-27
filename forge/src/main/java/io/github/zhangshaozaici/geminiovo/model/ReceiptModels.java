package io.github.zhangshaozaici.geminiovo.model;

import javax.annotation.Nullable;
import java.util.List;
import java.util.Map;

/**
 * Shared immutable Java value models for cross-language Java <-> Kotlin planning,
 * synchronous receipt reporting, and MCP contract serialization.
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
        SERVER_DIRECT("server_direct"),
        NONE("none");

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

        public String settlementEvent() {
            if (!isSettled()) throw new IllegalStateException("Job has not settled: " + wire);
            return "plan_" + wire;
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
        DIRECTION_CHANGED("direction_changed"),
        AMBIGUOUS_SLOT("ambiguous_slot"),
        RECIPE_UNAVAILABLE("recipe_unavailable"),
        DANGER_RETREAT("danger_retreat");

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
        String wakeOn,
        String fromStepRef,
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
        String onFail,
        @Nullable Boolean allowPlace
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
                null, null, null, null, null, null, null, null,
                null, null,
                null, null, null, null, null, null, null, null,
                null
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
            String wakeOn,
            String fromStepRef,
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
            this(
                id, type, targetPos, range, sprint, direction, itemId, count,
                allowPartial, maxWaitTicks, ticks, text, replyTo, condition,
                thenSteps, elseSteps, bodySteps, maxIterations, rawExtras,
                slotIndex, button, clickType, expectedMenuGen, face, hotbarSlot,
                hand, itemTag, shortagePolicy, sourceRestricted, confirmAmbiguous, dimensionId,
                recipeId, fuelItemId, entityUuid, entityType, useTicks,
                wakeOn, fromStepRef, allowClear,
                menuOrigin, selfViewId,
                radius, blockIds, order, maxBlocks, autoApproach, autoEquip, skipIfAir, onFail,
                null
            );
        }

        public boolean leftClickBlock() {
            return "use_block".equals(type) && "left".equals(rawExtras.get("button"));
        }

        /** Operation receipts distinguish a tap from a right click even though the plan action is shared. */
        public String blockInputKind() {
            return leftClickBlock() ? "left_click_block" : type;
        }

        public boolean ensureBlock() {
            return Boolean.TRUE.equals(rawExtras.get("ensure"))
                && ("place_block".equals(type) || "break_block".equals(type));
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
        String detail,
        @Nullable BlockPosDto changedCell
    ) {
        public OperationReceiptView(String opId, String stepId, String kind, String itemId,
            int requestedCount, int takenCount, int putCount, int droppedCount, int deliveredCount,
            int pendingUnknownCount, int deficitCount, EffectsState effects, EvidenceSource evidenceSource,
            boolean lateEvidenceApplied, long issuedAtTick, long settledAtTick, String detail) {
            this(opId, stepId, kind, itemId, requestedCount, takenCount, putCount, droppedCount,
                deliveredCount, pendingUnknownCount, deficitCount, effects, evidenceSource, lateEvidenceApplied,
                issuedAtTick, settledAtTick, detail, null);
        }
    }

    /** Last supply decision. A negative cursor count means unknown or inapplicable.
     * Returning the cursor on close never increases the original transfer quantity. */
    public record SupplyProgress(String stepId, String kind, String item, int target, int confirmed,
                                 String state, String concreteItem, int cursorCount, int returnedToInventory) {
        public SupplyProgress(String stepId, String kind, String item, int target, int confirmed,
                              String state, String concreteItem, int cursorCount) {
            this(stepId, kind, item, target, confirmed, state, concreteItem, cursorCount, 0);
        }

        public SupplyProgress(String stepId, String kind, String item, int target, int confirmed,
                              String state, String concreteItem) {
            this(stepId, kind, item, target, confirmed, state, concreteItem, -1, 0);
        }

        public SupplyProgress(String stepId, String kind, String item, int target, int confirmed, String state) {
            this(stepId, kind, item, target, confirmed, state, "");
        }

        public static final String MOVING = "moving";
        private static final String INTERRUPTED = "interrupted";
        private static final String CURSOR_PENDING = "cursor_pending";

        public static String interruptionState(boolean issued, int delta, int cursor) {
            if (cursor > 0 && (!issued || delta > 0)) return CURSOR_PENDING;
            return issued ? "unconfirmed" : INTERRUPTED;
        }

        public boolean needsMenuInspection() {
            return CURSOR_PENDING.equals(state) || INTERRUPTED.equals(state);
        }

        public SupplyProgress interrupted() {
            return new SupplyProgress(stepId, kind, item, target, confirmed,
                interruptionState(false, 0, cursorCount), concreteItem, cursorCount, returnedToInventory);
        }

        public SupplyProgress cursorReturned(int count) {
            return new SupplyProgress(stepId, kind, item, target, confirmed, INTERRUPTED, concreteItem, 0, count);
        }

        public int remaining() { return Math.max(0, target - confirmed); }
    }

    public record JobReceiptView(
        EffectsState effects,
        EvidenceSource evidenceSource,
        int takenCount,
        int putCount,
        int droppedCount,
        int deliveredCount,
        int pendingUnknownCount,
        int deficitCount,
        List<OperationReceiptView> operations,
        @Nullable SupplyProgress supply
    ) {
        public JobReceiptView(EffectsState effects, EvidenceSource evidenceSource, int takenCount, int putCount,
                              int droppedCount, int deliveredCount, int pendingUnknownCount, int deficitCount,
                              List<OperationReceiptView> operations) {
            this(effects, evidenceSource, takenCount, putCount, droppedCount, deliveredCount, pendingUnknownCount,
                deficitCount, operations, null);
        }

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

        public boolean hasUnresolvedEffects() {
            return effects == EffectsState.UNKNOWN || pendingUnknownCount > 0;
        }

        public static JobReceiptView empty() {
            return new JobReceiptView(
                EffectsState.NONE,
                EvidenceSource.NONE,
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
