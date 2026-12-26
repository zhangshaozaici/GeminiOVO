package io.github.zhangshaozaici.geminiovo.quest;

import com.google.gson.JsonParser;
import net.minecraft.locale.Language;
import net.minecraft.world.item.ItemStack;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static io.github.zhangshaozaici.geminiovo.quest.FtbView.call;

/** Read only plain text and simple translations. Never resolve a pack-supplied link or client widget. */
record QuestText(String text, String status) {
    private static final Pattern FIELD = Pattern.compile("\\{([^{}]*)}");
    private static final Pattern UNSAFE = Pattern.compile(
        "(?i)[{}]|(?<![0-9a-f])[0-9a-f]{16}(?![0-9a-f])|(?:ftbquests|quest|chapter|https?|command):|clickEvent|hoverEvent");
    private static final Pattern FORMAT = Pattern.compile("(?i)[&§][0-9a-fklmnor]");

    static QuestText title(Object obj) throws ReflectiveOperationException {
        String raw = (String) call(obj, "getRawTitle");
        if (!raw.isBlank()) return line(raw, 160);
        // An untitled quest inherits its first task. FTB's normal getTitle() uses client I18n.
        List<?> tasks = (List<?>) call(obj, "getTasksAsList");
        if (tasks.isEmpty()) return new QuestText("", "unknown");
        Object first = tasks.get(0);
        String name = (String) call(first, "getRawTitle");
        if (!name.isBlank()) return line(name, 160);
        String type = call(call(first, "getType"), "getTypeId").toString();
        if ("ftbquests:item".equals(type)) {
            ItemStack stack = (ItemStack) call(first, "getItemStack");
            if (!stack.isEmpty()) return line("{" + stack.getDescriptionId() + "}", 160);
        }
        return new QuestText(type, "derived");
    }

    void put(Map<String, Object> row, String key) {
        if (!text.isEmpty()) row.put(key, text);
        if (!status.isEmpty()) row.put(key + "_status", status);
    }

    static void describe(Object quest, Map<String, Object> node) throws ReflectiveOperationException {
        if (!Boolean.TRUE.equals(node.get("completed")) && (boolean) call(call(quest, "getHideTextUntilComplete"), "get", false)) {
            node.put("description_status", "hidden");
            return;
        }
        String subtitle = (String) call(quest, "getRawSubtitle");
        if (!subtitle.isBlank()) line(subtitle, 160).put(node, "subtitle");
        List<?> raw = (List<?>) call(quest, "getRawDescription");
        if (raw.isEmpty()) return;
        var lines = new ArrayList<String>();
        int left = 1024;
        for (int i = 0; i < raw.size(); i++) {
            if (left == 0 || i == 12) {
                node.put("description_truncated", true);
                break;
            }
            var line = line((String) raw.get(i), left);
            if ("truncated".equals(line.status)) node.put("description_truncated", true);
            else if ("unknown".equals(line.status)) node.put("description_status", "unknown");
            else if (!line.status.isEmpty()) node.putIfAbsent("description_status", line.status);
            if (!line.text.isEmpty()) lines.add(line.text);
            left -= line.text.codePointCount(0, line.text.length());
        }
        node.put("description", lines);
    }

    static QuestText line(String raw, int max) {
        if (raw.length() > 2048) return new QuestText("", "truncated");
        raw = raw.strip();
        // JSON click/hover labels can themselves reveal hidden titles. Reject the whole component.
        if (raw.matches("(?s)[{\\[]\\s*\".*")) {
            try {
                var json = JsonParser.parseString(raw).getAsJsonObject();
                if (json.size() != 1 || (!json.has("text") && !json.has("translate"))) {
                    return new QuestText("", "unknown");
                }
                raw = json.has("text") ? json.get("text").getAsString() : "{" + json.get("translate").getAsString() + "}";
            } catch (RuntimeException malformed) {
                return new QuestText("", "unknown");
            }
        }
        String status = "";
        var out = new StringBuilder();
        var fields = FIELD.matcher(raw);
        while (fields.find()) {
            String key = fields.group(1);
            if (!key.matches("[A-Za-z0-9_.-]+") || UNSAFE.matcher(key).find()) {
                status = "unknown";
                fields.appendReplacement(out, "");
            } else {
                var language = Language.getInstance();
                if (!language.has(key) && status.isEmpty()) status = "untranslated";
                fields.appendReplacement(out, Matcher.quoteReplacement(language.getOrDefault(key)));
            }
        }
        String value = FORMAT.matcher(fields.appendTail(out)).replaceAll("").strip();
        if (UNSAFE.matcher(value).find()) return new QuestText("", "unknown");
        if (value.isEmpty()) return new QuestText("", "unknown");
        if (value.codePointCount(0, value.length()) > max) {
            return new QuestText(value.substring(0, value.offsetByCodePoints(0, max)), "truncated");
        }
        return new QuestText(value, status);
    }
}
