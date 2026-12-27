package test.remote;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import io.github.zhangshaozaici.geminiovo.interaction.MenuListQuery.Row;
import io.github.zhangshaozaici.geminiovo.interaction.RemoteMenuSource;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.Container;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.SimpleContainer;
import net.minecraft.world.SimpleMenuProvider;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.item.ItemStack;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.common.capabilities.ICapabilityProvider;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.registries.ForgeRegistries;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.function.IntFunction;
import java.util.stream.Stream;

/** Scanner-specific setup and independent readback, only in the disposable server. */
@Mod("probe125")
public final class Probe125 {
    private static final BlockPos DEVICE = new BlockPos(0, -60, 2);
    private static final BlockPos STORE = new BlockPos(2, -60, 2);
    private boolean fixture;
    private String availability = "ready";
    private int reads;
    private int inputs;

    public Probe125() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
        MinecraftForge.EVENT_BUS.addListener(this::open);
    }

    private void open(PlayerInteractEvent.RightClickBlock event) {
        if (!fixture || !DEVICE.equals(event.getPos())) return;
        var store = (Container) event.getLevel().m_7702_(STORE);
        event.getEntity().m_5893_(new SimpleMenuProvider(
            (id, bag, player) -> new TestMenu(id, bag, player.m_20148_(), store), Component.m_237113_("Remote")));
        event.setCancellationResult(InteractionResult.SUCCESS);
        event.setCanceled(true);
    }

    private final class TestMenu extends ChestMenu implements RemoteMenuSource {
        private final UUID owner;
        private final Container store;

        TestMenu(int id, Inventory bag, UUID owner, Container store) {
            super(MenuType.f_39957_, id, bag, new SimpleContainer(9), 1);
            this.owner = owner;
            this.store = store;
        }

        @Override public boolean m_6366_(Player player, int button) {
            inputs++;
            return super.m_6366_(player, button);
        }

        @Override public void m_150399_(int slot, int button, ClickType type, Player player) {
            inputs++;
            super.m_150399_(slot, button, type, player);
        }

        @Override public Scope remoteInventory(UUID viewer) {
            if (!owner.equals(viewer) || availability.equals("denied")) return null;
            return new Scope("test-store", List.of(BlockPosDto.from(STORE)), () -> {
                reads++;
                if (availability.equals("offline")) return null;
                var rows = new ArrayList<Row>();
                for (int i = 0; i < store.m_6643_(); i++) {
                    var stack = store.m_8020_(i);
                    if (stack.m_41619_()) continue;
                    var item = ForgeRegistries.ITEMS.getKey(stack.m_41720_()).toString();
                    if (availability.equals("malformed")) item = "";
                    rows.add(new Row("probe:row_" + i, stack.m_41786_().getString(), item, stack.m_41613_()));
                    if (availability.equals("partial")) return new Snapshot(rows, false);
                }
                return new Snapshot(rows, true);
            });
        }
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe125")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "scan", "fixture", "stats", "partial", "ready", "offline", "denied", "malformed")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE125=" + inspect(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE125={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private static JsonArray stacks(int count, IntFunction<ItemStack> get) {
        var out = new JsonArray();
        for (int i = 0; i < count; i++) {
            var stack = get.apply(i);
            if (!stack.m_41619_()) out.add(i + "=" + stack.m_41739_(new CompoundTag()));
        }
        return out;
    }

    private JsonObject inspect(MinecraftServer server, String op) throws ReflectiveOperationException {
        var world = server.m_129783_();
        var player = server.m_6846_().m_11314_().get(0);
        var menu = player.f_36096_;
        var bag = player.m_150109_();
        var device = world.m_7702_(DEVICE);
        var store = (Container) world.m_7702_(STORE);
        var provider = (ICapabilityProvider) (Object) device;
        var handler = provider.getCapability(ForgeCapabilities.ITEM_HANDLER, null).orElseThrow(IllegalStateException::new);
        var out = new JsonObject();
        var type = device.getClass();
        if (op.equals("fixture")) fixture = true;
        if (op.equals("stats")) out.addProperty("reads", reads);
        if (List.of("partial", "ready", "offline", "denied", "malformed").contains(op)) availability = op;
        if (op.equals("scan")) {
            // Leave the scanner unpowered to keep automatic insertion from draining the machine slot.
            type.getMethod("setRadius", int.class).invoke(device, 4);
            var found = (Stream<?>) type.getMethod("findInventories").invoke(device);
            if (!found.toList().contains(STORE)) throw new IllegalStateException("missing storage");
            if (!(boolean) type.getMethod("isRoutable", BlockPos.class).invoke(device, STORE))
                type.getMethod("toggleRoutable", BlockPos.class).invoke(device, STORE);
            var matches = (Set<?>) type.getMethod("performSearch", String.class).invoke(device, "redstone");
            out.addProperty("found", matches.contains(STORE));
        }
        // getInventoryForBlock changes this field. Read it directly instead.
        var selected = type.getDeclaredField("lastSelectedInventory");
        selected.setAccessible(true);
        out.addProperty("selected", String.valueOf(selected.get(device)));
        out.addProperty("cursor", menu.m_142621_().m_41739_(new CompoundTag()).toString());
        out.addProperty("container", menu.f_38840_);
        out.addProperty("inputs", inputs);
        out.add("bag", stacks(bag.m_6643_(), bag::m_8020_));
        out.add("menu", stacks(menu.f_38839_.size(), i -> menu.m_38853_(i).m_7993_()));
        out.add("machine", stacks(handler.getSlots(), handler::getStackInSlot));
        out.add("remote", stacks(store.m_6643_(), store::m_8020_));
        out.addProperty("count", store.m_8020_(0).m_41613_());
        return out;
    }
}
