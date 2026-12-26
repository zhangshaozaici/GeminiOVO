package io.github.zhangshaozaici.geminiovo.quest;

import io.github.zhangshaozaici.geminiovo.perception.BlockHistory;
import net.minecraft.server.level.ServerPlayer;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Game-thread reads for a waiting controller. Offers hold only scoped values, never FTB objects. */
public final class QuestDirections {
    private static final int LIMIT = 4;
    private final QuestBook book;

    public QuestDirections(QuestBook book) {
        this.book = book;
    }

    public record Scope(BlockHistory.Scope identity, long policyVersion, long epoch, long intentVersion) {}
    public record TaskProgress(String id, String type, boolean optional, boolean completed, long progress, long required,
                               Map<String, Object> condition) {}

    // FTB can edit a task in place without changing the file's identity. Compare actual
    // predicates as well as progress, independently of titles, pins and display examples.
    public record Requirements(String questId, String chapterId, boolean sequential, boolean dependenciesMet,
                               List<TaskProgress> tasks) {
        static Requirements from(Map<String, Object> facts) {
            var progress = taskRows(facts).stream().map(row -> new TaskProgress(
                (String) row.get("task_id"), (String) row.get("type"), (boolean) row.get("optional"),
                (boolean) row.get("completed"), (long) row.get("progress"), (long) row.get("required"),
                QuestTasks.predicate(row))).toList();
            return new Requirements((String) facts.get("quest_id"), (String) facts.get("chapter_id"),
                (boolean) facts.get("sequential"), (boolean) facts.get("dependencies_met"), progress);
        }
    }

    @SuppressWarnings("unchecked")
    static List<Map<String, Object>> taskRows(Map<String, Object> facts) {
        return (List<Map<String, Object>>) facts.get("tasks");
    }

    public record Selection(Scope scope, long accessVersion, Requirements candidate) {
        public String questId() {
            return candidate.questId();
        }
    }

    public record Offer(Scope scope, long accessVersion, List<Requirements> candidates, @Nullable String direction) {
        public Offer continuing(@Nullable Selection selection) {
            return new Offer(scope, accessVersion, candidates, selection == null ? null : selection.questId());
        }

        @Nullable public Selection select(@Nullable String questId) {
            for (var row : candidates) {
                if (row.questId().equals(questId)) return new Selection(scope, accessVersion, row);
            }
            return null;
        }
    }

    public boolean current(ServerPlayer player, Scope scope, Selection selection) {
        if (!selection.scope.equals(scope)) return false;
        try {
            var view = book.open(player);
            if (view == null || book.directionVersion(view) != selection.accessVersion) return false;
            var facts = QuestNodes.candidate(view, selection.questId());
            return !facts.isEmpty() && selection.candidate.equals(Requirements.from(facts));
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return false;
        }
    }

    @Nullable public Offer offer(ServerPlayer player, Scope scope, @Nullable Offer previous, boolean sameScene) {
        try {
            var view = book.open(player);
            if (view == null) return null;
            long access = book.directionVersion(view);
            var options = new LinkedHashMap<String, Requirements>();
            String direction = null;
            if (previous != null && scope.equals(previous.scope) && previous.accessVersion == access
                && previous.direction != null) {
                var target = QuestNodes.candidate(view, previous.direction);
                if (!target.isEmpty()) {
                    // While waiting after a fruitless attempt, recheck only this target.
                    var required = Requirements.from(target);
                    if (sameScene && previous.candidates.contains(required)) return previous;
                    direction = previous.direction;
                    options.put(direction, required);
                }
            }
            for (long id : QuestRewards.pinnedIds(view)) {
                var choice = QuestNodes.candidate(view, "%016X".formatted(id));
                if (!choice.isEmpty()) {
                    options.put((String) choice.get("quest_id"), Requirements.from(choice));
                    break;
                }
            }
            for (var choice : QuestNodes.candidates(view, LIMIT)) {
                options.putIfAbsent((String) choice.get("quest_id"), Requirements.from(choice));
                if (options.size() == LIMIT) break;
            }
            return options.isEmpty() ? null : new Offer(scope, access, List.copyOf(options.values()), direction);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return null;
        }
    }

    /** Project only into this controller's response. Replaying an event cannot replay lost visibility. */
    public Map<String, Object> visible(ServerPlayer player, Scope scope, Offer offer) {
        if (!offer.scope.equals(scope)) return Map.of();
        try {
            var view = book.open(player);
            if (view == null || book.directionVersion(view) != offer.accessVersion) return Map.of();
            var visible = new ArrayList<Map<String, Object>>();
            for (var row : offer.candidates) {
                var current = QuestNodes.project(view, row);
                if (!current.isEmpty()) visible.add(current);
            }
            if (visible.isEmpty()) return Map.of();
            if (offer.direction != null && visible.stream().anyMatch(row -> offer.direction.equals(row.get("quest_id"))))
                return Map.of("candidates", visible, "direction", offer.direction);
            return Map.of("candidates", visible);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return Map.of();
        }
    }
}
