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
        for (var op : List.of("inspect", "listen", "rewind", "replace", "overflow", "close", "select")) {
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
        var result = new JsonObject();
        // A separate control case at the end of the book. Vanilla accepts next-page but clamps the page.
        if (op.equals("overflow") && menu instanceof LecternMenu m)
            result.addProperty("accepted", m.m_6366_(player, LecternMenu.f_150607_));
        if (block instanceof LecternBlockEntity b) result.addProperty("bookPage", b.m_59568_() + 1);
        if (menu instanceof LecternMenu m) result.addProperty("page", m.m_39836_() + 1);
        if (menu instanceof LoomMenu m) {
            result.addProperty("selected", m.m_39891_());
            result.addProperty("rows", m.m_219995_().size());
        }
        if (menu instanceof StonecutterMenu m) {
            result.addProperty("selected", m.m_40338_());
            result.addProperty("rows", m.m_40340_());
        }
        result.addProperty("cursor", menu.m_142621_().m_41613_());
        result.addProperty("changes", changes);
        return result;
    }
}
