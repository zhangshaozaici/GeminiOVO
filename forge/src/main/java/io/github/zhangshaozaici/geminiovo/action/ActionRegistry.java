package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;
import java.util.function.UnaryOperator;

/**
 * Single source of truth for all 32 GeminiOVO plan step types
 * (12 base + 6 Stage 4-5 + 12 Stage 6 additive + 2 Wave C1 composite/prep).
 * Declares execution metadata, validation rules, default canonicalization, and tool descriptions.
 */
public final class ActionRegistry {

    public static final int MAX_NESTING_DEPTH = 6;
    public static final String DEFINITION_VERSION = "1.1.0";

    private record ActionMetadata(
        List<String> requiredParams,
        List<String> optionalParams,
        Map<String, Object> defaults,
        List<List<String>> mutualExclusions,
        Map<String, Object> example
    ) {
        ActionMetadata(
            List<String> requiredParams,
            Map<String, Object> defaults,
            List<List<String>> mutualExclusions,
            Map<String, Object> example
        ) {
            this(requiredParams, List.of(), defaults, mutualExclusions, example);
        }
    }

    private static final Set<String> VALID_TRANSFER_DIRS = Set.of("take", "put");
    private static final Set<String> VALID_CLICK_TYPES = Set.of(
        "PICKUP", "QUICK_MOVE", "SWAP", "CLONE", "THROW", "QUICK_CRAFT", "PICKUP_ALL"
    );
    private static final Set<String> VALID_MENU_ORIGINS = Set.of("self", "external");
    private static final Set<String> VALID_HANDS = Set.of("main_hand", "off_hand");
    private static final Set<String> VALID_FACES = Set.of("down", "up", "north", "south", "west", "east");
    private static final Set<String> VALID_HARVEST_ORDERS = Set.of("nearest", "bottom_up", "top_down");
    private static final Set<String> VALID_ON_FAIL = Set.of("fail", "skip");
    private static final Set<String> AUTO_APPROACH_ACTIONS = Set.of("break_block", "place_block", "use_block", "harvest_blocks");
    private static final Set<String> AUTO_EQUIP_ACTIONS = Set.of("break_block", "place_block", "harvest_blocks");
    private static final Set<String> SKIP_IF_AIR_ACTIONS = Set.of("break_block", "harvest_blocks");
    private static final Set<String> CONTROL_FLOW_ACTIONS = Set.of("branch", "loop", "wait");

    public record ActionSpec(
        String type,
        String category,
        boolean mutatesContainer,
        boolean mutatesInventory,
        boolean mutatesWorld,
        boolean unsafeToPreempt,
        boolean requiresBreakBudget,
        boolean requiresPlaceBudget,
        Function<PlanStepDto, String> validator,
        UnaryOperator<PlanStepDto> canonicalizer,
        String toolDescription
    ) {
        @Nullable
        public String validate(PlanStepDto step) {
            return validator.apply(step);
        }

        public PlanStepDto canonicalizeDefaults(PlanStepDto step) {
            return canonicalizer.apply(step);
        }

        public boolean mutatesEntity() {
            return "attack_entity".equals(type)
                || "use_entity".equals(type)
                || "mount_entity".equals(type)
                || "dismount".equals(type);
        }

        public boolean mutatesAnyWrite() {
            return mutatesContainer || mutatesInventory || mutatesWorld || mutatesEntity();
        }
    }

    private static final Map<String, ActionSpec> REGISTRY;
    private static final Map<String, ActionMetadata> METADATA;

    static {
        Map<String, ActionSpec> m = new LinkedHashMap<>();

        register(m, new ActionSpec(
            "look_at", "perception", false, false, false, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Rotate companion head toward target block coordinates."
        ));
        register(m, new ActionSpec(
            "move_to", "navigation", false, false, false, false, false, false,
            ActionRegistry::validateMoveTo,
            s -> s.range() == null ? withDefaults(s, 2.2, s.sprint(), s.direction(), s.count(), s.hand(), s.clickType()) : s,
            "Navigate companion to target coordinates within interaction range."
        ));
        register(m, new ActionSpec(
            "follow", "navigation", false, false, false, false, false, false,
            s -> null,
            s -> s.range() == null ? withDefaults(s, 2.5, s.sprint(), s.direction(), s.count(), s.hand(), s.clickType()) : s,
            "Navigate companion toward the currently bound owner."
        ));
        register(m, new ActionSpec(
            "open_container", "container", true, false, false, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Open an allowed container menu at target coordinates."
        ));
        register(m, new ActionSpec(
            "close_container", "container", true, false, false, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Close the currently open container menu."
        ));
        register(m, new ActionSpec(
            "transfer_item", "container", true, true, false, true, false, false,
            ActionRegistry::validateTransferItem,
            s -> withDefaults(
                s,
                s.range(),
                s.sprint(),
                s.direction() == null ? "take" : s.direction().trim().toLowerCase(Locale.ROOT),
                s.count() == null ? 1 : s.count(),
                s.hand(),
                s.clickType()
            ),
            "Take or put items between the open container and companion inventory."
        ));
        register(m, new ActionSpec(
            "drop_item", "inventory", false, true, false, true, false, false,
            ActionRegistry::validateItemAndCount,
            s -> s.count() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), 1, s.hand(), s.clickType()) : s,
            "Drop specified items from companion inventory onto the ground."
        ));
        register(m, new ActionSpec(
            "deliver_to_owner", "inventory", false, true, false, true, false, false,
            ActionRegistry::validateItemAndCount,
            s -> s.count() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), 1, s.hand(), s.clickType()) : s,
            "Move near the bound owner and toss items with pickup attribution."
        ));
        register(m, new ActionSpec(
            "say", "communication", false, false, false, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Broadcast a chat message as the companion."
        ));
        register(m, new ActionSpec(
            "wait", "control", false, false, false, false, false, false,
            ActionRegistry::validateWait,
            s -> s.wakeOn() != null ? withWakeOn(s, s.wakeOn().trim()) : s,
            "Hold execution for a bounded number of server ticks or until wake_on event."
        ));
        register(m, new ActionSpec(
            "branch", "control", false, false, false, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Conditionally expand then_steps or else_steps over confirmed facts."
        ));
        register(m, new ActionSpec(
            "loop", "control", false, false, false, false, false, false,
            ActionRegistry::validateLoop,
            UnaryOperator.identity(),
            "Repeat bounded body_steps up to max_iterations (1..50)."
        ));

        // Stage 4-5 additive actions
        register(m, new ActionSpec(
            "menu_click", "container", true, true, false, true, false, false,
            ActionRegistry::validateMenuClick,
            s -> withMenuClickDefaults(
                s,
                s.clickType() == null ? "PICKUP" : s.clickType().trim().toUpperCase(Locale.ROOT),
                s.menuOrigin() == null ? null : s.menuOrigin().trim().toLowerCase(Locale.ROOT),
                s.selfViewId() == null ? null : s.selfViewId().trim()
            ),
            "Issue a guarded external container click (menu_generation + inbound sync) or safe self-inventory SWAP (menu_origin='self', self_view_id, slot_index 9..35, button 0..8)."
        ));
        register(m, new ActionSpec(
            "break_block", "world", false, false, true, true, true, false,
            s -> (s.targetPos() == null && !refAllowsOmittedPos(s))
                ? "break_block step '" + s.id() + "' requires pos" : null,
            UnaryOperator.identity(),
            "Break an unprotected block at target coordinates using break_budget."
        ));
        register(m, new ActionSpec(
            "place_block", "world", false, true, true, true, false, true,
            ActionRegistry::validatePlaceBlock,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Place a block from companion inventory onto an unprotected face using place_budget."
        ));
        register(m, new ActionSpec(
            "use_block", "world", false, false, true, true, false, false,
            ActionRegistry::validateUseBlock,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Right-click / interact with an unprotected block at target coordinates."
        ));
        register(m, new ActionSpec(
            "select_hotbar", "inventory", false, true, false, false, false, false,
            ActionRegistry::validateSelectHotbar,
            UnaryOperator.identity(),
            "Select companion active hotbar slot (0..8)."
        ));
        register(m, new ActionSpec(
            "use_item", "inventory", false, true, true, true, false, false,
            ActionRegistry::validateUseItem,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Use the item currently held in the specified hand."
        ));

        // Stage 6 additive actions (crafting, survival, entities, sleep, vehicles, memory, opportunistic)
        register(m, new ActionSpec(
            "craft", "crafting", false, true, false, true, false, false,
            ActionRegistry::validateCraftOrSmelt,
            s -> s.count() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), 1, s.hand(), s.clickType()) : s,
            "Craft a recipe by recipe_id or output item_id/item_tag using accessible 2x2 or crafting table."
        ));
        register(m, new ActionSpec(
            "smelt", "crafting", true, true, false, true, false, false,
            ActionRegistry::validateCraftOrSmelt,
            s -> s.count() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), 1, s.hand(), s.clickType()) : s,
            "Load and smelt a recipe in a nearby accessible furnace/blast_furnace/smoker."
        ));
        register(m, new ActionSpec(
            "eat", "survival", false, true, false, true, false, false,
            ActionRegistry::validateEat,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Consume an edible item from companion inventory to restore food."
        ));
        register(m, new ActionSpec(
            "attack_entity", "combat", false, false, true, true, false, false,
            ActionRegistry::validateEntityTarget,
            s -> s.range() == null ? withDefaults(s, 3.0, s.sprint(), s.direction(), s.count(), s.hand(), s.clickType()) : s,
            "Attack an explicitly targeted entity by entity_uuid or entity_type."
        ));
        register(m, new ActionSpec(
            "use_entity", "world", false, false, true, true, false, false,
            ActionRegistry::validateUseEntity,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Interact with a targeted entity by entity_uuid or entity_type."
        ));
        register(m, new ActionSpec(
            "sleep", "survival", false, false, true, false, false, false,
            s -> s.maxWaitTicks() != null && s.maxWaitTicks() < 0
                ? "sleep step '" + s.id() + "' max_wait_ticks must be non-negative" : null,
            UnaryOperator.identity(),
            "Sleep in an accessible bed when allowed by game rules."
        ));
        register(m, new ActionSpec(
            "mount_entity", "vehicle", false, false, true, false, false, false,
            ActionRegistry::validateEntityTarget,
            UnaryOperator.identity(),
            "Mount a targeted rideable entity by entity_uuid or entity_type."
        ));
        register(m, new ActionSpec(
            "dismount", "vehicle", false, false, true, false, false, false,
            s -> null,
            UnaryOperator.identity(),
            "Dismount from the currently ridden entity."
        ));
        register(m, new ActionSpec(
            "save_memory", "memory", false, false, false, false, false, false,
            ActionRegistry::validateSaveMemory,
            UnaryOperator.identity(),
            "Persist a structured shared-memory entry bound to world and owner."
        ));
        register(m, new ActionSpec(
            "forget_memory", "memory", false, false, false, false, false, false,
            ActionRegistry::validateForgetMemory,
            UnaryOperator.identity(),
            "Delete a shared-memory entry by memory_key."
        ));
        register(m, new ActionSpec(
            "save_reusable_step", "memory", false, false, false, false, false, false,
            ActionRegistry::validateSaveReusableStep,
            UnaryOperator.identity(),
            "Save validated body_steps as a named reusable template."
        ));
        register(m, new ActionSpec(
            "propose_opportunistic", "control", false, false, false, false, false, false,
            ActionRegistry::validateProposeOpportunistic,
            UnaryOperator.identity(),
            "Propose a bounded opportunistic detour requiring explicit approval."
        ));

        // Wave C1 composite and prep actions
        register(m, new ActionSpec(
            "harvest_blocks", "world", false, false, true, true, true, false,
            ActionRegistry::validateHarvestBlocks,
            ActionRegistry::canonicalizeHarvestBlocks,
            "Harvest exact matching blocks within radius 1..8 of target pos (origin) up to max_blocks (1..64) using break_budget."
        ));
        register(m, new ActionSpec(
            "equip_item", "inventory", false, true, false, true, false, false,
            ActionRegistry::validateEquipItem,
            ActionRegistry::canonicalizeEquipItem,
            "Equip an exact item_id into the active or specified hotbar_slot (0..8) via hotbar selection or guarded self SWAP."
        ));

        REGISTRY = Collections.unmodifiableMap(m);
        METADATA = buildMetadata();
    }

    private static Map<String, ActionMetadata> buildMetadata() {
        Map<String, ActionMetadata> md = new LinkedHashMap<>();
        Map<String, Object> pos = Map.of("x", 2, "y", 64, "z", 0);
        List<Map<String, Object>> waitBody = List.of(Map.of("id", "w1", "type", "wait", "ticks", 1));

        md.put("look_at", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "l1", "type", "look_at", "pos", pos)));
        md.put("move_to", new ActionMetadata(List.of(), Map.of("range", 2.2), List.of(),
            Map.of("id", "m1", "type", "move_to", "pos", pos)));
        md.put("follow", new ActionMetadata(List.of(), Map.of("range", 2.5), List.of(),
            Map.of("id", "f1", "type", "follow", "range", 2.5)));
        md.put("open_container", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "o1", "type", "open_container", "pos", pos)));
        md.put("close_container", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "c1", "type", "close_container")));
        md.put("transfer_item", new ActionMetadata(List.of("item_id|item_tag"), Map.of("direction", "take", "count", 1), List.of(),
            Map.of("id", "t1", "type", "transfer_item", "direction", "take", "item_id", "minecraft:oak_log", "count", 4)));
        md.put("drop_item", new ActionMetadata(List.of("item_id|item_tag"), Map.of("count", 1), List.of(),
            Map.of("id", "d1", "type", "drop_item", "item_id", "minecraft:cobblestone", "count", 1)));
        md.put("deliver_to_owner", new ActionMetadata(List.of("item_id|item_tag"), Map.of("count", 1), List.of(),
            Map.of("id", "dl1", "type", "deliver_to_owner", "item_id", "minecraft:oak_log", "count", 1)));
        md.put("say", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "s1", "type", "say", "text", "done")));
        md.put("wait", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "w1", "type", "wait", "ticks", 10)));
        md.put("branch", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "b1", "type", "branch", "condition", "has_item:minecraft:oak_log", "then_steps", List.of(Map.of("id", "s1", "type", "say", "text", "ok")))));
        md.put("loop", new ActionMetadata(List.of("body_steps"), Map.of("max_iterations", 1), List.of(),
            Map.of("id", "lp1", "type", "loop", "max_iterations", 2, "body_steps", waitBody)));
        md.put("menu_click", new ActionMetadata(
            List.of("slot_index"),
            List.of("menu_origin", "self_view_id", "button", "click_type", "expected_menu_gen", "confirm_ambiguous"),
            Map.of("click_type", "PICKUP"),
            List.of(),
            Map.of("id", "mc1", "type", "menu_click", "slot_index", 0, "button", 0, "click_type", "PICKUP", "expected_menu_gen", 1)
        ));
        md.put("break_block", new ActionMetadata(
            List.of("pos"),
            List.of("auto_approach", "auto_equip", "skip_if_air", "on_fail"),
            Map.of("auto_approach", false, "auto_equip", false, "skip_if_air", false, "on_fail", "fail"),
            List.of(),
            Map.of("id", "bb1", "type", "break_block", "pos", pos)
        ));
        md.put("place_block", new ActionMetadata(
            List.of("pos"),
            List.of("face", "hand", "auto_approach", "auto_equip", "on_fail"),
            Map.of("hand", "main_hand", "auto_approach", false, "auto_equip", false, "on_fail", "fail"),
            List.of(),
            Map.of("id", "pb1", "type", "place_block", "pos", pos, "face", "up", "hand", "main_hand")
        ));
        md.put("use_block", new ActionMetadata(
            List.of("pos"),
            List.of("face", "hand", "auto_approach", "on_fail"),
            Map.of("hand", "main_hand", "auto_approach", false, "on_fail", "fail"),
            List.of(),
            Map.of("id", "ub1", "type", "use_block", "pos", pos, "face", "north", "hand", "main_hand")
        ));
        md.put("select_hotbar", new ActionMetadata(List.of("hotbar_slot"), Map.of(), List.of(),
            Map.of("id", "sh1", "type", "select_hotbar", "hotbar_slot", 0)));
        md.put("use_item", new ActionMetadata(List.of(), Map.of("hand", "main_hand"), List.of(),
            Map.of("id", "ui1", "type", "use_item", "hand", "main_hand")));
        md.put("craft", new ActionMetadata(List.of("recipe_id|item_id|item_tag"), Map.of("count", 1), List.of(),
            Map.of("id", "cr1", "type", "craft", "item_id", "minecraft:oak_planks", "count", 4)));
        md.put("smelt", new ActionMetadata(List.of("recipe_id|item_id|item_tag"), Map.of("count", 1), List.of(),
            Map.of("id", "sm1", "type", "smelt", "item_id", "minecraft:iron_ingot", "count", 1)));
        md.put("eat", new ActionMetadata(List.of(), Map.of("hand", "main_hand"), List.of(),
            Map.of("id", "ea1", "type", "eat", "hand", "main_hand")));
        md.put("attack_entity", new ActionMetadata(List.of("entity_uuid|entity_type"), Map.of("range", 3.0), List.of(),
            Map.of("id", "ae1", "type", "attack_entity", "entity_type", "minecraft:zombie", "range", 3.0)));
        md.put("use_entity", new ActionMetadata(List.of("entity_uuid|entity_type"), Map.of("hand", "main_hand"), List.of(),
            Map.of("id", "ue1", "type", "use_entity", "entity_type", "minecraft:villager", "hand", "main_hand")));
        md.put("sleep", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "sl1", "type", "sleep", "pos", pos)));
        md.put("mount_entity", new ActionMetadata(List.of("entity_uuid|entity_type"), Map.of(), List.of(),
            Map.of("id", "me1", "type", "mount_entity", "entity_type", "minecraft:boat")));
        md.put("dismount", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "dm1", "type", "dismount")));
        md.put("save_memory", new ActionMetadata(List.of("memory_key", "memory_summary"), Map.of(), List.of(),
            Map.of("id", "sv1", "type", "save_memory", "memory_key", "home", "memory_summary", "base at spawn")));
        md.put("forget_memory", new ActionMetadata(List.of("memory_key"), Map.of(), List.of(),
            Map.of("id", "fg1", "type", "forget_memory", "memory_key", "home")));
        md.put("save_reusable_step", new ActionMetadata(List.of("reusable_name", "body_steps"), Map.of(), List.of(),
            Map.of("id", "sr1", "type", "save_reusable_step", "reusable_name", "ping", "body_steps", waitBody)));
        md.put("propose_opportunistic", new ActionMetadata(List.of("proposal_id", "body_steps"), Map.of(), List.of(),
            Map.of("id", "po1", "type", "propose_opportunistic", "proposal_id", "p1", "body_steps", waitBody)));
        md.put("harvest_blocks", new ActionMetadata(
            List.of("pos", "radius", "block_ids", "max_blocks"),
            List.of("order", "auto_approach", "auto_equip", "skip_if_air", "on_fail"),
            Map.of("order", "nearest", "auto_approach", true, "auto_equip", true, "skip_if_air", true, "on_fail", "fail"),
            List.of(),
            Map.of(
                "id", "hb1", "type", "harvest_blocks",
                "pos", Map.of("x", 12, "y", 66, "z", -4),
                "radius", 3,
                "block_ids", List.of("minecraft:oak_log"),
                "order", "nearest",
                "max_blocks", 6,
                "auto_approach", true,
                "auto_equip", true,
                "skip_if_air", true
            )
        ));
        md.put("equip_item", new ActionMetadata(
            List.of("item_id"),
            List.of("hotbar_slot", "on_fail"),
            Map.of("on_fail", "fail"),
            List.of(),
            Map.of("id", "eq1", "type", "equip_item", "item_id", "minecraft:iron_axe", "hotbar_slot", 0)
        ));
        return Collections.unmodifiableMap(md);
    }

    private ActionRegistry() {}

    private static void register(Map<String, ActionSpec> map, ActionSpec spec) {
        map.put(spec.type(), spec);
    }

    @Nullable
    public static ActionSpec get(@Nullable String type) {
        return type == null ? null : REGISTRY.get(type);
    }

    public static boolean isKnown(@Nullable String type) {
        return type != null && REGISTRY.containsKey(type);
    }

    public static Collection<ActionSpec> all() {
        return REGISTRY.values();
    }

    public static Set<String> allTypes() {
        return REGISTRY.keySet();
    }

    public static Map<String, Object> describeActions(@Nullable String query) {
        String normalized = (query == null || query.isBlank()) ? null : query.trim().toLowerCase(Locale.ROOT);
        List<ActionSpec> selected = new ArrayList<>();
        if (normalized == null) {
            selected.addAll(REGISTRY.values());
        } else {
            ActionSpec exact = REGISTRY.get(normalized);
            if (exact != null) {
                selected.add(exact);
            } else {
                for (ActionSpec spec : REGISTRY.values()) {
                    if (spec.type().contains(normalized) || spec.category().equalsIgnoreCase(normalized)) {
                        selected.add(spec);
                    }
                }
            }
        }
        List<Map<String, Object>> entries = new ArrayList<>(selected.size());
        for (ActionSpec spec : selected) {
            ActionMetadata meta = METADATA.get(spec.type());
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("type", spec.type());
            item.put("category", spec.category());
            item.put("description", spec.toolDescription());
            item.put("required_params", meta == null ? List.of() : meta.requiredParams());
            item.put("optional_params", meta == null ? List.of() : meta.optionalParams());
            item.put("defaults", meta == null ? Map.of() : meta.defaults());
            item.put("mutual_exclusions", meta == null ? List.of() : meta.mutualExclusions());
            item.put("mutates_container", spec.mutatesContainer());
            item.put("mutates_inventory", spec.mutatesInventory());
            item.put("mutates_world", spec.mutatesWorld());
            item.put("mutates_entity", spec.mutatesEntity());
            item.put("unsafe_to_preempt", spec.unsafeToPreempt());
            item.put("requires_break_budget", spec.requiresBreakBudget());
            item.put("requires_place_budget", spec.requiresPlaceBudget());
            item.put("example", meta == null ? Map.of("id", "s1", "type", spec.type()) : meta.example());
            entries.add(item);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("definition_version", DEFINITION_VERSION);
        out.put("total_count", REGISTRY.size());
        out.put("query", normalized);
        out.put("matched_count", entries.size());
        out.put("actions", entries);
        return out;
    }

    @Nullable
    public static String validate(@Nullable PlanStepDto step) {
        if (step == null) {
            return "Step cannot be null";
        }
        ActionSpec spec = get(step.type());
        if (spec == null) {
            return "Unsupported step type '" + step.type() + "'";
        }
        if (step.fromStepRef() != null && step.fromStepRef().isBlank()) {
            return step.type() + " step '" + step.id() + "' from_step_ref must not be blank";
        }
        String modifierErr = validateModifiers(step);
        if (modifierErr != null) {
            return modifierErr;
        }
        return spec.validate(step);
    }

    public static PlanStepDto canonicalizeDefaults(PlanStepDto step) {
        ActionSpec spec = get(step.type());
        if (spec == null) {
            return step;
        }
        return canonicalizeModifiers(spec.canonicalizeDefaults(step));
    }

    @Nullable
    private static String refFieldOf(@Nullable String fromStepRef) {
        if (fromStepRef == null) return null;
        String trimmed = fromStepRef.trim();
        if (trimmed.isEmpty()) return null;
        int dot = trimmed.indexOf('.');
        if (dot < 0) {
            return "*";
        }
        String prefix = trimmed.substring(0, dot).trim();
        String field = trimmed.substring(dot + 1).trim().toLowerCase(Locale.ROOT);
        if (prefix.isEmpty() || field.isEmpty()) {
            return null;
        }
        return field;
    }

    private static boolean refAllowsOmittedPos(PlanStepDto s) {
        String field = refFieldOf(s.fromStepRef());
        return "*".equals(field) || "pos".equals(field);
    }

    private static boolean refAllowsOmittedItemId(PlanStepDto s) {
        String field = refFieldOf(s.fromStepRef());
        return "*".equals(field) || "item_id".equals(field);
    }

    private static String validateTransferItem(PlanStepDto s) {
        if (s.direction() != null && !VALID_TRANSFER_DIRS.contains(s.direction().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid transfer_item direction '" + s.direction() + "'; expected 'take' or 'put'";
        }
        if ((s.itemId() == null || s.itemId().isBlank())
            && (s.itemTag() == null || s.itemTag().isBlank())
            && !refAllowsOmittedItemId(s)) {
            return "transfer_item step '" + s.id() + "' requires item_id or item_tag";
        }
        if (s.count() != null && s.count() <= 0) {
            return "transfer_item step '" + s.id() + "' count must be positive";
        }
        return null;
    }

    private static String validateItemAndCount(PlanStepDto s) {
        if ((s.itemId() == null || s.itemId().isBlank())
            && (s.itemTag() == null || s.itemTag().isBlank())
            && !refAllowsOmittedItemId(s)) {
            return s.type() + " step '" + s.id() + "' requires item_id or item_tag";
        }
        if (s.count() != null && s.count() <= 0) {
            return s.type() + " step '" + s.id() + "' count must be positive";
        }
        return null;
    }

    private static String validateLoop(PlanStepDto s) {
        if (s.bodySteps().isEmpty()) {
            return "Loop step '" + s.id() + "' must define non-empty body_steps";
        }
        int maxIter = s.maxIterations() != null ? s.maxIterations() : 1;
        if (maxIter <= 0 || maxIter > 50) {
            return "Loop step '" + s.id() + "' max_iterations must be in 1..50";
        }
        return null;
    }

    private static String validateMenuClick(PlanStepDto s) {
        if (s.slotIndex() == null || s.slotIndex() < 0) {
            return "menu_click step '" + s.id() + "' requires non-negative slot_index";
        }
        if (s.button() != null && s.button() < 0) {
            return "menu_click step '" + s.id() + "' button must be non-negative";
        }
        String normClick = s.clickType() == null ? null : s.clickType().trim().toUpperCase(Locale.ROOT);
        if (normClick != null && !VALID_CLICK_TYPES.contains(normClick)) {
            return "Invalid menu_click click_type '" + s.clickType() + "'";
        }
        String normOrigin = null;
        if (s.menuOrigin() != null) {
            if (s.menuOrigin().isBlank()) {
                return "menu_click step '" + s.id() + "' menu_origin must not be blank";
            }
            normOrigin = s.menuOrigin().trim().toLowerCase(Locale.ROOT);
            if (!VALID_MENU_ORIGINS.contains(normOrigin)) {
                return "Invalid menu_click menu_origin '" + s.menuOrigin() + "'; expected 'self' or 'external'";
            }
        }
        if (s.selfViewId() != null && s.selfViewId().isBlank()) {
            return "menu_click step '" + s.id() + "' self_view_id must not be blank";
        }
        if ("self".equals(normOrigin)) {
            if (s.selfViewId() == null || s.selfViewId().isBlank()) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' requires self_view_id";
            }
            if (!"SWAP".equals(normClick)) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' only supports click_type='SWAP'";
            }
            if (s.slotIndex() < 9 || s.slotIndex() > 35) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' requires slot_index in 9..35";
            }
            if (s.button() == null || s.button() < 0 || s.button() > 8) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' requires button in 0..8";
            }
            if (s.expectedMenuGen() != null && s.expectedMenuGen() > 0L) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' must not specify positive expected_menu_gen";
            }
            if (s.targetPos() != null) {
                return "menu_click step '" + s.id() + "' with menu_origin='self' must not specify target pos";
            }
        } else if (s.selfViewId() != null) {
            return "menu_click step '" + s.id() + "' self_view_id is only valid when menu_origin='self'";
        }
        return null;
    }

    private static String validatePlaceBlock(PlanStepDto s) {
        if (s.targetPos() == null && !refAllowsOmittedPos(s)) {
            return "place_block step '" + s.id() + "' requires pos";
        }
        if (s.face() != null && !VALID_FACES.contains(s.face().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid place_block face '" + s.face() + "'";
        }
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid place_block hand '" + s.hand() + "'";
        }
        return null;
    }

    private static String validateUseBlock(PlanStepDto s) {
        if (s.targetPos() == null && !refAllowsOmittedPos(s)) {
            return "use_block step '" + s.id() + "' requires pos";
        }
        if (s.face() != null && !VALID_FACES.contains(s.face().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid use_block face '" + s.face() + "'";
        }
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid use_block hand '" + s.hand() + "'";
        }
        return null;
    }

    private static String validateSelectHotbar(PlanStepDto s) {
        if (s.hotbarSlot() == null || s.hotbarSlot() < 0 || s.hotbarSlot() > 8) {
            return "select_hotbar step '" + s.id() + "' requires hotbar_slot in 0..8";
        }
        return null;
    }

    private static String validateMoveTo(PlanStepDto s) {
        if (s.range() != null && s.range() <= 0.0) {
            return "move_to step '" + s.id() + "' range must be positive";
        }
        return null;
    }

    private static String validateWait(PlanStepDto s) {
        if (s.ticks() != null && s.ticks() < 0) {
            return "wait step '" + s.id() + "' ticks must be non-negative";
        }
        if (s.wakeOn() != null && s.wakeOn().isBlank()) {
            return "wait step '" + s.id() + "' wake_on must not be blank";
        }
        return null;
    }

    private static String validateUseItem(PlanStepDto s) {
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid use_item hand '" + s.hand() + "'";
        }
        if (s.useTicks() != null && s.useTicks() < 0) {
            return "use_item step '" + s.id() + "' use_ticks must be non-negative";
        }
        return null;
    }

    private static String validateCraftOrSmelt(PlanStepDto s) {
        boolean hasRecipe = s.recipeId() != null && !s.recipeId().isBlank();
        boolean hasItem = (s.itemId() != null && !s.itemId().isBlank()) || (s.itemTag() != null && !s.itemTag().isBlank());
        if (!hasRecipe && !hasItem && !refAllowsOmittedItemId(s)) {
            return s.type() + " step '" + s.id() + "' requires recipe_id, item_id, or item_tag";
        }
        if (s.count() != null && s.count() <= 0) {
            return s.type() + " step '" + s.id() + "' count must be positive";
        }
        return null;
    }

    private static String validateEat(PlanStepDto s) {
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid eat hand '" + s.hand() + "'";
        }
        if (s.useTicks() != null && s.useTicks() < 0) {
            return "eat step '" + s.id() + "' use_ticks must be non-negative";
        }
        return null;
    }

    private static String validateEntityTarget(PlanStepDto s) {
        boolean hasUuid = s.entityUuid() != null && !s.entityUuid().isBlank();
        boolean hasType = s.entityType() != null && !s.entityType().isBlank();
        if (!hasUuid && !hasType) {
            return s.type() + " step '" + s.id() + "' requires entity_uuid or entity_type";
        }
        if (s.range() != null && s.range() <= 0.0) {
            return s.type() + " step '" + s.id() + "' range must be positive";
        }
        return null;
    }

    private static String validateUseEntity(PlanStepDto s) {
        String err = validateEntityTarget(s);
        if (err != null) return err;
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid use_entity hand '" + s.hand() + "'";
        }
        return null;
    }

    private static String validateSaveMemory(PlanStepDto s) {
        if (s.memoryKey() == null || s.memoryKey().isBlank()) {
            return "save_memory step '" + s.id() + "' requires memory_key";
        }
        if (s.memorySummary() == null || s.memorySummary().isBlank()) {
            return "save_memory step '" + s.id() + "' requires memory_summary";
        }
        if (s.memorySource() != null && s.memorySource().isBlank()) {
            return "save_memory step '" + s.id() + "' memory_source must not be blank";
        }
        return null;
    }

    private static String validateForgetMemory(PlanStepDto s) {
        if (s.memoryKey() == null || s.memoryKey().isBlank()) {
            return "forget_memory step '" + s.id() + "' requires memory_key";
        }
        return null;
    }

    private static String validateSaveReusableStep(PlanStepDto s) {
        if (s.reusableName() == null || s.reusableName().isBlank()) {
            return "save_reusable_step step '" + s.id() + "' requires reusable_name";
        }
        if (s.bodySteps().isEmpty()) {
            return "save_reusable_step step '" + s.id() + "' must define non-empty body_steps";
        }
        return null;
    }

    private static String validateProposeOpportunistic(PlanStepDto s) {
        if (s.proposalId() == null || s.proposalId().isBlank()) {
            return "propose_opportunistic step '" + s.id() + "' requires proposal_id";
        }
        if (s.bodySteps().isEmpty()) {
            return "propose_opportunistic step '" + s.id() + "' must define non-empty body_steps";
        }
        if (s.detourBudgetTicks() != null && s.detourBudgetTicks() < 0) {
            return "propose_opportunistic step '" + s.id() + "' detour_budget_ticks must be non-negative";
        }
        return null;
    }

    private static String validateModifiers(PlanStepDto s) {
        String type = s.type();
        if (s.autoApproach() != null && !AUTO_APPROACH_ACTIONS.contains(type)) {
            return type + " step '" + s.id() + "' does not support auto_approach";
        }
        if (s.autoEquip() != null && !AUTO_EQUIP_ACTIONS.contains(type)) {
            return type + " step '" + s.id() + "' does not support auto_equip";
        }
        if (s.skipIfAir() != null && !SKIP_IF_AIR_ACTIONS.contains(type)) {
            return type + " step '" + s.id() + "' does not support skip_if_air";
        }
        if (s.onFail() != null) {
            if (s.onFail().isBlank()) {
                return type + " step '" + s.id() + "' on_fail must not be blank";
            }
            String normOnFail = s.onFail().trim().toLowerCase(Locale.ROOT);
            if (!VALID_ON_FAIL.contains(normOnFail)) {
                return "Invalid on_fail '" + s.onFail() + "' on " + type + " step '" + s.id() + "'; expected 'fail' or 'skip'";
            }
            if ("skip".equals(normOnFail) && CONTROL_FLOW_ACTIONS.contains(type)) {
                return "Control-flow " + type + " step '" + s.id() + "' does not support on_fail='skip'";
            }
        }
        return null;
    }

    private static boolean isExactResourceId(@Nullable String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return false;
        if (trimmed.startsWith("#") || trimmed.startsWith("tag:") || trimmed.contains("*")) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) return false;
        }
        return true;
    }

    private static String validateHarvestBlocks(PlanStepDto s) {
        if (s.targetPos() == null) {
            return "harvest_blocks step '" + s.id() + "' requires pos (origin)";
        }
        if (s.radius() == null || s.radius() < 1 || s.radius() > 8) {
            return "harvest_blocks step '" + s.id() + "' requires radius in 1..8";
        }
        if (s.blockIds().isEmpty()) {
            return "harvest_blocks step '" + s.id() + "' requires non-empty block_ids";
        }
        for (String bid : s.blockIds()) {
            if (!isExactResourceId(bid)) {
                return "harvest_blocks step '" + s.id() + "' block_ids must contain exact block IDs (no tags or wildcards); got '" + bid + "'";
            }
        }
        if (s.maxBlocks() == null || s.maxBlocks() < 1 || s.maxBlocks() > 64) {
            return "harvest_blocks step '" + s.id() + "' requires max_blocks in 1..64";
        }
        if (s.order() != null) {
            if (s.order().isBlank()) {
                return "harvest_blocks step '" + s.id() + "' order must not be blank";
            }
            String normOrder = s.order().trim().toLowerCase(Locale.ROOT);
            if (!VALID_HARVEST_ORDERS.contains(normOrder)) {
                return "Invalid harvest_blocks order '" + s.order() + "'; expected 'nearest', 'bottom_up', or 'top_down'";
            }
        }
        return null;
    }

    private static String validateEquipItem(PlanStepDto s) {
        if (!isExactResourceId(s.itemId())) {
            return "equip_item step '" + s.id() + "' requires exact item_id (no tags or wildcards)";
        }
        if (s.itemTag() != null && !s.itemTag().isBlank()) {
            return "equip_item step '" + s.id() + "' does not support item_tag in v1; use exact item_id";
        }
        if (s.hotbarSlot() != null && (s.hotbarSlot() < 0 || s.hotbarSlot() > 8)) {
            return "equip_item step '" + s.id() + "' hotbar_slot must be in 0..8";
        }
        return null;
    }

    private static PlanStepDto canonicalizeHarvestBlocks(PlanStepDto s) {
        String normOrder = (s.order() == null || s.order().isBlank())
            ? "nearest"
            : s.order().trim().toLowerCase(Locale.ROOT);
        List<String> src = s.blockIds();
        boolean trimNeeded = false;
        for (String bid : src) {
            if (!bid.equals(bid.trim())) {
                trimNeeded = true;
                break;
            }
        }
        List<String> normBlockIds = src;
        if (trimNeeded) {
            List<String> trimmed = new ArrayList<>(src.size());
            for (String bid : src) {
                trimmed.add(bid.trim());
            }
            normBlockIds = trimmed;
        }
        if (Objects.equals(s.order(), normOrder) && !trimNeeded) {
            return s;
        }
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), s.itemId(), s.count(), s.hand(), s.clickType(),
            s.wakeOn(), s.menuOrigin(), s.selfViewId(),
            normBlockIds, normOrder, s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }

    private static PlanStepDto canonicalizeEquipItem(PlanStepDto s) {
        String normItemId = s.itemId() == null ? null : s.itemId().trim();
        if (Objects.equals(s.itemId(), normItemId)) {
            return s;
        }
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), normItemId, s.count(), s.hand(), s.clickType(),
            s.wakeOn(), s.menuOrigin(), s.selfViewId(),
            s.blockIds(), s.order(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }

    private static PlanStepDto canonicalizeModifiers(PlanStepDto s) {
        String type = s.type();
        boolean isHarvest = "harvest_blocks".equals(type);
        Boolean autoApproach = s.autoApproach() != null
            ? s.autoApproach()
            : (AUTO_APPROACH_ACTIONS.contains(type) ? Boolean.valueOf(isHarvest) : null);
        Boolean autoEquip = s.autoEquip() != null
            ? s.autoEquip()
            : (AUTO_EQUIP_ACTIONS.contains(type) ? Boolean.valueOf(isHarvest) : null);
        Boolean skipIfAir = s.skipIfAir() != null
            ? s.skipIfAir()
            : (SKIP_IF_AIR_ACTIONS.contains(type) ? Boolean.valueOf(isHarvest) : null);
        String onFail = (s.onFail() == null || s.onFail().isBlank())
            ? "fail"
            : s.onFail().trim().toLowerCase(Locale.ROOT);
        if (Objects.equals(s.autoApproach(), autoApproach)
            && Objects.equals(s.autoEquip(), autoEquip)
            && Objects.equals(s.skipIfAir(), skipIfAir)
            && Objects.equals(s.onFail(), onFail)) {
            return s;
        }
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), s.itemId(), s.count(), s.hand(), s.clickType(),
            s.wakeOn(), s.menuOrigin(), s.selfViewId(),
            s.blockIds(), s.order(), autoApproach, autoEquip, skipIfAir, onFail
        );
    }

    private static PlanStepDto copyStep(
        PlanStepDto s,
        @Nullable Double range,
        @Nullable Boolean sprint,
        @Nullable String direction,
        @Nullable String itemId,
        @Nullable Integer count,
        @Nullable String hand,
        @Nullable String clickType,
        @Nullable String wakeOn,
        @Nullable String menuOrigin,
        @Nullable String selfViewId,
        List<String> blockIds,
        @Nullable String order,
        @Nullable Boolean autoApproach,
        @Nullable Boolean autoEquip,
        @Nullable Boolean skipIfAir,
        @Nullable String onFail
    ) {
        return new PlanStepDto(
            s.id(), s.type(), s.targetPos(), range, sprint, direction, itemId, count,
            s.allowPartial(), s.maxWaitTicks(), s.ticks(), s.text(), s.replyTo(), s.condition(),
            s.thenSteps(), s.elseSteps(), s.bodySteps(), s.maxIterations(), s.rawExtras(),
            s.slotIndex(), s.button(), clickType, s.expectedMenuGen(), s.face(), s.hotbarSlot(),
            hand, s.itemTag(), s.shortagePolicy(), s.sourceRestricted(), s.confirmAmbiguous(), s.dimensionId(),
            s.recipeId(), s.fuelItemId(), s.entityUuid(), s.entityType(), s.useTicks(), s.allowInterleave(),
            wakeOn, s.fromStepRef(), s.memoryKey(), s.memorySource(), s.memorySummary(),
            s.reusableName(), s.proposalId(), s.detourBudgetTicks(), s.allowClear(),
            menuOrigin, selfViewId,
            s.radius(), blockIds, order, s.maxBlocks(), autoApproach, autoEquip, skipIfAir, onFail
        );
    }

    private static PlanStepDto withWakeOn(PlanStepDto s, @Nullable String wakeOn) {
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), s.itemId(), s.count(), s.hand(), s.clickType(),
            wakeOn, s.menuOrigin(), s.selfViewId(),
            s.blockIds(), s.order(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }

    private static PlanStepDto withMenuClickDefaults(
        PlanStepDto s,
        @Nullable String clickType,
        @Nullable String menuOrigin,
        @Nullable String selfViewId
    ) {
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), s.itemId(), s.count(), s.hand(), clickType,
            s.wakeOn(), menuOrigin, selfViewId,
            s.blockIds(), s.order(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }

    private static PlanStepDto withDefaults(
        PlanStepDto s,
        @Nullable Double range,
        @Nullable Boolean sprint,
        @Nullable String direction,
        @Nullable Integer count,
        @Nullable String hand,
        @Nullable String clickType
    ) {
        return copyStep(
            s, range, sprint, direction, s.itemId(), count, hand, clickType,
            s.wakeOn(), s.menuOrigin(), s.selfViewId(),
            s.blockIds(), s.order(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }
}
