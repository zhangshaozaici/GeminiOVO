package test.questfixture;

import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import dev.ftb.mods.ftblibrary.icon.Color4I;
import dev.ftb.mods.ftbquests.quest.ServerQuestFile;
import dev.ftb.mods.ftbquests.quest.TeamData;
import dev.ftb.mods.ftbquests.quest.reward.ChoiceReward;
import dev.ftb.mods.ftbteams.api.FTBTeamsAPI;
import dev.ftb.mods.ftbteams.api.Team;
import dev.ftb.mods.ftbteams.data.PartyTeam;
import io.netty.channel.Channel;
import io.netty.channel.embedded.EmbeddedChannel;
import io.netty.util.AttributeKey;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.ServerChatEvent;
import net.minecraftforge.fml.common.Mod;

import java.net.InetSocketAddress;
import java.net.SocketAddress;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/** Console fixture compiled only against the installed SRG server. It has no GeminiOVO dependency. */
@Mod("probe88")
public class Probe88 {
    private static final UUID OWNER = UUID.fromString(System.getProperty("probe88.owner"));

    // The second synthetic player participates in normal server-side team and inventory events.
    private static class Local extends Connection {
        final EmbeddedChannel channel = new EmbeddedChannel();

        Local() {
            super(PacketFlow.SERVERBOUND);
            channel.pipeline().addLast("packet_handler", this);
            channel.attr(AttributeKey.valueOf("fml:netversion")).set("FML3");
            channel.attr(Connection.f_129461_).set(ConnectionProtocol.PLAY);
        }

        public Channel channel() { return channel; }
        public SocketAddress m_129523_() { return InetSocketAddress.createUnresolved("127.0.0.1", 0); }
        public void m_129512_(Packet<?> packet) {}
        public void m_243124_(Packet<?> packet, PacketSendListener listener) {
            if (listener != null) listener.m_243096_();
        }
        public boolean m_129536_() { return channel.isOpen(); }
        public boolean m_129531_() { return true; }
        public void m_129483_() {}
        public void m_129541_() {}
        public void m_129540_() {}
        public void m_129507_(Component reason) { channel.close(); }
    }

    public Probe88() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe88")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "team", "pins", "block", "allow", "leave", "lock", "unlock",
                "claim", "choice", "repeat", "message", "field")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE88=" + act(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    var failure = new JsonObject();
                    failure.addProperty("error", ex.getClass().getName() + " at " + ex.getStackTrace()[0]);
                    System.out.println("PROBE88=" + failure);
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private Team team(ServerPlayer player) {
        return FTBTeamsAPI.api().getManager().getTeamForPlayer(player).orElseThrow();
    }

    private TeamData data(ServerPlayer player) {
        return Objects.requireNonNull(ServerQuestFile.INSTANCE.getNullableTeamData(team(player).getId()));
    }

    private JsonObject act(MinecraftServer server, String op) throws ReflectiveOperationException, CommandSyntaxException {
        var players = server.m_6846_();
        var others = players.m_11314_().stream().filter(p -> !p.m_20148_().equals(OWNER)).toList();
        if (others.size() != 1) throw new IllegalStateException();
        var companion = others.get(0);
        var host = players.m_11314_().stream().filter(p -> p.m_20148_().equals(OWNER)).findFirst().orElse(null);
        switch (op) {
            case "team" -> {
                if (host == null) {
                    host = new ServerPlayer(server, server.m_129783_(), new GameProfile(OWNER, "TestHost"));
                    players.m_11261_(new Local(), host);
                }
                var party = (PartyTeam) FTBTeamsAPI.api().getManager().createPartyTeam(host, "FixtureParty", "", Color4I.WHITE);
                party.invite(host, List.of(companion.m_36316_()));
                party.join(companion);
            }
            case "pins" -> {
                data(host).setQuestPinned(host, 0xA100L, true);
                data(companion).setQuestPinned(companion, 0xA200L, true);
            }
            // These are explicit fixture perturbations between read-only observations.
            case "claim" -> {
                var d = data(host);
                var quest = ServerQuestFile.INSTANCE.getQuest(0xA100L);
                if (!d.isCompleted(quest)) throw new IllegalArgumentException();
                for (var reward : quest.getRewards()) {
                    if (d.getClaimType(OWNER, reward).canClaim() && !d.isRewardBlocked(reward)
                        && !(reward instanceof ChoiceReward)) d.claimReward(host, reward, false);
                }
            }
            case "choice" -> {
                var d = data(companion);
                var choice = (ChoiceReward) ServerQuestFile.INSTANCE.getReward(0xA113L);
                if (!d.getClaimType(companion.m_20148_(), choice).canClaim() || d.isRewardBlocked(choice))
                    throw new IllegalStateException();
                choice.getTable().getWeightedRewards().get(1).getReward().claim(companion, true);
                d.claimReward(companion, choice, true);
            }
            case "repeat" -> {
                var d = data(companion);
                var reward = ServerQuestFile.INSTANCE.getReward(0xA212L);
                if (!d.getClaimType(companion.m_20148_(), reward).canClaim() || d.isRewardBlocked(reward))
                    throw new IllegalStateException();
                d.claimReward(companion, reward, true);
                if (d.getMilliSecondsUntilRepeatable(reward.getQuest()) == 0) throw new IllegalStateException();
            }
            case "message" -> MinecraftForge.EVENT_BUS.post(new ServerChatEvent(
                host, "New instructions", Component.m_237113_("New instructions")));
            case "block" -> data(companion).setRewardsBlocked(true);
            case "allow" -> data(companion).setRewardsBlocked(false);
            case "lock" -> data(companion).setLocked(true);
            case "unlock" -> data(companion).setLocked(false);
            case "leave" -> ((PartyTeam) team(companion)).leave(companion.m_20148_());
        }
        var result = new JsonObject();
        if (op.equals("field")) {
            result.addProperty("x", companion.m_20185_());
            for (int x = 1; x <= 2; x++) result.addProperty("tile" + x,
                server.m_129783_().m_8055_(new BlockPos(x, -60, 2)).m_60734_().toString());
        }
        result.addProperty("same", host != null && team(host).getId().equals(team(companion).getId()));
        result.add("self", inspect(companion));
        if (host != null) result.add("host", inspect(host));
        return result;
    }

    private JsonObject inspect(ServerPlayer player) throws ReflectiveOperationException {
        var result = new JsonObject();
        var file = ServerQuestFile.INSTANCE;
        var d = data(player);
        var id = player.m_20148_();
        result.addProperty("party", team(player).isPartyTeam());
        result.addProperty("locked", d.isLocked());
        // Reading pins through the normal getter would create the missing per-player record.
        var per = TeamData.class.getDeclaredField("perPlayerData");
        per.trySetAccessible();
        result.addProperty("has_data", ((Map<?, ?>) per.get(d)).containsKey(id));
        var saved = d.serializeNBT();
        var playerTag = saved.m_128469_("player_data").m_128469_(id.toString().replace("-", ""));
        result.addProperty("pins", playerTag.m_128441_("pinned_quests") ? playerTag.m_128423_("pinned_quests").toString() : "[]");
        var bag = new JsonObject();
        var inv = player.m_150109_();
        for (int i = 0; i < inv.m_6643_(); i++) {
            var stack = inv.m_8020_(i);
            if (!stack.m_41619_()) bag.addProperty("" + i, stack.m_41720_().toString() + "*" + stack.m_41613_());
        }
        result.add("bag", bag);
        var chapters = new JsonObject();
        for (var ch : file.getVisibleChapters(d)) {
            var nodes = new JsonObject();
            for (var q : ch.getQuests()) {
                if (!q.isVisible(d)) continue;
                var node = new JsonObject();
                node.addProperty("completed", d.isCompleted(q));
                node.addProperty("started", d.isStarted(q));
                node.addProperty("deps", d.areDependenciesComplete(q));
                node.addProperty("cooldown", d.getMilliSecondsUntilRepeatable(q) > 0);
                node.addProperty("canStart", d.canStartTasks(q));
                for (var t : q.getTasks()) node.addProperty(t.getCodeString(), d.getProgress(t));
                for (var reward : q.getRewards()) node.addProperty(reward.getCodeString(),
                    (reward.isTeamReward() ? "team" : "player") + " " + d.getClaimType(id, reward)
                    + " blocked=" + d.isRewardBlocked(reward));
                nodes.add(q.getCodeString(), node);
            }
            chapters.add(ch.getCodeString(), nodes);
        }
        result.add("chapters", chapters);
        if (!saved.equals(d.serializeNBT())) throw new IllegalStateException();
        return result;
    }
}
