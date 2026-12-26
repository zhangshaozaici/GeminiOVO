package io.github.zhangshaozaici.geminiovo.quest;

import com.google.gson.JsonObject;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.fml.ModList;
import javax.annotation.Nullable;
import java.lang.reflect.InvocationTargetException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

public final class QuestBook {
    private static final int MAX_NODES_PER_CHAPTER = 256;

    interface Source {
        @Nullable FtbView open(@Nullable ServerPlayer player) throws ReflectiveOperationException;
    }

    @Nullable private final Source source;
    private final boolean installed;

    QuestBook(Source source) {
        this(true, source);
    }

    private QuestBook(boolean installed, @Nullable Source source) {
        this.source = source;
        this.installed = installed;
    }

    static QuestBook detect(Predicate<String> loaded) {
        if (!loaded.test("ftbquests")) return new QuestBook(false, null);
        try {
            if (loaded.test("ftbteams")) return new QuestBook(FtbView.connect());
        } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {
            // Incompatible optional classes must not affect world startup or ordinary observations.
        }
        return new QuestBook(true, null);
    }

    public static QuestBook detect() {
        return detect(ModList.get()::isLoaded);
    }

    public boolean installed() {
        return installed;
    }

    public boolean available() {
        return source != null;
    }

    public Map<String, Object> observe(@Nullable ServerPlayer player, JsonObject args) {
        if (!installed) return Map.of();
        if (source == null) return Map.of("status", "unsupported");
        try {
            var view = source.open(player);
            if (view == null) return Map.of("status", "not_ready");
            return nodes(args) ? QuestNodes.observe(view, args) : chapters(view, Page.from(args));
        } catch (InvocationTargetException e) {
            return Map.of("status", e.getCause() instanceof LinkageError ? "unsupported" : "not_ready");
        } catch (ReflectiveOperationException | LinkageError e) {
            return Map.of("status", "unsupported");
        } catch (RuntimeException e) {
            return Map.of("status", "not_ready");
        }
    }

    private static Map<String, Object> chapters(FtbView view, Page page) throws ReflectiveOperationException {
        List<?> visible = view.chapters();
        var pins = QuestRewards.selfPins(view);
        List<Map<String, Object>> rows = new ArrayList<>();
        boolean partial = false;
        int index = page.offset();
        while (index < visible.size() && rows.size() < page.limit()) {
            Object chapter = visible.get(index++);
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("id", FtbView.id(chapter));
            FtbView.readTitle(chapter).put(row, "title");
            int completed = 0, started = 0, remaining = 0;
            var quests = view.quests(chapter);
            var tracked = new ArrayList<String>();
            if (quests.size() > MAX_NODES_PER_CHAPTER) {
                row.put("truncated", true);
                partial = true;
            }
            for (Object quest : quests.subList(0, Math.min(quests.size(), MAX_NODES_PER_CHAPTER))) {
                if (!view.visible(quest)) continue;
                if (pins != null && !pins.isEmpty() && pins.contains(FtbView.call(quest, "getId"))
                    && QuestNodes.readable(view, quest)) {
                    if (tracked.size() < 16) tracked.add(FtbView.id(quest));
                    else row.put("tracked_truncated", true);
                }
                if (view.completed(quest)) completed++;
                else if (view.started(quest)) started++;
                else remaining++;
            }
            row.put("completed", completed);
            row.put("in_progress", started);
            row.put("not_started", remaining);
            row.put("tracked", Map.of("self", pins == null ? "unknown" : tracked));
            rows.add(row);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", "ready");
        out.put("progress_scope", "team");
        out.put("chapters", rows);
        out.put("truncated", partial || index < visible.size());
        if (index < visible.size()) out.put("next_offset", index);
        return out;
    }

    record Page(int offset, int limit) {
        static Page from(@Nullable JsonObject args) {
            return new Page(Math.max(0, integer(args, "offset", 0)), Math.max(1, Math.min(integer(args, "limit", 8), 16)));
        }

        private static int integer(@Nullable JsonObject args, String key, int fallback) {
            if (args == null || !args.has(key)) return fallback;
            var value = args.get(key);
            if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()) {
                try {
                    return value.getAsBigDecimal().intValueExact();
                } catch (ArithmeticException | NumberFormatException ignored) {}
            }
            throw new IllegalArgumentException("Expected integer " + key);
        }
    }

    private static boolean nodes(@Nullable JsonObject args) {
        if (args == null || !args.has("kind")) return false;
        var kind = args.get("kind");
        if (kind.isJsonPrimitive() && kind.getAsJsonPrimitive().isString()) {
            if ("nodes".equals(kind.getAsString())) return true;
            if ("chapters".equals(kind.getAsString())) return false;
        }
        throw new IllegalArgumentException("Expected chapters or nodes");
    }

    public static String queryKey(@Nullable JsonObject args) {
        return nodes(args) ? "nodes:" + QuestNodes.Query.from(args) : "chapters:" + Page.from(args);
    }
}
