package test.slots;

import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraftforge.event.ItemStackedOnOtherEvent;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.eventbus.api.EventPriority;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;

/** A mod takes over the first native pickup. No dependency on the companion or its transfer algorithm. */
@Mod.EventBusSubscriber(modid = "probe106")
public final class Settle120 {
    private static String injection = "";
    private static int pauseAfter;

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        var root = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("pausePick").executes(c -> armPause(1)))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("pausePlace").executes(c -> armPause(2)))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("checkpoint").executes(c -> 1));
        for (String mode : java.util.List.of("residue", "variant", "foreign", "extra", "retarget", "replaceSource", "replaceOwner")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(mode).executes(c -> {
                injection = mode;
                System.out.println("PROBE106={}");
                return 1;
            }));
        }
        event.getDispatcher().register(root);
    }

    private static int armPause(int input) {
        pauseAfter = input;
        System.out.println("PROBE106={}");
        return 1;
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public static void intercept(ItemStackedOnOtherEvent event) {
        if (pauseAfter > 0 && --pauseAfter == 0) {
            // Let the HTTP client enqueue stop while this input is still in native code.
            System.out.println("PROBE106={\"issued\":true}");
            try { Thread.sleep(500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            return;
        }
        if (injection.isEmpty()) return;
        String mode = injection;
        injection = "";
        var menu = event.getPlayer().f_36096_;
        var stack = event.getSlot().m_6201_(33);
        var slots = menu.f_38839_;
        var destination = slots.get(mode.equals("retarget") ? 4 : 3);
        menu.m_142503_(destination.m_150656_(stack, 32));
        switch (mode) {
            case "variant" -> destination.m_7993_().m_41784_().m_128405_("sample", 1);
            case "foreign" -> menu.m_142503_(new ItemStack(Items.f_42413_, 1));
            case "extra" -> slots.get(4).m_5852_(new ItemStack(Items.f_42413_, 1));
            case "replaceSource" -> slots.set(2, new Slot(event.getSlot().f_40218_, 0, 0, 0));
            case "replaceOwner" -> slots.set(3, new Slot(event.getSlot().f_40218_, 1, 0, 0));
        }
        event.setCanceled(true);
    }
}
