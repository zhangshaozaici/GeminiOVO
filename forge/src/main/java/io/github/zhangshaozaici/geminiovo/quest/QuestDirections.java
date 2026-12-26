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
    public record Selection(Scope scope, long accessVersion, Map<String, Object> candidate) {
        public String questId() {
            return (String) candidate.get("quest_id");
        }
    }

    public record Offer(Scope scope, long accessVersion, List<Map<String, Object>> candidates,
                        @Nullable String direction) {
        public Offer continuing(@Nullable Selection selection) {
            return new Offer(scope, accessVersion, candidates, selection == null ? null : selection.questId());
        }

        @Nullable public Selection select(@Nullable String questId) {
            if (questId == null) return null;
            for (var row : candidates) {
                if (questId.equals(row.get("quest_id"))) return new Selection(scope, accessVersion, requirements(row));
            }
            return null;
        }
    }

    // A pin helps pick a route but does not change the work that remains.
    private static Map<String, Object> requirements(Map<String, Object> row) {
        var required = new LinkedHashMap<>(row);
        required.remove("tracking");
        return Map.copyOf(required);
    }

    public boolean current(ServerPlayer player, Scope scope, Selection selection) {
        if (!selection.scope.equals(scope)) return false;
        try {
            var view = book.open(player);
            return view != null && book.directionVersion(view) == selection.accessVersion
                && selection.candidate.equals(requirements(QuestNodes.candidate(view, selection.questId())));
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return false;
        }
    }

    @Nullable public Offer offer(ServerPlayer player, Scope scope, @Nullable Offer previous, boolean sameScene) {
        try {
            var view = book.open(player);
            if (view == null) return null;
            long access = book.directionVersion(view);
            var options = new LinkedHashMap<String, Map<String, Object>>();
            String direction = null;
            if (previous != null && scope.equals(previous.scope) && previous.accessVersion == access
                && previous.direction != null) {
                var target = QuestNodes.candidate(view, previous.direction);
                if (!target.isEmpty()) {
                    // While waiting after a fruitless attempt, recheck only this target.
                    if (sameScene && previous.candidates.contains(target)) return previous;
                    direction = previous.direction;
                    options.put(direction, target);
                }
            }
            for (long id : QuestRewards.pinnedIds(view)) {
                var choice = QuestNodes.candidate(view, "%016X".formatted(id));
                if (!choice.isEmpty()) {
                    options.put((String) choice.get("quest_id"), choice);
                    break;
                }
            }
            for (var choice : QuestNodes.candidates(view, LIMIT)) {
                options.putIfAbsent((String) choice.get("quest_id"), choice);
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
                if (row.equals(QuestNodes.candidate(view, (String) row.get("quest_id")))) visible.add(row);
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
