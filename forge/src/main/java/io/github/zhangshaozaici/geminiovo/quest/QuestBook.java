package io.github.zhangshaozaici.geminiovo.quest;

import com.google.gson.JsonObject;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.fml.ModList;
import javax.annotation.Nullable;
import java.lang.ref.WeakReference;
import java.lang.reflect.InvocationTargetException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.BitSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Predicate;

public final class QuestBook {
    private static final int MAX_NODES_PER_CHAPTER = 256;

    interface Source {
        @Nullable FtbView open(@Nullable ServerPlayer player) throws ReflectiveOperationException;
    }

    @Nullable private final Source source;
    private final boolean installed;
    @Nullable private AccessIdentity previous;
    private long version;
    private long directionVersion;

    // Weak identity checks neither retain an old world nor rely on a colliding identity hash.
    private record AccessIdentity(WeakReference<Object> file, WeakReference<Object> definition,
                                  WeakReference<Object> team, UUID viewer, FtbView.Access access) {
        AccessIdentity(FtbView view) {
            this(new WeakReference<>(view.file()), new WeakReference<>(view.definition()),
                new WeakReference<>(view.team()), view.viewer(), view.access());
        }

        boolean sameScope(FtbView view) {
            return file.refersTo(view.file()) && definition.refersTo(view.definition()) && team.refersTo(view.team())
                && Objects.equals(viewer, view.viewer());
        }
    }

    long accessVersion(FtbView view) {
        boolean scopeChanged = previous == null || !previous.sameScope(view);
        if (scopeChanged || !Objects.equals(previous.access, view.access())) {
            // Claim restrictions invalidate reward reads but cannot interrupt unrelated work.
            if (scopeChanged || previous.access == null || !previous.access.sameProgressAccess(view.access())) {
                directionVersion++;
            }
            previous = new AccessIdentity(view);
            version++;
        }
        return version;
    }

    long directionVersion(FtbView view) {
        accessVersion(view);
        return directionVersion;
    }

    public void invalidate() {
        previous = null;
    }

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

    @Nullable FtbView open(@Nullable ServerPlayer player) throws ReflectiveOperationException {
        try {
            var view = source == null ? null : source.open(player);
            if (view == null) invalidate();
            return view;
        } catch (ReflectiveOperationException | LinkageError | RuntimeException e) {
            invalidate();
            throw e;
        }
    }

    public Map<String, Object> observe(@Nullable ServerPlayer player, JsonObject args) {
        return read(player, args).payload();
    }

    /** Only payload goes on the wire. Use the matching epoch for this exact read's delta identity. */
    public record Read(Map<String, Object> payload, long accessVersion, String deltaEpoch) {
        public static Read notReady() {
            return unavailable("not_ready");
        }
    }

    public Read read(@Nullable ServerPlayer player, JsonObject args) {
        if (!installed) return new Read(Map.of(), 0, "");
        if (source == null) return unavailable("unsupported");
        try {
            var view = open(player);
            if (view == null) return Read.notReady();
            long access = accessVersion(view);
            if (nodes(args)) return new Read(QuestNodes.observe(view, args), access, Long.toString(access));
            var visible = new BitSet();
            var payload = chapters(view, Page.from(args), visible);
            return new Read(payload, access, access + ":" + Base64.getEncoder().encodeToString(visible.toByteArray()));
        } catch (InvocationTargetException e) {
            return unavailable(e.getCause() instanceof LinkageError ? "unsupported" : "not_ready");
        } catch (ReflectiveOperationException | LinkageError e) {
            return unavailable("unsupported");
        } catch (RuntimeException e) {
            return unavailable("not_ready");
        }
    }

    private static Read unavailable(String status) {
        return new Read(Map.of("status", status), 0, "");
    }

    private static Map<String, Object> chapters(FtbView view, Page page, BitSet visibility) throws ReflectiveOperationException {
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
            // At most 16 x 256 bits. The same totals may describe an entirely different visible subset.
            int slot = rows.size() * MAX_NODES_PER_CHAPTER - 1;
            for (Object quest : quests.subList(0, Math.min(quests.size(), MAX_NODES_PER_CHAPTER))) {
                slot++;
                if (!view.visible(quest)) continue;
                visibility.set(slot);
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

    public static final String ID_PATTERN = "^[0-9A-Fa-f]{16}$";

    public static String parseId(JsonObject args, String field) {
        if (!args.has(field)) return "";
        var id = args.get(field);
        if (!id.isJsonPrimitive() || !id.getAsJsonPrimitive().isString() || !id.getAsString().matches(ID_PATTERN)) {
            throw new IllegalArgumentException("Expected a 16-digit hexadecimal " + field);
        }
        return id.getAsString().toUpperCase(java.util.Locale.ROOT);
    }

    public static String queryKey(@Nullable JsonObject args) {
        return nodes(args) ? "nodes:" + QuestNodes.Query.from(args) : "chapters:" + Page.from(args);
    }
}
