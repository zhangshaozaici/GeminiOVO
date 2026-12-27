package test.controls;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ContainerListener;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.LecternMenu;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.block.entity.LecternBlockEntity;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.common.Mod;

import java.util.List;

/** Disposable SRG witness. Reads the real player and block independently of the MCP implementation. */
@Mod("probe123")
public final class Probe123 {
    private int changes;
    private String disturbance = "";

    public Probe123() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe123")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "listen", "rewind", "replace", "overflow", "close", "select",
                               "first", "reorder", "material", "duplicate")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE123=" + inspect(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE123={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        if (op.equals("close")) player.m_6915_();
        var menu = player.f_36096_;
        if (op.equals("rewind") || op.equals("replace")) disturbance = op;
        var block = server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        if (op.equals("listen")) {
            changes = 0;
            disturbance = "";
            int original = menu instanceof LecternMenu m ? m.m_39836_() : -1;
            menu.m_38893_(new ContainerListener() {
                public void m_7934_(AbstractContainerMenu m, int i, ItemStack s) {}
                public void m_142153_(AbstractContainerMenu m, int i, int value) {
                    changes++;
                    String action = disturbance;
                    disturbance = "";
                    if (action.equals("rewind")) m.m_7511_(0, original);
                    if (action.equals("replace")) player.f_36096_ = ChestMenu.m_39255_(m.f_38840_, player.m_150109_());
                }
            });
        }
        // Disturb an already-open empty window with a real nonzero selection.
        if (op.equals("select")) {
            if (menu instanceof StonecutterMenu m) m.m_38853_(0).m_5852_(new ItemStack(Items.f_41905_));
            if (menu instanceof LoomMenu m) {
                m.m_39894_().m_5852_(new ItemStack(Items.f_42660_));
                m.m_39895_().m_5852_(new ItemStack(Items.f_42497_));
            }
            menu.m_6366_(player, 1);
        }
        if (op.equals("first")) {
            menu.m_6366_(player, 0);
            menu.m_38946_();
        }
        if (op.equals("reorder") && menu instanceof StonecutterMenu m)
            java.util.Collections.swap(m.m_40339_(), 0, 1);
        if (op.equals("duplicate") && menu instanceof StonecutterMenu m)
            m.m_40339_().add(m.m_40339_().get(0));
        if (op.equals("material")) {
            if (menu instanceof StonecutterMenu m) m.m_38853_(0).m_5852_(new ItemStack(Items.f_42594_));
            if (menu instanceof LoomMenu m) m.m_39895_().m_5852_(new ItemStack(Items.f_42494_));
            menu.m_38946_();
        }
        var result = new JsonObject();
        // A separate control case at the end of the book. Vanilla accepts next-page but clamps the page.
        if (op.equals("overflow") && menu instanceof LecternMenu m)
            result.addProperty("accepted", m.m_6366_(player, LecternMenu.f_150607_));
        if (block instanceof LecternBlockEntity b) result.addProperty("bookPage", b.m_59568_() + 1);
        if (menu instanceof LecternMenu m) result.addProperty("page", m.m_39836_() + 1);
        if (menu instanceof LoomMenu m) {
            result.addProperty("selected", m.m_39891_());
            result.addProperty("rows", m.m_219995_().size());
            if (m.m_39891_() >= 0 && m.m_39891_() < m.m_219995_().size()) {
                var row = m.m_219995_().get(m.m_39891_());
                result.addProperty("row", row.m_203543_().orElseThrow().m_135782_().toString());
                var banner = m.m_39897_().m_7993_();
                if (banner.m_41783_() != null) {
                    var patterns = banner.m_41783_().m_128469_("BlockEntityTag").m_128437_("Patterns", 10);
                    result.addProperty("pattern", patterns.m_128728_(patterns.size() - 1).m_128461_("Pattern"));
                }
                result.addProperty("banner", banner.m_41720_() == Items.f_42660_);
            }
        }
        if (menu instanceof StonecutterMenu m) {
            result.addProperty("selected", m.m_40338_());
            result.addProperty("rows", m.m_40340_());
            if (m.m_40340_() > 0) result.addProperty("first", m.m_40339_().get(0).m_6423_().toString());
            if (m.m_40338_() >= 0 && m.m_40338_() < m.m_40340_())
                result.addProperty("row", m.m_40339_().get(m.m_40338_()).m_6423_().toString());
            var preview = m.m_38853_(1).m_7993_();
            result.addProperty("slabs", preview.m_41720_() == Items.f_41922_ ? preview.m_41613_() : 0);
        }
        if (menu instanceof StonecutterMenu || menu instanceof LoomMenu) {
            var bag = player.m_150109_();
            int total = 0;
            for (int i = 0; i < bag.m_6643_(); i++) total += bag.m_8020_(i).m_41613_();
            result.addProperty("bag", total);
        }
        result.addProperty("cursor", menu.m_142621_().m_41613_());
        result.addProperty("changes", changes);
        return result;
    }
}
