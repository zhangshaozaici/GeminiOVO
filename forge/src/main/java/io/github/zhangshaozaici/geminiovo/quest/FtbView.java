package io.github.zhangshaozaici.geminiovo.quest;

import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.fml.ModList;

import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Collectors;

/** A single game-thread read. Never keep these objects across reads or expose them to the planner. */
record FtbView(Object file, Object team, ServerPlayer player, UUID viewer, Object definition, Access access,
               boolean verified2001_4_21) {
    record Access(UUID teamId, String rank, int permission, boolean locked, boolean rewardsBlocked, String dimension) {
        boolean sameProgressAccess(Access other) {
            return other != null && teamId.equals(other.teamId) && rank.equals(other.rank)
                && permission == other.permission && locked == other.locked && dimension.equals(other.dimension);
        }
    }

    FtbView(Object file, Object team, ServerPlayer player, UUID viewer, Object definition, Access access) {
        this(file, team, player, viewer, definition, access, false);
    }

    FtbView(Object file, Object team, ServerPlayer player) {
        this(file, team, player, player == null ? null : player.getUUID());
    }

    FtbView(Object file, Object team, ServerPlayer player, UUID viewer) {
        this(file, team, player, viewer, file, null);
    }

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
        serverFile.getMethod("isLoading");
        serverFile.getMethod("getFolder");
        teamData.getMethod("isLocked");
        teamData.getMethod("areRewardsBlocked");
        serverFile.getMethod("getVisibleChapters", teamData);
        teamData.getMethod("isStarted", questObject);
        teamData.getMethod("isCompleted", questObject);
        Class.forName(pkg + "Chapter", false, loader).getMethod("getQuests");
        Class.forName(pkg + "Quest", false, loader).getMethod("isVisible", teamData);
        boolean verified = ModList.get().getModContainerById("ftbquests")
            .map(mod -> "2001.4.21".equals(mod.getModInfo().getVersion().toString())).orElse(false);
        if (verified) Class.forName(pkg + "Chapter", false, loader).getMethod("isAlwaysInvisible");
        return player -> {
            if (player == null || player.isRemoved() || !player.isAlive()) return null;
            Object file = instance.get(null);
            if (file == null || server.get(file) != player.getServer() || !(boolean) call(file, "isValid")
                || (boolean) call(file, "isLoading")) return null;
            // 2001.4 reloads the same ServerQuestFile in place, replacing this reference at load entry.
            // Compare identity only, never read the directory or include the path in a response.
            Object definition = call(file, "getFolder");
            if (definition == null) return null;
            Object service = api.invoke(null);
            if (service == null || !(boolean) call(service, "isManagerLoaded")) return null;
            Object manager = call(service, "getManager");
            if (manager == null || call(manager, "getServer") != player.getServer()) return null;
            var membership = (Optional<?>) call(manager, "getTeamForPlayerID", player.getUUID());
            if (membership.isEmpty()) return null;
            // TeamData.get and getOrCreateTeamData would create progress for an unknown player.
            UUID teamId = (UUID) call(membership.get(), "getTeamId");
            Object data = call(file, "getNullableTeamData", teamId);
            if (data == null || call(data, "getFile") != file || !(boolean) call(file, "isPlayerOnTeam", player, data))
                return null;
            var rank = (Enum<?>) call(membership.get(), "getRankForPlayer", player.getUUID());
            var access = new Access(teamId, rank.name(), player.getServer().getProfilePermissions(player.getGameProfile()),
                (boolean) call(data, "isLocked"), (boolean) call(data, "areRewardsBlocked"),
                player.level().dimension().location().toString());
            return new FtbView(file, data, player, player.getUUID(), definition, access, verified);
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

    static QuestText readTitle(Object obj) throws ReflectiveOperationException {
        return QuestText.line((String) call(obj, "getRawTitle"), 160);
    }

    static String title(Object obj) throws ReflectiveOperationException {
        return readTitle(obj).text();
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
