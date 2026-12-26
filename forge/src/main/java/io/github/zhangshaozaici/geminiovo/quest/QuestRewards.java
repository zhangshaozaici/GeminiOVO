package io.github.zhangshaozaici.geminiovo.quest;

import javax.annotation.Nullable;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Set;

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
        node.put("tracking", Map.of("self", pins == null ? "unknown" : pins.contains(FtbView.call(quest, "getId"))));
    }
}
