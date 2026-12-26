package io.github.zhangshaozaici.geminiovo.quest;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.contents.TranslatableContents;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.fml.ModList;

import javax.annotation.Nullable;
import java.lang.reflect.Method;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

import static io.github.zhangshaozaici.geminiovo.quest.FtbView.call;

/** One short-lived offer per server. All reads use the effective teams in the current world. */
public final class TeamInvitations {
    private static final Method API = detect();
    private static final int LIFETIME = 1200;
    @Nullable private Offer offer;

    @Nullable
    private static Method detect() {
        try {
            var mods = ModList.get();
            if (mods == null || !mods.isLoaded("ftbteams")) return null;
            var loader = TeamInvitations.class.getClassLoader();
            String pkg = "dev.ftb.mods.ftbteams.";
            var api = Class.forName(pkg + "api.FTBTeamsAPI", false, loader).getMethod("api");
            var service = api.getReturnType();
            service.getMethod("isManagerLoaded");
            var manager = service.getMethod("getManager").getReturnType();
            manager.getMethod("getServer");
            manager.getMethod("getTeamForPlayerID", UUID.class);
            manager.getMethod("getTeamByID", UUID.class);
            var party = Class.forName(pkg + "data.PartyTeam", false, loader);
            var rank = party.getMethod("getRankForPlayer", UUID.class).getReturnType();
            rank.getField("INVITED");
            rank.getMethod("isMemberOrBetter");
            party.getMethod("getPlayersByRank", rank);
            party.getMethod("getMembers");
            party.getMethod("isValid");
            party.getMethod("getTeamId");
            party.getMethod("isPartyTeam");
            party.getMethod("isPlayerTeam");
            party.getMethod("join", ServerPlayer.class);
            return api;
        } catch (ReflectiveOperationException | LinkageError | RuntimeException incompatible) {
            return null;
        }
    }

    public static boolean available() {
        return API != null;
    }

    // FTB 2001 has no invitation revision. A fresh notification can only retire a previous
    // handle, including a revoke/reinvite within one tick. Never grant access from text or clicks.
    public void onNotice(Component message) {
        if (offer != null && message.getContents() instanceof TranslatableContents notice
            && "ftbteams.message.invite_sent".equals(notice.getKey())) offer = null;
    }

    private record Offer(String id, UUID owner, UUID player, UUID team, long epoch, long expires) {}
    private record View(String status, Object party, UUID team) {
        View(String status) { this(status, null, null); }
    }

    private static boolean member(Object party, UUID id) throws ReflectiveOperationException {
        return (boolean) call(call(party, "getRankForPlayer", id), "isMemberOrBetter")
            && ((Set<?>) call(party, "getMembers")).contains(id);
    }

    private static View inspect(@Nullable CompanionPlayer player, @Nullable UUID owner) {
        if (API == null || owner == null || player == null || player.isRemoved() || !player.isAlive()
            || owner.equals(player.getUUID())) return new View("not_ready");
        try {
            var api = API.invoke(null);
            if (!(boolean) call(api, "isManagerLoaded")) return new View("not_ready");
            var manager = call(api, "getManager");
            if (call(manager, "getServer") != player.getServer()) return new View("not_ready");
            var me = player.getUUID();
            var party = ((Optional<?>) call(manager, "getTeamForPlayerID", owner)).orElse(null);
            var current = ((Optional<?>) call(manager, "getTeamForPlayerID", me)).orElse(null);
            if (party == null || current == null || !(boolean) call(party, "isValid")
                || !(boolean) call(current, "isValid")) return new View("not_ready");
            if (!(boolean) call(party, "isPartyTeam")) return new View("no_owner_party");
            var team = (UUID) call(party, "getTeamId");
            if (((Optional<?>) call(manager, "getTeamByID", team)).orElse(null) != party || !member(party, owner))
                return new View("not_ready");
            if (team.equals(call(current, "getTeamId"))) {
                if (current != party || !member(party, me)) return new View("not_ready");
                return new View("member", party, team);
            }
            if (!(boolean) call(current, "isPlayerTeam")) return new View("other_party");
            // A public party reports INVITED for strangers. Only an entry in the rank map is explicit.
            var rank = (Enum<?>) call(party, "getRankForPlayer", me);
            if (!"INVITED".equals(rank.name()) || ((Map<?, ?>) call(party, "getPlayersByRank", rank)).get(me) != rank)
                return new View("not_invited");
            return new View("invited", party, team);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException unavailable) {
            return new View("not_ready");
        }
    }

    private boolean current(CompanionPlayer player, UUID owner, View view, long tick, long epoch) {
        return offer != null && tick < offer.expires && offer.epoch == epoch && offer.team.equals(view.team)
            && offer.owner.equals(owner) && offer.player.equals(player.getUUID());
    }

    public Map<String, Object> observe(@Nullable CompanionPlayer player, @Nullable UUID owner, long tick, long epoch) {
        var view = inspect(player, owner);
        if (!"invited".equals(view.status)) {
            offer = null;
            return Map.of("status", view.status);
        }
        if (!current(player, owner, view, tick, epoch)) {
            offer = new Offer(UUID.randomUUID().toString(), owner, player.getUUID(), view.team, epoch, tick + LIFETIME);
        }
        return Map.of("status", view.status, "invitation_id", offer.id, "expires_tick", offer.expires,
            "warning", "Joining the bound owner's party may merge progress and affect claim quotas. Leaving may not undo it.");
    }

    public record Result(EffectsState effect, String status) {}

    public Result accept(CompanionPlayer player, @Nullable UUID owner, long tick, long epoch, PlanStepDto step) {
        var view = inspect(player, owner);
        if (!"invited".equals(view.status)) {
            offer = null;
            return new Result(EffectsState.NONE, view.status);
        }
        if (!current(player, owner, view, tick, epoch) || !offer.id.equals(step.rawExtras().get("invitation_id"))
            || !Boolean.TRUE.equals(step.rawExtras().get("owner_authorized")))
            return new Result(EffectsState.NONE, "stale_invitation");

        offer = null;
        try {
            call(view.party, "join", player);
        } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {
            // A listener may throw after changing membership. Settle from independent native facts.
        }
        var after = inspect(player, owner);
        return "member".equals(after.status) && view.team.equals(after.team)
            ? new Result(EffectsState.CONFIRMED, "joined")
            : new Result(EffectsState.UNKNOWN, "membership_unconfirmed");
    }
}
