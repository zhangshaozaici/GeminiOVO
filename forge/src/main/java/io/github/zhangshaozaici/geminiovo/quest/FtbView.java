package io.github.zhangshaozaici.geminiovo.quest;

import net.minecraft.locale.Language;
import net.minecraft.server.level.ServerPlayer;

import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** A single game-thread read. Never keep these objects across reads or expose them to the planner. */
record FtbView(Object file, Object team, ServerPlayer player) {
    static QuestBook.Source connect() throws ReflectiveOperationException {
        // Probe the read-only contract once, without initializing an optional mod or retaining world data.
        var loader = FtbView.class.getClassLoader();
        String pkg = "dev.ftb.mods.ftbquests.quest.";
        Class<?> serverFile = Class.forName(pkg + "ServerQuestFile", false, loader);
        Class<?> teamData = Class.forName(pkg + "TeamData", false, loader);
        Class<?> questObject = Class.forName(pkg + "QuestObject", false, loader);
        Class<?> teams = Class.forName("dev.ftb.mods.ftbteams.api.FTBTeamsAPI", false, loader);
        var instance = serverFile.getField("INSTANCE");
        var server = serverFile.getField("server");
        var api = teams.getMethod("api");
        var managerType = api.getReturnType().getMethod("getManager").getReturnType();
        managerType.getMethod("getTeamForPlayerID", UUID.class);
        serverFile.getMethod("getNullableTeamData", UUID.class);
        serverFile.getMethod("getVisibleChapters", teamData);
        teamData.getMethod("isStarted", questObject);
        teamData.getMethod("isCompleted", questObject);
        Class.forName(pkg + "Chapter", false, loader).getMethod("getQuests");
        Class.forName(pkg + "Quest", false, loader).getMethod("isVisible", teamData);
        return player -> {
            if (player == null || player.isRemoved() || !player.isAlive()) return null;
            Object file = instance.get(null);
            if (file == null || server.get(file) != player.getServer() || !(boolean) call(file, "isValid")) return null;
            Object service = api.invoke(null);
            if (service == null || !(boolean) call(service, "isManagerLoaded")) return null;
            Object manager = call(service, "getManager");
            if (manager == null || call(manager, "getServer") != player.getServer()) return null;
            var membership = (Optional<?>) call(manager, "getTeamForPlayerID", player.getUUID());
            if (membership.isEmpty()) return null;
            // TeamData.get and getOrCreateTeamData would create progress for an unknown player.
            Object data = call(file, "getNullableTeamData", call(membership.get(), "getTeamId"));
            if (data == null || call(data, "getFile") != file || !(boolean) call(file, "isPlayerOnTeam", player, data))
                return null;
            return new FtbView(file, data, player);
        };
    }

    List<?> chapters() throws ReflectiveOperationException {
        return (List<?>) call(file, "getVisibleChapters", team);
    }

    List<?> quests(Object chapter) throws ReflectiveOperationException {
        return (List<?>) call(chapter, "getQuests");
    }

    boolean visible(Object obj) throws ReflectiveOperationException {
        return (boolean) call(obj, "isValid") && (boolean) call(obj, "isVisible", team);
    }

    boolean completed(Object quest) throws ReflectiveOperationException {
        return (boolean) call(team, "isCompleted", quest);
    }

    boolean started(Object quest) throws ReflectiveOperationException {
        return (boolean) call(team, "isStarted", quest);
    }

    static String id(Object obj) throws ReflectiveOperationException {
        return (String) call(obj, "getCodeString");
    }

    private static final Pattern KEY = Pattern.compile("\\{([\\w.-]+)}");
    private static final Pattern UNSAFE_TEXT = Pattern.compile("(?i)[{}]|(?<![0-9a-f])[0-9a-f]{16}(?![0-9a-f])|(?:quest|ftbquests):");
    private static final Pattern FORMAT = Pattern.compile("(?i)[&§][0-9a-fk-or]");

    record Title(String value, String status) {}

    static Title readTitle(Object obj) throws ReflectiveOperationException {
        // FTB's getTitle parser may call client I18n or resolve links to undisclosed quest objects.
        String raw = ((String) call(obj, "getRawTitle")).strip();
        var key = KEY.matcher(raw);
        String status = "";
        if (key.matches()) {
            Language language = Language.getInstance();
            if (!language.has(key.group(1))) status = "untranslated";
            raw = language.getOrDefault(key.group(1));
        }
        if (UNSAFE_TEXT.matcher(raw).find()) return new Title("", "unknown");
        String text = FORMAT.matcher(raw).replaceAll("").strip();
        if (text.isEmpty()) return new Title("", "unknown");
        if (text.codePointCount(0, text.length()) > 160)
            return new Title(text.substring(0, text.offsetByCodePoints(0, 160)), "truncated");
        return new Title(text, status);
    }

    static String title(Object obj) throws ReflectiveOperationException {
        return readTitle(obj).value();
    }

    // Cache only API methods. Names are constants supplied by the adapter, never from the request.
    private static final ClassValue<Map<String, List<Method>>> METHODS = new ClassValue<>() {
        @Override
        protected Map<String, List<Method>> computeValue(Class<?> type) {
            return Arrays.stream(type.getMethods())
                .filter(m -> !Modifier.isStatic(m.getModifiers()) && !m.isBridge())
                .collect(Collectors.groupingBy(Method::getName));
        }
    };

    static Object call(Object target, String name, Object... args) throws ReflectiveOperationException {
        for (Method method : METHODS.get(target.getClass()).getOrDefault(name, List.of())) {
            if (method.getParameterCount() != args.length) continue;
            Class<?>[] types = method.getParameterTypes();
            boolean match = true;
            for (int i = 0; i < args.length; i++) {
                Class<?> type = types[i];
                if (!type.isInstance(args[i]) && !(type == long.class && args[i] instanceof Long)
                    && !(type == int.class && args[i] instanceof Integer)
                    && !(type == boolean.class && args[i] instanceof Boolean)) {
                    match = false;
                    break;
                }
            }
            if (match) return method.invoke(target, args);
        }
        throw new NoSuchMethodException(target.getClass().getName() + "." + name);
    }
}
