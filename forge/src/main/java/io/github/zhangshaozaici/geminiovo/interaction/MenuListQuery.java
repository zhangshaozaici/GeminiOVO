package io.github.zhangshaozaici.geminiovo.interaction;

import com.google.gson.JsonObject;
import com.google.gson.annotations.SerializedName;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Query over a known list. The offset is in the filtered results, never a native button number. */
public record MenuListQuery(String source, String query, String itemFilter, int offset, int limit, String listVersion) {
    public record Row(@SerializedName("row_id") String id, String name,
                      @SerializedName("item_id") String itemId, long count) {}

    long pageNumber() { return offset / (long) limit + 1; }

    record Page(Map<String, Object> payload, Map<String, Integer> uniqueRows) {}

    public Map<String, Object> page(List<Row> rows, String version) {
        return filter(rows, version).payload();
    }

    Page filter(List<Row> rows, String version) {
        var out = new LinkedHashMap<String, Object>();
        out.put("source", source);
        if (!listVersion.isEmpty() && !listVersion.equals(version)) {
            out.put("state", "stale");
            return new Page(out, Map.of());
        }
        int matches = 0;
        String idQuery = query.replace(' ', '_');
        var visible = new ArrayList<Row>();
        var indices = new HashMap<String, Integer>();
        for (int i = 0; i < rows.size(); i++) {
            Row row = rows.get(i);
            // Include hidden matches and rows excluded by the filter when deciding uniqueness.
            indices.merge(row.id(), i, (a, b) -> -1);
            if (!itemFilter.isEmpty() && !itemFilter.equals(row.itemId())) continue;
            if (!query.isEmpty() && !row.name().toLowerCase(Locale.ROOT).contains(query)
                && !row.id().toLowerCase(Locale.ROOT).contains(idQuery)) continue;
            if (matches++ >= offset && visible.size() < limit) visible.add(row);
        }
        var unique = new LinkedHashMap<String, Integer>();
        var ambiguous = new ArrayList<String>();
        for (Row row : visible) {
            int index = indices.get(row.id());
            if (index >= 0) unique.put(row.id(), index);
            else if (!ambiguous.contains(row.id())) ambiguous.add(row.id());
        }
        if (!ambiguous.isEmpty()) out.put("ambiguous_row_ids", ambiguous);
        int end = offset + visible.size();
        out.put("state", "ready");
        out.put("list_version", version);
        out.put("page", pageNumber());
        out.put("offset", offset);
        out.put("limit", limit);
        out.put("total", matches);
        out.put("rows", visible);
        out.put("truncated", end < matches);
        if (end < matches) out.put("next_offset", end);
        return new Page(out, unique);
    }

    public static MenuListQuery parse(@Nullable JsonObject args) {
        if (args == null) args = new JsonObject();
        var source = text(args, "source", "menu");
        if (!source.equals("menu") && !source.equals("remote"))
            throw new IllegalArgumentException("Unknown menu_list source");
        int offset = integer(args, "offset", 0);
        int limit = integer(args, "limit", 8);
        if (offset < 0 || limit < 1 || limit > 64)
            throw new IllegalArgumentException("menu_list requires offset >= 0 and limit 1..64");
        return new MenuListQuery(source, text(args, "query", "").toLowerCase(Locale.ROOT),
            text(args, "item_filter", ""), offset, limit, text(args, "list_version", ""));
    }

    private static String text(JsonObject args, String key, String fallback) {
        if (!args.has(key)) return fallback;
        var value = args.get(key);
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString())
            throw new IllegalArgumentException("Expected string " + key);
        return value.getAsString().trim();
    }

    private static int integer(JsonObject args, String key, int fallback) {
        if (!args.has(key)) return fallback;
        var value = args.get(key);
        if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()) {
            try {
                return value.getAsBigDecimal().intValueExact();
            } catch (NumberFormatException | ArithmeticException ignored) {}
        }
        throw new IllegalArgumentException("Expected integer " + key);
    }
}
