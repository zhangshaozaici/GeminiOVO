package io.github.zhangshaozaici.geminiovo.quest;

import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.item.ItemStack;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import static io.github.zhangshaozaici.geminiovo.quest.FtbView.call;

final class QuestRewards {
    // FTB 2001.4's pin getters create missing records. Only consult an existing entry for this
    // player. Team membership alone does not grant permission to read anyone else's pins.
    @Nullable static Set<?> selfPins(FtbView view) {
        if (view.viewer() == null) return null;
        if (!(QuestNodes.field(view.team(), "perPlayerData") instanceof Map<?, ?> data)) return null;
        Object playerData = data.get(view.viewer());
        return playerData != null && QuestNodes.field(playerData, "pinnedQuests") instanceof Set<?> pins
            ? Collections.unmodifiableSet(pins) : null;
    }

    // Internal scan seeds only. Resolve each ID in the current file and check visibility before use.
    static List<Long> pinnedIds(FtbView view) {
        var pins = selfPins(view);
        return pins == null ? List.of() : pins.stream().limit(16).filter(Long.class::isInstance)
            .map(Long.class::cast).toList();
    }

    static void appendTracking(FtbView view, Object quest, Map<String, Object> node)
        throws ReflectiveOperationException {
        var pins = selfPins(view);
        node.put("tracking", Map.of("self", pins == null ? "unknown" : pins.contains(call(quest, "getId"))));
    }

    static void append(FtbView view, Object quest, Map<String, Object> node)
        throws ReflectiveOperationException {
        var rows = new ArrayList<Map<String, Object>>();
        if ((boolean) call(view.team(), "areRewardsBlocked")) node.put("rewards_blocked", true);
        int scanned = 0;
        for (Object reward : (Collection<?>) call(quest, "getRewards")) {
            if (++scanned > 64) {
                node.put("rewards_truncated", true);
                break;
            }
            // The ordinary FTB ViewQuestPanel shows neither blocked nor invisible rewards.
            // Check each reward because some explicitly ignore the team's block.
            if ((boolean) call(view.team(), "isRewardBlocked", reward)) continue;
            String auto = ((Enum<?>) call(reward, "getAutoClaimType")).name();
            if (auto.equals("INVISIBLE")) continue;
            if (rows.size() == 12) {
                node.put("rewards_truncated", true);
                break;
            }
            var row = new LinkedHashMap<String, Object>();
            row.put("reward_id", FtbView.id(reward));
            String type = call(call(reward, "getType"), "getTypeId").toString();
            row.put("type", type);
            if ("ftbquests:item".equals(type) && call(reward, "getItem") instanceof ItemStack item && !item.isEmpty()) {
                row.put("item_id", BuiltInRegistries.ITEM.getKey(item.getItem()).toString());
                row.put("count", call(reward, "getCount"));
            }
            row.put("scope", (boolean) call(reward, "isTeamReward") ? "team" : "self");
            row.put("auto_claim", auto.toLowerCase(Locale.ROOT));
            row.put("state", state(view, reward, type));
            rows.add(row);
        }
        node.put("rewards", rows);
    }

    private static String state(FtbView view, Object reward, String type) {
        if (view.viewer() == null) return "unknown";
        try {
            if (!(call(view.team(), "getClaimType", view.viewer(), reward) instanceof Enum<?> claim)) return "unknown";
            return switch (claim.name()) {
                case "CLAIMED" -> "claimed";
                case "CAN_CLAIM" -> {
                    if ((boolean) call(view.team(), "isLocked")) yield "restricted";
                    if ("ftbquests:choice".equals(type) && !hasChoice(reward)) yield "unknown";
                    yield "claimable";
                }
                case "CANT_CLAIM" -> "restricted";
                default -> "unknown";
            };
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return "unknown";
        }
    }

    private static boolean hasChoice(Object reward) throws ReflectiveOperationException {
        // RandomReward.getTable() clears an invalid table. Inspect the existing reference in
        // ChoiceReward's parent without resolving, drawing or claiming any entries.
        var field = reward.getClass().getSuperclass().getDeclaredField("table");
        if (!field.trySetAccessible()) return false;
        Object table = field.get(reward);
        return table != null && (boolean) call(table, "isValid")
            && !((List<?>) call(table, "getWeightedRewards")).isEmpty();
    }
}
