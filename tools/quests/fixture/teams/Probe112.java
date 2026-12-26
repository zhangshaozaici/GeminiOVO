package test.questfixture;

import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.ftb.mods.ftblibrary.icon.Color4I;
import dev.ftb.mods.ftbteams.api.FTBTeamsAPI;
import dev.ftb.mods.ftbteams.api.TeamRank;
import dev.ftb.mods.ftbteams.api.event.TeamEvent;
import dev.ftb.mods.ftbteams.api.property.TeamProperties;
import dev.ftb.mods.ftbteams.data.PartyTeam;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.ModList;
import net.minecraftforge.fml.common.Mod;

import java.util.List;
import java.util.UUID;

/** Console-only fixture. Never joins the companion to the owner's party. */
@Mod("probe112")
public final class Probe112 {
    private static final UUID OWNER = UUID.fromString(System.getProperty("probe112.owner"));
    private int joins;

    public Probe112() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
        TeamEvent.PLAYER_CHANGED.register(e -> {
            if (!e.getPlayerId().equals(OWNER) && e.getTeam().isPartyTeam() && OWNER.equals(e.getTeam().getOwner()))
                joins++;
        });
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe112")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "party", "public", "invite", "reinvite", "revoke", "other", "solo", "change")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE112=" + act(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE112={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private JsonObject act(MinecraftServer server, String op) throws CommandSyntaxException, ReflectiveOperationException {
        var players = server.m_6846_();
        var companion = players.m_11314_().stream().filter(p -> !p.m_20148_().equals(OWNER)).findFirst().orElseThrow();
        var id = companion.m_20148_();
        var manager = FTBTeamsAPI.api().getManager();
        var host = players.m_11314_().stream().filter(p -> p.m_20148_().equals(OWNER)).findFirst().orElse(null);
        if (op.equals("party")) {
            host = new ServerPlayer(server, server.m_129783_(), new GameProfile(OWNER, "TestHost"));
            players.m_11261_(new Local(), host);
            manager.createPartyTeam(host, "FixtureParty", "", Color4I.WHITE);
        }
        var party = (PartyTeam) manager.getTeamForPlayer(host).orElseThrow();
        switch (op) {
            case "public" -> {
                party.setProperty(TeamProperties.FREE_TO_JOIN, true);
                companion.m_5661_(Component.m_237110_("ftbteams.message.invite_sent", "TestHost"), false);
            }
            case "revoke" -> party.removeMember(id);
            case "change" -> {
                party.leave(OWNER);
                party = (PartyTeam) manager.createPartyTeam(host, "DifferentParty", "", Color4I.WHITE);
                party.invite(host, List.of(companion.m_36316_()));
            }
            case "other" -> manager.createPartyTeam(companion, "OwnParty", "", Color4I.WHITE);
            case "solo" -> ((PartyTeam) manager.getTeamForPlayer(companion).orElseThrow()).leave(id);
            case "invite" -> party.invite(host, List.of(companion.m_36316_()));
            case "reinvite" -> {
                party.removeMember(id);
                party.invite(host, List.of(companion.m_36316_()));
            }
        }
        var result = new JsonObject();
        result.addProperty("joins", joins);
        var current = manager.getTeamForPlayer(companion).orElseThrow();
        result.addProperty("other", current.isPartyTeam() && current.getOwner().equals(id));
        result.addProperty("empty", companion.m_150109_().m_7983_());
        if (ModList.get().isLoaded("ftbquests")) {
            result.addProperty("hostProgress", progress(party.getId()));
            result.addProperty("selfProgress", progress(current.getId()));
        }
        result.addProperty("same", manager.arePlayersInSameTeam(OWNER, id));
        result.addProperty("members", party.getMembers().containsAll(List.of(OWNER, id)) &&
            party.getRankForPlayer(id) == TeamRank.MEMBER && manager.getTeamForPlayer(companion).orElseThrow() == party);
        result.addProperty("owns", party.getOwner().equals(OWNER) && party.getRankForPlayer(OWNER) == TeamRank.OWNER);
        result.addProperty("invited", party.getRankForPlayer(id) == TeamRank.INVITED);
        result.addProperty("explicit", party.getPlayersByRank(TeamRank.INVITED).get(id) == TeamRank.INVITED);
        return result;
    }

    private long progress(UUID team) throws ReflectiveOperationException {
        var file = Class.forName("dev.ftb.mods.ftbquests.quest.ServerQuestFile").getField("INSTANCE").get(null);
        var data = file.getClass().getMethod("getNullableTeamData", UUID.class).invoke(file, team);
        return (long) data.getClass().getMethod("getProgress", long.class).invoke(data, 0xA201L);
    }
}
