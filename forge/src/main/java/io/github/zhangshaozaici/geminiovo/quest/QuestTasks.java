package io.github.zhangshaozaici.geminiovo.quest;

import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.tags.TagKey;
import net.minecraft.world.item.ItemStack;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static io.github.zhangshaozaici.geminiovo.quest.FtbView.call;
import static io.github.zhangshaozaici.geminiovo.quest.QuestNodes.field;

final class QuestTasks {
    private static final List<String> PREDICATE_FIELDS = List.of("condition", "item_id", "tag", "entity_id",
        "dimension", "advancement", "criterion", "craft_only", "screen_only", "consumes_resources", "nbt_required");

    static Map<String, Object> predicate(Map<String, Object> task) {
        var values = new LinkedHashMap<String, Object>();
        for (String key : PREDICATE_FIELDS) if (task.containsKey(key)) values.put(key, task.get(key));
        // A tag's examples are only a preview. For a plain OR filter the complete set
        // of matching IDs is itself the condition. Incomplete sets cannot drive work.
        if ("any_of".equals(task.get("condition")) && !task.containsKey("tag")) {
            values.put("accepted_items", java.util.Set.copyOf((List<?>) task.get("alternatives")));
        }
        return Map.copyOf(values);
    }

    static boolean verifiable(Map<String, Object> task) {
        return task.containsKey("remaining") && !"unknown".equals(task.get("condition"))
            && (task.containsKey("tag") || !task.containsKey("alternatives_truncated"));
    }

    static List<Map<String, Object>> append(FtbView view, Object quest, Map<String, Object> node)
        throws ReflectiveOperationException {
        boolean sequential = (boolean) call(quest, "getRequireSequentialTasks");
        node.put("sequential", sequential);
        var rows = new ArrayList<Map<String, Object>>();
        node.put("tasks", rows);
        for (Object task : (List<?>) call(quest, "getTasksAsList")) {
            if (rows.size() == 12) {
                node.put("tasks_truncated", true);
                break;
            }
            boolean completed = view.completed(task);
            var row = new LinkedHashMap<String, Object>();
            row.put("task_id", FtbView.id(task));
            String type = call(call(task, "getType"), "getTypeId").toString();
            row.put("type", type);
            row.put("completed", completed);
            row.put("optional", call(task, "isOptionalForProgression", view.team()));
            long progress = (long) call(view.team(), "getProgress", task);
            long required = (long) call(task, "getMaxProgress");
            row.put("progress", progress);
            row.put("required", required);
            if (required > 0 && progress >= 0) row.put("remaining", Math.max(required - progress, 0));
            row.put("condition", condition(task, type, row));
            rows.add(row);
            // Match ViewQuestPanel: later sequential tasks are private until this one is complete.
            if (sequential && !completed) break;
        }
        return rows;
    }

    private static String condition(Object task, String type, Map<String, Object> row)
        throws ReflectiveOperationException {
        switch (type) {
            case "ftbquests:item": return item(task, row);
            case "ftbquests:checkmark": return "manual";
            case "ftbquests:kill":
                if (field(task, "entity") instanceof ResourceLocation entity) {
                    row.put("entity_id", entity.toString());
                    return "kill";
                }
                break;
            case "ftbquests:dimension":
                if (field(task, "dimension") instanceof ResourceKey<?> dim) {
                    row.put("dimension", dim.location().toString());
                    return "dimension";
                }
                break;
            case "ftbquests:advancement":
                if (field(task, "advancement") instanceof ResourceLocation name && field(task, "criterion") instanceof String criterion) {
                    row.put("advancement", name.toString());
                    if (!criterion.isBlank()) row.put("criterion", criterion);
                    return "advancement";
                }
                break;
        }
        return "unknown";
    }

    private static String item(Object task, Map<String, Object> row) throws ReflectiveOperationException {
        row.put("consumes_resources", call(task, "consumesResources"));
        row.put("craft_only", call(task, "isOnlyFromCrafting"));
        row.put("screen_only", call(task, "isTaskScreenOnly"));
        ItemStack required = (ItemStack) call(task, "getItemStack");
        if (required.isEmpty()) return "unknown";
        Object matching = Class.forName("dev.ftb.mods.ftbquests.integration.item_filtering.ItemMatchingSystem",
            false, task.getClass().getClassLoader()).getField("INSTANCE").get(null);
        if (!(boolean) call(matching, "isItemFilter", required)) {
            row.put("item_id", BuiltInRegistries.ITEM.getKey(required.getItem()).toString());
            if (required.hasTag() && !(boolean) call(task, "test", new ItemStack(required.getItem()))) {
                row.put("nbt_required", true);
                return "unknown";
            }
            return "item";
        }

        // getValidDisplayItems invokes client creative tabs and enumerates the whole registry.
        // Only probe bounded examples using the task's own server-side predicate.
        var alternatives = new ArrayList<String>();
        var item = required.getItem();
        switch (item.getClass().getName()) {
            case "dev.latvian.mods.itemfilters.item.TagFilterItem" -> {
                var tag = ResourceLocation.tryParse((String) call(item, "getValue", required.copy()));
                if (tag == null) return "unknown";
                row.put("tag", tag.toString());
                var entries = BuiltInRegistries.ITEM.getTag(TagKey.create(Registries.ITEM, tag));
                if (entries.isEmpty()) return "unknown";
                var holders = entries.get();
                for (int i = 0; i < Math.min(8, holders.size()); i++) {
                    addExample(task, new ItemStack(holders.get(i).value()), alternatives);
                }
                if (holders.size() > 8) row.put("alternatives_truncated", true);
            }
            case "dev.latvian.mods.itemfilters.item.ORFilterItem" -> {
                Object inv = item.getClass().getMethod("getInventory", ItemStack.class).invoke(null, required.copy());
                var items = (List<?>) call(inv, "getItems");
                for (int i = 0; i < Math.min(16, items.size()); i++) {
                    var option = (ItemStack) items.get(i);
                    if (!option.isEmpty() && !(boolean) call(matching, "isItemFilter", option)) {
                        int matched = alternatives.size();
                        addExample(task, new ItemStack(option.getItem()), alternatives);
                        if (option.hasTag() || alternatives.size() == matched) row.put("alternatives_truncated", true);
                    } else if (!option.isEmpty()) row.put("alternatives_truncated", true);
                }
                if (items.size() > 16) row.put("alternatives_truncated", true);
            }
            default -> { return "unknown"; }
        }
        if (alternatives.isEmpty()) return "unknown";
        row.put("alternatives", alternatives);
        return "any_of";
    }

    private static void addExample(Object task, ItemStack stack, List<String> examples) throws ReflectiveOperationException {
        if ((boolean) call(task, "test", stack)) examples.add(BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
    }
}
