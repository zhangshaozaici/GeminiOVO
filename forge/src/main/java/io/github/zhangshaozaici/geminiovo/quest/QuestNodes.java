package io.github.zhangshaozaici.geminiovo.quest;

import com.google.gson.JsonObject;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.stream.Stream;

import static io.github.zhangshaozaici.geminiovo.quest.FtbView.call;
import static io.github.zhangshaozaici.geminiovo.quest.FtbView.id;

final class QuestNodes {
    record Query(String chapterId, String questId, String search, boolean full, QuestBook.Page page) {
        static Query from(JsonObject args) {
            String chapter = code(args, "chapter_id");
            String quest = code(args, "quest_id");
            String search = string(args, "query").toLowerCase(Locale.ROOT);
            if (search.length() > 160) throw new IllegalArgumentException("Quest query too long");
            String detail = string(args, "detail").toLowerCase(Locale.ROOT);
            if (!detail.isEmpty() && !detail.equals("summary") && !detail.equals("full")) {
                throw new IllegalArgumentException("Expected summary or full");
            }
            return new Query(chapter, quest, search, detail.equals("full"), QuestBook.Page.from(args));
        }

        private static String code(JsonObject args, String key) {
            String code = string(args, key).toUpperCase(Locale.ROOT);
            if (args.has(key) && !code.matches("[0-9A-F]{16}")) throw new IllegalArgumentException("Invalid " + key);
            return code;
        }

        private static String string(JsonObject args, String key) {
            if (!args.has(key)) return "";
            var value = args.get(key);
            if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
                throw new IllegalArgumentException("Expected string " + key);
            }
            return value.getAsString().trim();
        }
    }

    static Map<String, Object> observe(FtbView view, JsonObject args) throws ReflectiveOperationException {
        var query = Query.from(args);
        var nodes = new ArrayList<Map<String, Object>>();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", "ready");
        out.put("progress_scope", "team");
        out.put("nodes", nodes);
        out.put("truncated", false);
        int limit = Math.min(query.page.limit(), query.full ? 2 : 16);
        int skip = query.page.offset();
        if (!query.questId.isEmpty()) {
            Object quest = find(view, query.questId);
            if (quest != null && skip == 0 && (query.chapterId.isEmpty()
                || query.chapterId.equals(id(call(quest, "getQuestChapter")))) && matches(view, quest, query.search)) {
                nodes.add(node(view, quest, query.full));
            }
            return out;
        }
        int scanned = 0;
        for (Object chapter : view.chapters()) {
            if (!query.chapterId.isEmpty() && !query.chapterId.equals(id(chapter))) continue;
            for (Object quest : view.quests(chapter)) {
                if (++scanned > 512) {
                    out.put("truncated", true);
                    out.put("scan_limited", true);
                    out.put("narrow_by", query.chapterId.isEmpty() ? "chapter_id" : "quest_id");
                    return out;
                }
                if (!view.visible(quest) || !matches(view, quest, query.search)) continue;
                if (skip-- > 0) continue;
                if (nodes.size() >= limit) {
                    out.put("truncated", true);
                    out.put("next_offset", query.page.offset() + nodes.size());
                    return out;
                }
                nodes.add(node(view, quest, query.full));
            }
        }
        return out;
    }

    // Resolve exact IDs in FTB's current index. Reapply both chapter and node visibility here:
    // isVisible() on a quest alone doesn't protect an always-invisible chapter.
    private static Object find(FtbView view, String code) throws ReflectiveOperationException {
        Object quest = call(view.file(), "getQuest", Long.parseUnsignedLong(code, 16));
        return quest != null && visibleQuest(view, quest) ? quest : null;
    }

    private static boolean visibleQuest(FtbView view, Object quest) throws ReflectiveOperationException {
        if (!view.visible(quest)) return false;
        Object chapter = call(quest, "getQuestChapter");
        if (!(boolean) call(chapter, "isValid") || !(boolean) call(chapter, "hasAnyVisibleChildren")) return false;
        // In FTB 2001.4.21 the visible child above already satisfies Chapter.isVisible's
        // anyMatch. Only the unconditional chapter veto remains. Do not rescan its siblings.
        return view.verified2001_4_21() ? !(boolean) call(chapter, "isAlwaysInvisible") : view.visible(chapter);
    }

    private static boolean chapterVisible(FtbView view, Object chapter) throws ReflectiveOperationException {
        return (boolean) call(chapter, "hasAnyVisibleChildren") && view.visible(chapter);
    }

    private static boolean canProgress(FtbView view, Object quest, boolean completed)
        throws ReflectiveOperationException {
        return !completed && !(boolean) call(view.team(), "isLocked") && (boolean) call(view.team(), "canStartTasks", quest);
    }

    static boolean readable(FtbView view, Object quest) throws ReflectiveOperationException {
        return !(boolean) call(quest, "hideDetailsUntilStartable") || (boolean) call(view.team(), "canStartTasks", quest);
    }

    private static boolean matches(FtbView view, Object quest, String text) throws ReflectiveOperationException {
        return text.isEmpty() || ((boolean) call(quest, "isSearchable", view.team()) && readable(view, quest)
            && QuestText.title(quest).text().toLowerCase(Locale.ROOT).contains(text));
    }

    private static Map<String, Object> node(FtbView view, Object quest, boolean full)
        throws ReflectiveOperationException {
        var node = new LinkedHashMap<String, Object>();
        node.put("quest_id", id(quest));
        node.put("chapter_id", id(call(quest, "getQuestChapter")));
        node.put("visible", true);
        node.put("started", view.started(quest));
        boolean completed = view.completed(quest);
        node.put("completed", completed);
        node.put("dependencies_met", call(view.team(), "areDependenciesComplete", quest));
        node.put("can_progress", canProgress(view, quest, completed));
        if (!readable(view, quest)) {
            node.put("details_hidden", true);
            return node;
        }
        QuestText.title(quest).put(node, "title");
        QuestRewards.appendTracking(view, quest, node);
        if (full) detail(view, quest, node);
        return node;
    }

    private static void detail(FtbView view, Object quest, Map<String, Object> node) throws ReflectiveOperationException {
        node.put("progression_mode", call(call(quest, "getProgressionMode"), "getId"));
        node.put("optional", call(quest, "isOptionalForProgression", view.team()));
        node.put("exclusive", call(quest, "isExclusiveQuest"));
        node.put("excluded", call(view.team(), "isExcludedByOtherQuestline", quest));
        boolean repeatable = (boolean) call(quest, "canBeRepeated");
        node.put("repeatable", repeatable);
        if (repeatable) node.put("cooldown_ms", call(view.team(), "getMilliSecondsUntilRepeatable", quest));
        // 2001.4 exposes the actual dependency verdict but no getter for the configured one/all rule.
        Object rule = field(quest, "dependencyRequirement");
        node.put("dependency_rule", rule == null ? "unknown" : call(rule, "getId"));
        int min = (int) call(quest, "getMinRequiredDependencies");
        if (min > 0) node.put("min_required_dependencies", min);
        links(view, quest, node, true);
        links(view, quest, node, false);
        QuestText.describe(quest, node);
        QuestTasks.append(view, quest, node);
        QuestRewards.append(view, quest, node);
    }

    static Object field(Object target, String name) {
        try {
            var field = target.getClass().getDeclaredField(name);
            if (field.trySetAccessible()) return field.get(target);
        } catch (ReflectiveOperationException | SecurityException ignored) {}
        return null;
    }

    private static void links(FtbView view, Object quest, Map<String, Object> node, boolean before)
        throws ReflectiveOperationException {
        String key = before ? "dependencies" : "dependants";
        if ((boolean) call(quest, before ? "shouldHideDependencyLines" : "shouldHideDependentLines")) return;
        var links = new ArrayList<Map<String, Object>>();
        node.put(key, links);
        // In 2001.4.21 getDependants resolves the entire set before returning. Resolve
        // the same IDs lazily, then apply the same validity and visibility checks.
        Object ids = !before && view.verified2001_4_21() ? field(quest, "dependantIDs") : null;
        try (Stream<?> targets = before ? (Stream<?>) call(quest, "streamDependencies")
            : ids instanceof java.util.Set<?> set ? set.stream() : ((Collection<?>) call(quest, "getDependants")).stream()) {
            int scanned = 0;
            for (var it = targets.iterator(); it.hasNext();) {
                if (++scanned > 64) {
                    node.put(key + "_truncated", true);
                    break;
                }
                Object other = it.next();
                if (ids instanceof java.util.Set<?>) {
                    other = call(view.file(), "get", other);
                    if (other == null || !(boolean) call(other, "isValid")) continue;
                }
                String type = (String) call(call(other, "getObjectType"), "getId");
                if (type.equals("quest")) {
                    if (!visibleQuest(view, other)
                        || !readable(view, other)
                        || (boolean) call(other, before ? "shouldHideDependentLines" : "shouldHideDependencyLines")) continue;
                } else if (!type.equals("chapter") || !chapterVisible(view, other)) continue;
                if (links.size() == 12) {
                    node.put(key + "_truncated", true);
                    break;
                }
                links.add(Map.of(type + "_id", id(other), "started", view.started(other),
                    "completed", view.completed(other)));
            }
        }
    }

    // Sample several chapters before returning to a long line. Never enumerate the whole book at idle.
    static List<Map<String, Object>> candidates(FtbView view, int limit) throws ReflectiveOperationException {
        if (limit <= 0 || (boolean) call(view.team(), "isLocked")) return List.of();
        var results = new ArrayList<Map<String, Object>>();
        var chapters = new ArrayList<java.util.Iterator<?>>();
        int budget = 32;
        pages:
        for (Object group : (List<?>) call(view.file(), "getChapterGroups")) {
            if (--budget < 0) break;
            for (Object chapter : (List<?>) call(group, "getChapters")) {
                if (--budget < 0) break pages;
                chapters.add(view.quests(chapter).iterator());
            }
        }
        int examined = 0;
        while (!chapters.isEmpty()) {
            for (var pagesLeft = chapters.iterator(); pagesLeft.hasNext();) {
                var tasks = pagesLeft.next();
                if (!tasks.hasNext()) {
                    pagesLeft.remove();
                    continue;
                }
                if (++examined > 64) return results;
                Object quest = tasks.next();
                if (!visibleQuest(view, quest)) continue;
                var candidate = candidate(view, quest);
                if (!candidate.isEmpty()) results.add(candidate);
                if (results.size() >= Math.min(limit, 4)) return results;
            }
        }
        return results;
    }

    // A local read keeps every visible task, including completed tasks. Only the controller
    // projection needs labels, pins or a short list of gaps.
    static Map<String, Object> candidate(FtbView view, String questId) throws ReflectiveOperationException {
        if (questId == null || !questId.matches("[0-9a-fA-F]{16}")) return Map.of();
        Object quest = find(view, questId);
        return quest == null ? Map.of() : candidate(view, quest);
    }

    private static Map<String, Object> candidate(FtbView view, Object quest) throws ReflectiveOperationException {
        if (!canProgress(view, quest, view.completed(quest))) return Map.of();
        var node = new LinkedHashMap<String, Object>();
        var tasks = QuestTasks.append(view, quest, node);
        if (node.containsKey("tasks_truncated") || tasks.stream().anyMatch(row ->
            !row.containsKey("remaining") || "unknown".equals(row.get("condition")))) return Map.of();
        if (tasks.stream().filter(QuestNodes::missing).limit(4)
            .noneMatch(row -> !"manual".equals(row.get("condition")))) return Map.of();
        node.put("quest_id", id(quest));
        node.put("chapter_id", id(call(quest, "getQuestChapter")));
        node.put("dependencies_met", call(view.team(), "areDependenciesComplete", quest));
        node.put("can_progress", true);
        return node;
    }

    private static boolean missing(Map<String, Object> row) {
        return Boolean.FALSE.equals(row.get("completed")) && row.get("remaining") instanceof Long count && count > 0;
    }

    static Map<String, Object> project(FtbView view, QuestDirections.Requirements expected)
        throws ReflectiveOperationException {
        Object quest = find(view, expected.questId());
        if (quest == null) return Map.of();
        var node = candidate(view, quest);
        if (node.isEmpty() || !expected.equals(QuestDirections.Requirements.from(node))) return Map.of();
        var gaps = QuestDirections.taskRows(node).stream().filter(QuestNodes::missing).toList();
        if (gaps.size() > 4) node.put("tasks_truncated", true);
        node.put("tasks", gaps.subList(0, Math.min(4, gaps.size())));
        QuestText.title(quest).put(node, "title");
        QuestRewards.appendTracking(view, quest, node);
        return node;
    }
}
