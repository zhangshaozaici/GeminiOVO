package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.quest.TeamInvitations;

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
 * Single source of truth for all available GeminiOVO plan step types.
 * Declares execution metadata, validation rules, default canonicalization, and tool descriptions.
 */
public final class ActionRegistry {

    public static final int MAX_NESTING_DEPTH = 6;
    public static final String DEFINITION_VERSION = "1.5.0";
    public static final List<String> BLOCK_BUTTONS = List.of("right", "left");

    /** Input shorthand only. Both spellings are normalized before validation and request deduplication. */
    public static String canonicalInputType(String type) {
        if ("menu_button".equals(type)) return "menu_click";
        return "left_click_block".equals(type) ? "use_block" : type;
    }

    private static final String MENU_CONTROLS = "For a named control (alias menu_button), copy control_view_id "
        + "and expected_menu_gen (menu_generation). set_page uses menu.controls with a 1-based target page. "
        + "select_row uses observe(scope=menu_list) with its page and row_id to select a preview only. Omit slot fields.";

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
    public static final List<String> VALID_ON_FAIL = List.of("fail", "skip");
    private static final Set<String> AUTO_APPROACH_ACTIONS = Set.of(
        "break_block", "place_block", "use_block", "harvest_blocks",
        "open_container", "craft", "smelt", "attack_entity", "use_entity", "sleep", "mount_entity"
    );
    private static final Set<String> TRAVERSAL_ACTIONS = Set.of(
        "move_to", "follow", "deliver_to_owner",
        "break_block", "place_block", "use_block", "harvest_blocks",
        "open_container", "craft", "smelt", "attack_entity", "use_entity", "sleep", "mount_entity"
    );
    private static final Set<String> SNEAK_ACTIONS = Set.of("move_to", "place_block", "use_block");
    private static final Set<String> VALID_EQUIP_SLOTS = Set.of(
        "mainhand", "offhand", "head", "chest", "legs", "feet", "auto"
    );
    private static final Set<String> VALID_USE_END_MODES = Set.of("release", "cancel", "hold");
    private static final Set<String> AUTO_EQUIP_ACTIONS = Set.of("break_block", "place_block", "harvest_blocks", "use_block");
    private static final Set<String> SKIP_IF_AIR_ACTIONS = Set.of("break_block", "harvest_blocks");
    public static final Set<String> SKIPPABLE_ON_FAIL_ACTIONS = Set.of("break_block", "harvest_blocks");
    public static final Set<String> LOCAL_WATCH_WAKE_TYPES = Set.of(
        "block_changed", "block_present", "entity_present", "drop_present"
    );
    public static final int MAX_LOCAL_WAIT_TICKS = 1200;
    public static final int MAX_LOCAL_BLOCK_WATCH_RADIUS = 8;
    public static final int MAX_LOCAL_ENTITY_WATCH_RADIUS = 16;
    public static final int DEFAULT_LOCAL_BLOCK_WATCH_RADIUS = 0;
    public static final int DEFAULT_LOCAL_ENTITY_WATCH_RADIUS = 8;
    private static final String LOCAL_CONDITIONS = " Local condition: [!]block_present (pos + block_ids), "
        + "[!]drop_present (optional item_id/item_tag) or [!]entity_present (entity_type or entity_uuid). "
        + "Use namespaced IDs and non-air blocks. Unknown pauses.";

    public static boolean isLocalWatchWakeSpec(@Nullable String wakeOn) {
        if (wakeOn == null) return false;
        return LOCAL_WATCH_WAKE_TYPES.contains(wakeOn.trim().toLowerCase(Locale.ROOT));
    }

    @Nullable
    public static String localWatchType(PlanStepDto step) {
        String expr = switch (step.type()) {
            case "wait" -> step.wakeOn();
            case "branch", "loop" -> step.condition();
            default -> null;
        };
        if (expr == null) return null;
        String type = expr.trim().toLowerCase(Locale.ROOT);
        if (!"wait".equals(step.type()) && type.startsWith("!")) type = type.substring(1).trim();
        return LOCAL_WATCH_WAKE_TYPES.contains(type) ? type : null;
    }

    public static boolean isSkippableOnFail(@Nullable String type) {
        return type != null && SKIPPABLE_ON_FAIL_ACTIONS.contains(type);
    }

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
            ActionRegistry::validateRequirePos,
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
            ActionRegistry::validateRequirePos,
            UnaryOperator.identity(),
            "Right-click once to open an allowed menu. A handled click does not prove opening. "
                + "Only empty_hand=true frees the main hand first, preserving the held item."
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
            "Take or put count items. Set allow_partial=false to preflight all stock and destination space. "
                + "For a directed move use source_slot and destination_slot from menu.slots[].index, slot_view_id and expected_menu_gen. "
                + "Check supply.confirmed and supply.remaining before continuing. Unconfirmed clicks must not be retried."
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
            "Toss near the bound owner. Only delivery.received counts as delivered. Wait up to max_wait_ticks. "
                + "Set allow_partial=false to require the full stock before throwing."
        ));
        register(m, new ActionSpec(
            "say", "communication", false, false, false, false, false, false,
            ActionRegistry::validateSay,
            UnaryOperator.identity(),
            "Broadcast a chat message as the companion."
        ));
        register(m, new ActionSpec(
            "wait", "control", false, false, false, false, false, false,
            ActionRegistry::validateWait,
            ActionRegistry::canonicalizeWait,
            "Hold execution for a bounded number of server ticks or until wake_on event/bounded local target watch (block_changed|block_present|entity_present|drop_present)."
        ));
        register(m, new ActionSpec(
            "branch", "control", false, false, false, false, false, false,
            ActionRegistry::validateBranch,
            UnaryOperator.identity(),
            "Conditionally expand then_steps or else_steps over confirmed facts." + LOCAL_CONDITIONS
        ));
        register(m, new ActionSpec(
            "loop", "control", false, false, false, false, false, false,
            ActionRegistry::validateLoop,
            UnaryOperator.identity(),
            "Repeat body_steps while condition holds, up to max_iterations (1..50)." + LOCAL_CONDITIONS
        ));

        register(m, new ActionSpec(
            "menu_click", "container", true, true, false, true, false, false,
            ActionRegistry::validateMenuClick,
            s -> s.rawExtras().containsKey("control") ? s : withMenuClickDefaults(
                s,
                s.clickType() == null ? "PICKUP" : s.clickType().trim().toUpperCase(Locale.ROOT),
                s.menuOrigin() == null ? null : s.menuOrigin().trim().toLowerCase(Locale.ROOT),
                s.selfViewId() == null ? null : s.selfViewId().trim()
            ),
            "Issue an external slot click with expected_menu_gen and slot_view_id from observe(menu), or safe self-inventory SWAP "
                + "(menu_origin='self', self_view_id, slot_index 9..35, button 0..8). " + MENU_CONTROLS
        ));
        register(m, new ActionSpec(
            "break_block", "world", false, false, true, true, true, false,
            ActionRegistry::validateRequirePos,
            UnaryOperator.identity(),
            "Break an unprotected block using break_budget. auto_equip=true chooses a usable tool, optionally of exact item_id. ensure=true skips existing air and rechecks at settlement. on_fail='skip' handles a miss before any write."
        ));
        register(m, new ActionSpec(
            "place_block", "world", false, true, true, true, false, true,
            ActionRegistry::validatePlaceBlock,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "Place into pos using place_budget. For a dry supported cell from observe(scope=space), use face=up and require_space=true. Optional face plus aim {u,v,tolerance?,yaw?,yaw_tolerance?,pitch?,pitch_tolerance?} on support. expect_state is a map of property strings, checked before and after. ensure=true skips matching item_id block and properties, rechecks at settlement."
        ));
        register(m, new ActionSpec(
            "use_block", "world", false, true, true, true, false, false,
            ActionRegistry::validateBlockClick,
            s -> s.hand() == null ? withDefaults(s, s.range(), s.sprint(), s.direction(), s.count(), "main_hand", s.clickType()) : s,
            "button=left taps pos once with the main hand, releases immediately, and needs break_budget for instant mining. "
                + "Use break_block for sustained mining. button=right (default) right-clicks pos. For right clicks only, use_ticks holds native use until release (default) or cancel, otherwise repeats each 4 ticks after verified changes. item_id requires that held item. For one main-hand click, auto_equip=true selects a usable tool of that exact ID and allows one distinct spare only after verified rejection. empty_hand=true instead keeps the main hand empty via a free slot, even after pickups. Stop on target/menu changes or unexpected hand changes. Optional face plus aim uses block-local u,v (N/S=x,y E/W=z,y up/down=x,z), tolerance defaults to 1/16. View limits in degrees."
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
            "Use the item currently held in the specified hand (tap, sustained hold with use_ticks, and end_mode release|cancel|hold)."
        ));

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
            "Interact with an entity. If the click starts native use, hold for use_ticks, then release or cancel."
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

        // Wave C1 composite and prep actions
        register(m, new ActionSpec(
            "harvest_blocks", "world", false, false, true, true, true, false,
            ActionRegistry::validateHarvestBlocks,
            ActionRegistry::canonicalizeHarvestBlocks,
            "Harvest exact matching blocks within radius 1..8 of target pos (origin) up to max_blocks (1..64) using break_budget (supports on_fail='skip' if zero-write unreachable)."
        ));
        register(m, new ActionSpec(
            "equip_item", "inventory", false, true, false, true, false, false,
            ActionRegistry::validateEquipItem,
            ActionRegistry::canonicalizeEquipItem,
            "Equip an item (exact item_id or item_tag #ns:path / tag:ns:path) into slot (mainhand|offhand|head|chest|legs|feet|auto) or hotbar_slot (0..8) via hotbar selection or guarded self clicks."
        ));
        register(m, new ActionSpec(
            "collect_drops", "world", false, false, false, false, false, false,
            ActionRegistry::validateCollectDrops,
            UnaryOperator.identity(),
            "Walk to safe reachable nearby dropped items (ItemEntity) within radius (1..16, default 6) and pick them up via vanilla touch. "
                + "Optional count requires item_id or item_tag and sets a minimum main inventory total. "
                + "Without count this is a best-effort sweep."
        ));

        if (TeamInvitations.available()) register(m, new ActionSpec(
            "accept_team_invite", "teams", false, false, true, true, false, false,
            ActionRegistry::validateTeamInvitation, UnaryOperator.identity(),
            "After the bound owner's explicit approval, accept their party invitation from observe(scope=teams). "
                + "Progress may merge and claim quotas may change. Leaving may not undo this."
        ));
        REGISTRY = Collections.unmodifiableMap(m);
        METADATA = buildMetadata();
    }

    private static Map<String, ActionMetadata> buildMetadata() {
        Map<String, ActionMetadata> md = new LinkedHashMap<>();
        Map<String, Object> pos = Map.of("x", 2, "y", 64, "z", 0);
        List<Map<String, Object>> waitBody = List.of(Map.of("id", "w1", "type", "wait", "ticks", 1));

        md.put("look_at", new ActionMetadata(List.of("pos"), List.of("from_step_ref"), Map.of(), List.of(),
            Map.of("id", "l1", "type", "look_at", "pos", pos)));
        md.put("move_to", new ActionMetadata(List.of("pos"),
            List.of("range", "sprint", "sneak", "allow_clear", "allow_place", "from_step_ref"), Map.of("range", 2.2), List.of(),
            Map.of("id", "m1", "type", "move_to", "pos", pos)));
        md.put("follow", new ActionMetadata(List.of(),
            List.of("allow_clear", "allow_place", "max_wait_ticks", "ticks", "sprint"), Map.of("range", 2.5), List.of(),
            Map.of("id", "f1", "type", "follow", "range", 2.5)));
        md.put("open_container", new ActionMetadata(List.of("pos"), List.of("auto_approach", "allow_clear", "allow_place", "from_step_ref", "empty_hand"),
            Map.of("auto_approach", true), List.of(), Map.of("id", "o1", "type", "open_container", "pos", pos)));
        md.put("close_container", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "c1", "type", "close_container")));
        md.put("transfer_item", new ActionMetadata(List.of("item_id|item_tag"),
            List.of("pos", "direction", "count", "allow_partial", "shortage_policy", "expected_menu_gen", "confirm_ambiguous", "from_step_ref",
                "source_slot", "destination_slot", "slot_view_id"),
            Map.of("direction", "take", "count", 1, "allow_partial", true), List.of(),
            Map.of("id", "t1", "type", "transfer_item", "direction", "take", "item_id", "minecraft:oak_log", "count", 4)));
        md.put("drop_item", new ActionMetadata(List.of("item_id|item_tag"),
            List.of("count", "allow_partial", "shortage_policy", "from_step_ref"),
            Map.of("count", 1, "allow_partial", true), List.of(),
            Map.of("id", "d1", "type", "drop_item", "item_id", "minecraft:cobblestone", "count", 1)));
        md.put("deliver_to_owner", new ActionMetadata(List.of("item_id|item_tag"),
            List.of("count", "allow_partial", "shortage_policy", "max_wait_ticks", "allow_clear", "allow_place", "from_step_ref", "dimension_id"),
            Map.of("count", 1, "allow_partial", true, "max_wait_ticks", 160), List.of(),
            Map.of("id", "dl1", "type", "deliver_to_owner", "item_id", "minecraft:oak_log", "count", 1)));
        md.put("say", new ActionMetadata(List.of("text"), List.of("reply_to"),
            Map.of(), List.of(), Map.of("id", "s1", "type", "say", "text", "done")));
        if (isKnown("accept_team_invite")) md.put("accept_team_invite", new ActionMetadata(
            List.of("invitation_id", "owner_authorized"), Map.of(), List.of(),
            Map.of("id", "accept", "type", "accept_team_invite", "invitation_id", "<teams.invitation_id>",
                "owner_authorized", true)));
        md.put("wait", new ActionMetadata(List.of(),
            List.of("ticks", "wake_on", "max_wait_ticks", "range", "pos", "radius", "block_ids", "entity_type", "entity_uuid", "item_id", "item_tag", "dimension_id"),
            Map.of("ticks", 1), List.of(), Map.of("id", "w1", "type", "wait", "ticks", 10)));
        md.put("branch", new ActionMetadata(List.of("condition", "then_steps"),
            List.of("else_steps", "pos", "radius", "block_ids", "entity_type", "entity_uuid", "item_id", "item_tag", "dimension_id"), Map.of(), List.of(),
            Map.of("id", "b1", "type", "branch", "condition", "has_item:minecraft:oak_log", "then_steps", List.of(Map.of("id", "s1", "type", "say", "text", "ok")))));
        md.put("loop", new ActionMetadata(List.of("body_steps"),
            List.of("condition", "max_iterations", "pos", "radius", "block_ids", "entity_type", "entity_uuid", "item_id", "item_tag", "dimension_id"),
            Map.of("max_iterations", 1), List.of(),
            Map.of("id", "lp1", "type", "loop", "max_iterations", 2, "body_steps", waitBody)));
        md.put("menu_click", new ActionMetadata(List.of("slot_index|control"),
            List.of("menu_origin", "self_view_id", "button", "click_type", "expected_menu_gen", "confirm_ambiguous",
                "slot_view_id", "control_view_id", "page", "row_id"),
            Map.of("click_type", "PICKUP"), List.of(List.of("slot_index", "control"), List.of("button", "control")),
            Map.of("id", "mc1", "type", "menu_click", "slot_index", 0, "button", 0, "click_type", "PICKUP", "expected_menu_gen", 1)));
        md.put("menu_button", new ActionMetadata(List.of("control", "expected_menu_gen", "control_view_id", "page"),
            List.of("row_id"), Map.of(), List.of(), Map.of("id", "mb1", "type", "menu_button", "control", "set_page",
                "expected_menu_gen", 1, "control_view_id", "<observed>", "page", 2)));
        md.put("break_block", new ActionMetadata(List.of("pos"),
            List.of("face", "aim", "ensure", "item_id", "auto_approach", "auto_equip", "skip_if_air", "on_fail", "allow_clear", "allow_place"),
            Map.of("auto_approach", true, "auto_equip", false, "skip_if_air", false, "on_fail", "fail"),
            List.of(), Map.of("id", "bb1", "type", "break_block", "pos", pos)));
        md.put("place_block", new ActionMetadata(List.of("pos"),
            List.of("face", "aim", "expect_state", "ensure", "require_space", "item_id", "hand", "sneak", "auto_approach", "auto_equip", "allow_clear", "allow_place"),
            Map.of("hand", "main_hand", "auto_approach", true, "auto_equip", false),
            List.of(), Map.of("id", "pb1", "type", "place_block", "pos", pos, "hand", "main_hand",
                "face", "up", "require_space", true)));
        md.put("use_block", new ActionMetadata(List.of("pos"),
            List.of("button", "face", "aim", "hand", "item_id", "empty_hand", "sneak", "auto_approach", "auto_equip", "allow_clear", "allow_place", "use_ticks", "end_mode"),
            Map.of("button", "right", "hand", "main_hand", "auto_approach", true, "auto_equip", false, "end_mode", "release"),
            List.of(), Map.of("id", "ub1", "type", "use_block", "pos", pos, "face", "north", "hand", "main_hand")));
        md.put("select_hotbar", new ActionMetadata(List.of("hotbar_slot"), Map.of(), List.of(),
            Map.of("id", "sh1", "type", "select_hotbar", "hotbar_slot", 0)));
        md.put("use_item", new ActionMetadata(List.of(),
            List.of("hand", "use_ticks", "end_mode", "entity_uuid", "entity_type", "pos"),
            Map.of("hand", "main_hand", "end_mode", "release"), List.of(),
            Map.of("id", "ui1", "type", "use_item", "hand", "main_hand")));
        md.put("craft", new ActionMetadata(List.of("recipe_id|item_id|item_tag"), List.of("count", "auto_approach", "allow_clear", "allow_place"),
            Map.of("count", 1, "auto_approach", true), List.of(),
            Map.of("id", "cr1", "type", "craft", "item_id", "minecraft:oak_planks", "count", 4)));
        md.put("smelt", new ActionMetadata(List.of("recipe_id|item_id|item_tag"),
            List.of("count", "fuel_item_id", "max_wait_ticks", "allow_partial", "shortage_policy", "expected_menu_gen",
                "auto_approach", "allow_clear", "allow_place"),
            Map.of("count", 1, "auto_approach", true, "allow_partial", true), List.of(),
            Map.of("id", "sm1", "type", "smelt", "item_id", "minecraft:iron_ingot", "count", 1)));
        md.put("eat", new ActionMetadata(List.of(), Map.of("hand", "main_hand"), List.of(),
            Map.of("id", "ea1", "type", "eat", "hand", "main_hand")));
        md.put("attack_entity", new ActionMetadata(List.of("entity_uuid|entity_type"),
            List.of("range", "max_wait_ticks", "auto_approach", "allow_clear", "allow_place"),
            Map.of("range", 3.0, "auto_approach", true), List.of(),
            Map.of("id", "ae1", "type", "attack_entity", "entity_type", "minecraft:zombie", "range", 3.0)));
        md.put("use_entity", new ActionMetadata(List.of("entity_uuid|entity_type"),
            List.of("hand", "auto_approach", "allow_clear", "allow_place", "use_ticks", "end_mode"),
            Map.of("hand", "main_hand", "auto_approach", true, "end_mode", "release"), List.of(),
            Map.of("id", "ue1", "type", "use_entity", "entity_type", "minecraft:villager", "hand", "main_hand")));
        md.put("sleep", new ActionMetadata(List.of(), List.of("pos", "max_wait_ticks", "auto_approach", "allow_clear", "allow_place"),
            Map.of("auto_approach", true), List.of(), Map.of("id", "sl1", "type", "sleep", "pos", pos)));
        md.put("mount_entity", new ActionMetadata(List.of("entity_uuid|entity_type"),
            List.of("auto_approach", "allow_clear", "allow_place"),
            Map.of("auto_approach", true), List.of(),
            Map.of("id", "me1", "type", "mount_entity", "entity_type", "minecraft:boat")));
        md.put("dismount", new ActionMetadata(List.of(), Map.of(), List.of(),
            Map.of("id", "dm1", "type", "dismount")));
        md.put("harvest_blocks", new ActionMetadata(List.of("pos", "radius", "block_ids", "max_blocks"),
            List.of("order", "auto_approach", "auto_equip", "skip_if_air", "on_fail", "allow_clear", "allow_place"),
            Map.of("order", "nearest", "auto_approach", true, "auto_equip", true, "skip_if_air", true, "on_fail", "fail"),
            List.of(),
            Map.of("id", "hb1", "type", "harvest_blocks", "pos", Map.of("x", 12, "y", 66, "z", -4), "radius", 3,
                "block_ids", List.of("minecraft:oak_log"), "order", "nearest", "max_blocks", 6,
                "auto_approach", true, "auto_equip", true, "skip_if_air", true)));
        md.put("equip_item", new ActionMetadata(List.of("item_id|item_tag"), List.of("hotbar_slot", "slot"),
            Map.of("slot", "mainhand"), List.of(),
            Map.of("id", "eq1", "type", "equip_item", "item_id", "minecraft:iron_axe", "slot", "mainhand")));
        md.put("collect_drops", new ActionMetadata(List.of(),
            List.of("pos", "radius", "item_id", "item_tag", "count", "max_wait_ticks"),
            Map.of("radius", 6, "max_wait_ticks", 100), List.of(),
            Map.of("id", "cd1", "type", "collect_drops", "radius", 6)));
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

    public static boolean requiresPosition(String type) {
        ActionMetadata metadata = METADATA.get(canonicalInputType(type));
        return metadata != null && metadata.requiredParams().contains("pos");
    }

    public static Set<String> allTypes() {
        return REGISTRY.keySet();
    }

    public static Map<String, Object> describeActions(@Nullable String query) {
        return describeActions(query, false);
    }

    public static Map<String, Object> describeActions(@Nullable String query, boolean summary) {
        String normalized = (query == null || query.isBlank()) ? null : query.trim().toLowerCase(Locale.ROOT);
        String canonical = canonicalInputType(normalized);
        boolean alias = !Objects.equals(canonical, normalized);
        boolean menuAlias = "menu_button".equals(normalized);
        List<ActionSpec> selected = new ArrayList<>();
        if (normalized == null) {
            selected.addAll(REGISTRY.values());
        } else {
            ActionSpec exact = REGISTRY.get(canonical);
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
            ActionMetadata meta = METADATA.get(menuAlias ? normalized : spec.type());
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("type", alias ? normalized : spec.type());
            if (alias) item.put("alias_for", canonical);
            if ("use_block".equals(spec.type())) item.put("buttons", alias ? List.of("left") : BLOCK_BUTTONS);
            item.put("category", spec.category());
            if (summary && !spec.type().equals(canonical)) {
                entries.add(item);
                continue;
            }
            item.put("required_params", meta.requiredParams());
            var defaults = new LinkedHashMap<>(meta.defaults());
            var optional = meta.optionalParams();
            if (alias && !menuAlias) {
                var rightOnly = Set.of("use_ticks", "end_mode", "auto_equip");
                optional = optional.stream().filter(k -> !rightOnly.contains(k)).toList();
                defaults.keySet().removeAll(rightOnly);
                defaults.put("button", "left");
            }
            item.put("optional_params", optional);
            if (TRAVERSAL_ACTIONS.contains(spec.type())) {
                defaults.put("allow_clear", false);
                defaults.put("allow_place", false);
            }
            item.put("defaults", defaults);
            item.put("requires_break_budget", spec.requiresBreakBudget());
            item.put("requires_place_budget", spec.requiresPlaceBudget());
            if (summary) {
                entries.add(item);
                continue;
            }
            item.put("description", menuAlias ? MENU_CONTROLS : alias ? "Alias for use_block button=left. Tap once with the main hand. "
                + "Instant mining requires break_budget." : spec.toolDescription());
            item.put("mutual_exclusions", meta.mutualExclusions());
            item.put("mutates_container", spec.mutatesContainer());
            item.put("mutates_inventory", !menuAlias && spec.mutatesInventory());
            item.put("mutates_world", spec.mutatesWorld());
            item.put("mutates_entity", spec.mutatesEntity());
            item.put("unsafe_to_preempt", spec.unsafeToPreempt());
            item.put("skippable_on_fail", isSkippableOnFail(spec.type()));
            if (alias) {
                var example = new LinkedHashMap<>(meta.example());
                example.put("type", normalized);
                item.put("example", example);
            } else item.put("example", meta.example());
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
        var fields = s.rawExtras();
        if (fields.containsKey("source_slot") || fields.containsKey("destination_slot") || fields.containsKey("slot_view_id")) {
            if (!(fields.get("source_slot") instanceof Integer from) || from < 0
                || !(fields.get("destination_slot") instanceof Integer to) || to < 0 || to.equals(from))
                return "Directed transfer_item requires two distinct non-negative source_slot and destination_slot indices";
            if (!(fields.get("slot_view_id") instanceof String view) || view.isBlank()
                || s.expectedMenuGen() == null || s.expectedMenuGen() < 1)
                return "Directed transfer_item requires observed slot_view_id and expected_menu_gen";
        }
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
        return validateLocalCondition(s);
    }

    private static String validateMenuButton(PlanStepDto s) {
        if (!(s.rawExtras().get("page") instanceof Integer page) || page < 1)
            return "menu_button requires a positive page";
        if ("select_row".equals(s.rawExtras().get("control"))) {
            if (!(s.rawExtras().get("row_id") instanceof String row) || row.isBlank())
                return "select_row requires an observed row_id";
        } else if (!"set_page".equals(s.rawExtras().get("control")) || s.rawExtras().containsKey("row_id"))
            return "Expected set_page or select_row with row_id";
        if (s.expectedMenuGen() == null || s.expectedMenuGen() < 1
            || !(s.rawExtras().get("control_view_id") instanceof String id) || id.isBlank())
            return "menu_button requires observed expected_menu_gen and control_view_id";
        return null;
    }

    private static String validateMenuClick(PlanStepDto s) {
        if (s.rawExtras().containsKey("control")) {
            if (s.slotIndex() != null || s.button() != null || s.clickType() != null || s.menuOrigin() != null
                || s.selfViewId() != null || s.targetPos() != null) return "Named controls cannot include slot fields";
            return validateMenuButton(s);
        }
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
        if (s.rawExtras().containsKey("slot_view_id") && ("self".equals(normOrigin)
            || !(s.rawExtras().get("slot_view_id") instanceof String view) || view.isBlank()
            || s.expectedMenuGen() == null || s.expectedMenuGen() < 1))
            return "slot_view_id requires an observed external menu and its expected_menu_gen";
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

    private static String validateBlockClick(PlanStepDto s) {
        if (s.targetPos() == null && !refAllowsOmittedPos(s)) {
            return s.type() + " step '" + s.id() + "' requires pos";
        }
        if (s.face() != null && !VALID_FACES.contains(s.face().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid " + s.type() + " face '" + s.face() + "'";
        }
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid " + s.type() + " hand '" + s.hand() + "'";
        }
        if (s.itemTag() != null || (s.itemId() != null && !isExactResourceId(s.itemId()))) {
            return s.type() + " requires an exact held item_id or empty_hand=true";
        }
        if (s.leftClickBlock() && (s.useTicks() != null || s.rawExtras().containsKey("end_mode")
            || Boolean.TRUE.equals(s.autoEquip())
            || (s.hand() != null && !"main_hand".equalsIgnoreCase(s.hand().trim())))) {
            return "use_block button=left is a single main-hand tap without use_ticks, end_mode or auto_equip";
        }
        if (Boolean.TRUE.equals(s.autoEquip()) && (s.itemId() == null || requiresEmptyHand(s)
            || (s.useTicks() != null && s.useTicks() != 0)
            || (s.hand() != null && !"main_hand".equalsIgnoreCase(s.hand().trim())))) {
            return "use_block auto_equip requires an exact tool item_id and a single main_hand click";
        }
        return validateClickDuration(s);
    }

    private static String validateClickDuration(PlanStepDto s) {
        if (s.useTicks() != null && s.useTicks() < 0) return s.type() + " requires non-negative use_ticks";
        Object end = s.rawExtras().get("end_mode");
        if (end != null && !"release".equals(end) && !"cancel".equals(end)) {
            return s.type() + " supports release or cancel. Use use_item for cross-step hold";
        }
        return null;
    }

    private static String validateSelectHotbar(PlanStepDto s) {
        if (s.hotbarSlot() == null || s.hotbarSlot() < 0 || s.hotbarSlot() > 8) {
            return "select_hotbar step '" + s.id() + "' requires hotbar_slot in 0..8";
        }
        return null;
    }

    private static String validateRequirePos(PlanStepDto s) {
        return (s.targetPos() == null && !refAllowsOmittedPos(s))
            ? s.type() + " step '" + s.id() + "' requires pos" : null;
    }

    private static String validateSay(PlanStepDto s) {
        if (s.text() == null || s.text().isBlank()) {
            return "say step '" + s.id() + "' requires non-blank text";
        }
        return null;
    }

    private static String validateBranch(PlanStepDto s) {
        if (s.condition() == null || s.condition().isBlank()) {
            return "branch step '" + s.id() + "' requires non-blank condition";
        }
        if (s.thenSteps().isEmpty() && s.elseSteps().isEmpty()) {
            return "branch step '" + s.id() + "' requires non-empty then_steps or else_steps";
        }
        return validateLocalCondition(s);
    }

    private static String validateLocalCondition(PlanStepDto step) {
        if (step.condition() == null) return null;
        String type = localWatchType(step);
        if ("block_changed".equals(type)) return "block_changed requires wait with wake_on and a baseline";
        if (type != null) {
            String invalid = validateLocalWatchScope(step, type);
            if (invalid != null) return invalid;
            // Only instantaneous conditions have an absence arm. A misspelled or invisible
            // target must not authorize that arm, including when the predicate is negated.
            switch (type) {
                case "block_present" -> {
                    for (String id : step.blockIds()) {
                        if (!isConditionId(id)) return "block_present requires namespaced block IDs";
                        if (id.equals("minecraft:air") || id.equals("minecraft:cave_air") || id.equals("minecraft:void_air"))
                            return "block_present scans non-air blocks only";
                    }
                }
                case "entity_present" -> {
                    if (step.entityType() != null && !isConditionId(step.entityType()))
                        return "entity_present requires a namespaced entity_type";
                    if (step.entityUuid() != null && !step.entityUuid().matches(
                        "(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))
                        return "entity_present requires a canonical entity_uuid";
                }
                case "drop_present" -> {
                    if (step.itemId() != null && !isConditionId(step.itemId()))
                        return "drop_present requires a namespaced item_id";
                    if (step.itemTag() != null && !isConditionId(step.itemTag().replaceFirst("^(#|tag:)", "")))
                        return "drop_present requires a namespaced item_tag";
                }
            }
            return null;
        }
        String expr = step.condition().trim();
        int colon = expr.indexOf(':');
        if (colon > 0 && isLocalWatchWakeSpec(expr.substring(0, colon).replace("!", ""))) {
            return "Local condition on step '" + step.id() + "' requires structured scope parameters";
        }
        return null;
    }

    private static boolean isConditionId(String id) {
        return id != null && id.length() <= 256 && id.matches("[a-z0-9_.-]+:[a-z0-9_./-]+");
    }

    private static String validateMoveTo(PlanStepDto s) {
        if (s.targetPos() == null && !refAllowsOmittedPos(s)) {
            return "move_to step '" + s.id() + "' requires pos";
        }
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
        if (s.maxWaitTicks() != null && s.maxWaitTicks() < 0) {
            return "wait step '" + s.id() + "' max_wait_ticks must be non-negative";
        }
        if (s.wakeOn() != null) {
            String normWake = s.wakeOn().trim().toLowerCase(Locale.ROOT);
            for (String localType : LOCAL_WATCH_WAKE_TYPES) {
                if (normWake.startsWith(localType + ":")) {
                    return "wait step '" + s.id() + "' local watch wake_on must be '" + localType + "' with structured scope params";
                }
            }
            if (LOCAL_WATCH_WAKE_TYPES.contains(normWake)) {
                return validateLocalWatchWait(s, normWake);
            }
        }
        return null;
    }

    private static String validateLocalWatchWait(PlanStepDto s, String normWake) {
        if (s.ticks() != null && (s.ticks() <= 0 || s.ticks() > MAX_LOCAL_WAIT_TICKS)) {
            return "wait step '" + s.id() + "' " + normWake + " ticks must be in 1.." + MAX_LOCAL_WAIT_TICKS;
        }
        if (s.maxWaitTicks() != null && (s.maxWaitTicks() <= 0 || s.maxWaitTicks() > MAX_LOCAL_WAIT_TICKS)) {
            return "wait step '" + s.id() + "' " + normWake + " max_wait_ticks must be in 1.." + MAX_LOCAL_WAIT_TICKS;
        }
        return validateLocalWatchScope(s, normWake);
    }

    private static String validateLocalWatchScope(PlanStepDto s, String normWake) {
        String label = s.type() + " step '" + s.id() + "' " + normWake + " ";
        if (s.range() != null && s.range() <= 0.0) {
            return label + "range must be positive";
        }
        if (s.dimensionId() != null && s.dimensionId().isBlank()) {
            return label + "dimension_id must not be blank";
        }
        return switch (normWake) {
            case "block_changed", "block_present" -> {
                if (s.targetPos() == null) {
                    yield label + "requires pos";
                }
                if (s.radius() != null && (s.radius() < 0 || s.radius() > MAX_LOCAL_BLOCK_WATCH_RADIUS)) {
                    yield label + "radius must be in 0.." + MAX_LOCAL_BLOCK_WATCH_RADIUS;
                }
                if ("block_present".equals(normWake) && s.blockIds().isEmpty()) {
                    yield label + "requires non-empty block_ids";
                }
                for (String bid : s.blockIds()) {
                    if (!isExactResourceId(bid)) {
                        yield label + "block_ids must contain exact block IDs; got '" + bid + "'";
                    }
                }
                yield null;
            }
            case "entity_present" -> {
                boolean hasUuid = s.entityUuid() != null && !s.entityUuid().isBlank();
                boolean hasType = s.entityType() != null && !s.entityType().isBlank();
                if (!hasUuid && !hasType) {
                    yield label + "requires entity_uuid or entity_type";
                }
                if (s.entityUuid() != null && s.entityUuid().isBlank()) {
                    yield label + "entity_uuid must not be blank";
                }
                if (hasType && !isExactResourceId(s.entityType())) {
                    yield label + "entity_type must be an exact entity ID; got '" + s.entityType() + "'";
                }
                if (s.radius() != null && (s.radius() < 1 || s.radius() > MAX_LOCAL_ENTITY_WATCH_RADIUS)) {
                    yield label + "radius must be in 1.." + MAX_LOCAL_ENTITY_WATCH_RADIUS;
                }
                yield null;
            }
            case "drop_present" -> {
                if (s.radius() != null && (s.radius() < 1 || s.radius() > MAX_LOCAL_ENTITY_WATCH_RADIUS)) {
                    yield label + "radius must be in 1.." + MAX_LOCAL_ENTITY_WATCH_RADIUS;
                }
                if (s.itemId() != null && !isExactResourceId(s.itemId())) {
                    yield label + "item_id must be an exact item ID; got '" + s.itemId() + "'";
                }
                if (s.itemTag() != null && s.itemTag().isBlank()) {
                    yield label + "item_tag must not be blank";
                }
                yield null;
            }
            default -> null;
        };
    }

    private static PlanStepDto canonicalizeWait(PlanStepDto s) {
        if (s.wakeOn() == null) {
            return s;
        }
        String trimmedWake = s.wakeOn().trim();
        String normWake = isLocalWatchWakeSpec(trimmedWake) ? trimmedWake.toLowerCase(Locale.ROOT) : trimmedWake;
        List<String> src = s.blockIds();
        boolean trimBlocks = false;
        for (String bid : src) {
            if (bid != null && !bid.equals(bid.trim())) {
                trimBlocks = true;
                break;
            }
        }
        List<String> normBlocks = src;
        if (trimBlocks) {
            List<String> copy = new ArrayList<>(src.size());
            for (String bid : src) {
                copy.add(bid == null ? null : bid.trim());
            }
            normBlocks = copy;
        }
        if (Objects.equals(s.wakeOn(), normWake) && !trimBlocks) {
            return s;
        }
        return copyStep(
            s, s.range(), s.sprint(), s.direction(), s.itemId(), s.count(), s.hand(), s.clickType(),
            normWake, s.menuOrigin(), s.selfViewId(),
            normBlocks, s.order(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail()
        );
    }

    private static String validateUseItem(PlanStepDto s) {
        if (s.hand() != null && !VALID_HANDS.contains(s.hand().trim().toLowerCase(Locale.ROOT))) {
            return "Invalid use_item hand '" + s.hand() + "'";
        }
        if (s.useTicks() != null && s.useTicks() < 0) {
            return "use_item step '" + s.id() + "' use_ticks must be non-negative";
        }
        Object rawEndMode = s.rawExtras().get("end_mode");
        if (rawEndMode != null) {
            String mode = String.valueOf(rawEndMode).trim().toLowerCase(Locale.ROOT);
            if (mode.isEmpty() || !VALID_USE_END_MODES.contains(mode)) {
                return "Invalid use_item end_mode '" + rawEndMode + "'; expected release|cancel|hold";
            }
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

    private static String validateTeamInvitation(PlanStepDto step) {
        if (!Boolean.TRUE.equals(step.rawExtras().get("owner_authorized")))
            return "Explicit approval from the bound owner is required for this invitation";
        if (!(step.rawExtras().get("invitation_id") instanceof String id)
            || !id.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))
            return "Use the invitation_id from observe(scope=teams)";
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
        return validateClickDuration(s);
    }

    static boolean requiresEmptyHand(PlanStepDto step) {
        return Boolean.TRUE.equals(step.rawExtras().get("empty_hand"));
    }

    private static String validateModifiers(PlanStepDto s) {
        String type = s.type();
        if ("break_block".equals(type) && s.face() != null && !VALID_FACES.contains(s.face().trim().toLowerCase(Locale.ROOT)))
            return "Invalid break_block face";
        if (Boolean.TRUE.equals(s.allowClear()) && !TRAVERSAL_ACTIONS.contains(type)) {
            return type + " step '" + s.id() + "' does not support allow_clear";
        }
        if (s.allowPlace() != null && !TRAVERSAL_ACTIONS.contains(type)) {
            return type + " step '" + s.id() + "' does not support allow_place";
        }
        if (s.rawExtras().containsKey("require_space")
            && (!"place_block".equals(type) || !"up".equalsIgnoreCase(s.face())
                || !(s.rawExtras().get("require_space") instanceof Boolean))) {
            return "require_space needs a boolean on place_block with face=up";
        }
        if (s.rawExtras().containsKey("empty_hand")
            && (!("use_block".equals(type) || "open_container".equals(type)) || !(s.rawExtras().get("empty_hand") instanceof Boolean))) {
            return "empty_hand must be a boolean on use_block or open_container step '" + s.id() + "'";
        }
        if (requiresEmptyHand(s) && ((s.hand() != null && !"main_hand".equalsIgnoreCase(s.hand().trim()))
            || s.itemId() != null || s.itemTag() != null)) {
            return s.type() + " empty_hand=true requires main_hand without item_id or item_tag";
        }
        if (s.rawExtras().containsKey("sneak")) {
            Object rawSneak = s.rawExtras().get("sneak");
            if (!SNEAK_ACTIONS.contains(type)) {
                return type + " step '" + s.id() + "' does not support sneak";
            }
            if (!(rawSneak instanceof Boolean)) {
                return "Invalid sneak '" + rawSneak + "' on " + type + " step '" + s.id() + "'; expected boolean";
            }
        }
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
            if ("skip".equals(normOnFail) && !isSkippableOnFail(type)) {
                return type + " step '" + s.id() + "' does not support on_fail='skip' (supported: "
                    + String.join(", ", SKIPPABLE_ON_FAIL_ACTIONS.stream().sorted().toList()) + ")";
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
        if (s.count() != null) {
            return "harvest_blocks step '" + s.id() + "' does not accept 'count'; use 'max_blocks' (1..64) instead";
        }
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
        boolean hasItemId = s.itemId() != null && !s.itemId().isBlank();
        boolean hasItemTag = s.itemTag() != null && !s.itemTag().isBlank();
        if (!hasItemId && !hasItemTag) {
            return "equip_item step '" + s.id() + "' requires item_id or item_tag";
        }
        if (s.hotbarSlot() != null && (s.hotbarSlot() < 0 || s.hotbarSlot() > 8)) {
            return "equip_item step '" + s.id() + "' hotbar_slot must be in 0..8";
        }
        Object rawSlot = s.rawExtras().get("slot");
        if (rawSlot != null) {
            String slot = String.valueOf(rawSlot).trim().toLowerCase(Locale.ROOT);
            if (slot.isEmpty() || !VALID_EQUIP_SLOTS.contains(slot)) {
                return "Invalid equip_item slot '" + rawSlot + "'; expected mainhand|offhand|head|chest|legs|feet|auto";
            }
        }
        return null;
    }

    private static String validateCollectDrops(PlanStepDto s) {
        if (s.count() != null && (s.count() <= 0 || ((s.itemId() == null || s.itemId().isBlank())
            && (s.itemTag() == null || s.itemTag().isBlank())))) {
            return "collect_drops requires a positive count with item_id or item_tag";
        }
        if (s.radius() != null && (s.radius() < 1 || s.radius() > 16)) {
            return "collect_drops step '" + s.id() + "' radius must be in 1..16";
        }
        if (s.range() != null && s.range() <= 0.0) {
            return "collect_drops step '" + s.id() + "' range must be positive";
        }
        if (s.maxWaitTicks() != null && s.maxWaitTicks() < 0) {
            return "collect_drops step '" + s.id() + "' max_wait_ticks must be non-negative";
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
            : (AUTO_APPROACH_ACTIONS.contains(type) ? Boolean.TRUE : null);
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
            s.recipeId(), s.fuelItemId(), s.entityUuid(), s.entityType(), s.useTicks(),
            wakeOn, s.fromStepRef(), s.allowClear(),
            menuOrigin, selfViewId,
            s.radius(), blockIds, order, s.maxBlocks(), autoApproach, autoEquip, skipIfAir, onFail, s.allowPlace()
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
