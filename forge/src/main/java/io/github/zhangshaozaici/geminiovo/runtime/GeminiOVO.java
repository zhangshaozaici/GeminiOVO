package io.github.zhangshaozaici.geminiovo.runtime;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.network.GeminiNetwork;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraftforge.api.distmarker.Dist;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.ServerChatEvent;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.event.entity.EntityJoinLevelEvent;
import net.minecraftforge.event.entity.EntityLeaveLevelEvent;
import net.minecraftforge.event.entity.living.LivingAttackEvent;
import net.minecraftforge.event.entity.player.EntityItemPickupEvent;
import net.minecraftforge.event.entity.player.PlayerEvent;
import net.minecraftforge.event.level.BlockEvent;
import net.minecraftforge.event.level.ChunkEvent;
import net.minecraftforge.event.server.ServerStartedEvent;
import net.minecraftforge.event.server.ServerStoppingEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.DistExecutor;
import net.minecraftforge.fml.common.Mod;

import javax.annotation.Nullable;

/**
 * Forge 1.20.1 Java @Mod entrypoint for GeminiOVO.
 * Uses standard javafml loader (zero mandatory dependency on Kotlin for Forge)
 * and invokes Kotlin PlanEngine through immutable Java value objects.
 */
@Mod(GeminiOVO.MOD_ID)
public final class GeminiOVO {
    public static final String MOD_ID = "geminiovo";

    private static volatile ServerRuntime activeRuntime;

    public GeminiOVO() {
        GeminiNetwork.register();
        DistExecutor.unsafeRunWhenOn(Dist.CLIENT, () -> () ->
            io.github.zhangshaozaici.geminiovo.client.GeminiClientHooks.init());
        MinecraftForge.EVENT_BUS.register(this);
    }

    @Nullable
    public static ServerRuntime getRuntime() {
        return activeRuntime;
    }

    @SubscribeEvent
    public void onRegisterCommands(RegisterCommandsEvent event) {
        GeminiCommands.register(event.getDispatcher());
    }

    @SubscribeEvent
    public void onServerStarted(ServerStartedEvent event) {
        ServerRuntime runtime = new ServerRuntime(event.getServer());
        activeRuntime = runtime;
        runtime.start();
    }

    @SubscribeEvent
    public void onServerStopping(ServerStoppingEvent event) {
        ServerRuntime runtime = activeRuntime;
        activeRuntime = null;
        if (runtime != null) {
            runtime.stop();
        }
    }

    @SubscribeEvent
    public void onDatapackSync(net.minecraftforge.event.OnDatapackSyncEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && event.getPlayer() == null) runtime.invalidateRecipeIndexes();
    }

    @SubscribeEvent
    public void onServerTick(TickEvent.ServerTickEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null) return;
        if (event.phase == TickEvent.Phase.START) {
            runtime.onTickStart();
        } else if (event.phase == TickEvent.Phase.END) {
            runtime.onTickEnd();
        }
    }

    @SubscribeEvent
    public void onServerChat(ServerChatEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null) return;
        ServerPlayer sender = event.getPlayer();
        if (sender != null) {
            runtime.handleIncomingPlayerChat(
                sender.getUUID(),
                sender.getGameProfile().getName(),
                event.getRawText()
            );
        }
    }

    @SubscribeEvent
    public void onPlayerLoggedIn(PlayerEvent.PlayerLoggedInEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null) return;
        if (event.getEntity() instanceof ServerPlayer sp) {
            runtime.handlePlayerLoggedIn(sp);
        }
    }

    @SubscribeEvent
    public void onPlayerLoggedOut(PlayerEvent.PlayerLoggedOutEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null) return;
        if (event.getEntity() instanceof ServerPlayer sp) {
            runtime.handlePlayerLoggedOut(sp);
        }
    }

    @SubscribeEvent
    public void onBeforeItemPickup(EntityItemPickupEvent event) {
        if (event.getEntity() instanceof CompanionPlayer cp
            && cp.isIgnoringPickup(event.getItem().getUUID())) {
            event.setCanceled(true);
        }
    }

    @SubscribeEvent
    public void onItemPickup(PlayerEvent.ItemPickupEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null) return;
        if (event.getEntity() instanceof ServerPlayer sp) {
            runtime.handleItemPickup(sp, event.getOriginalEntity(), event.getStack());
        }
    }

    @SubscribeEvent
    public void onEntityJoinLevel(EntityJoinLevelEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null || event.getLevel().isClientSide()) return;
        if (event.getLevel() instanceof ServerLevel sl) {
            runtime.onLocalEntityChanged(sl, event.getEntity().blockPosition());
        }
    }

    @SubscribeEvent
    public void onEntityLeaveLevel(EntityLeaveLevelEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null || event.getLevel().isClientSide()) return;
        if (event.getEntity() instanceof ItemEntity itemEnt) {
            runtime.handleEntityRemoved(itemEnt);
        } else if (event.getLevel() instanceof ServerLevel sl) {
            runtime.onLocalEntityChanged(sl, event.getEntity().blockPosition());
        }
    }

    @SubscribeEvent
    public void onBlockBreak(BlockEvent.BreakEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide()) {
            runtime.onExternalBlockMutated(event.getLevel() instanceof ServerLevel sl ? sl : null, event.getPos());
        }
    }

    @SubscribeEvent
    public void onBlockPlace(BlockEvent.EntityPlaceEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide()) {
            runtime.onExternalBlockMutated(event.getLevel() instanceof ServerLevel sl ? sl : null, event.getPos());
        }
    }

    @SubscribeEvent
    public void onBlockNeighborNotify(BlockEvent.NeighborNotifyEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide() && event.getLevel() instanceof ServerLevel sl) {
            runtime.onLocalBlockChanged(sl, event.getPos());
        }
    }

    @SubscribeEvent
    public void onCropGrow(BlockEvent.CropGrowEvent.Post event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide() && event.getLevel() instanceof ServerLevel sl) {
            runtime.onLocalBlockChanged(sl, event.getPos());
        }
    }

    @SubscribeEvent
    public void onChunkLoad(ChunkEvent.Load event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide() && event.getLevel() instanceof ServerLevel sl) {
            var pos = event.getChunk().getPos();
            runtime.onLocalChunkDirty(sl, pos.x, pos.z);
        }
    }

    @SubscribeEvent
    public void onChunkUnload(ChunkEvent.Unload event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime != null && !event.getLevel().isClientSide() && event.getLevel() instanceof ServerLevel sl) {
            var pos = event.getChunk().getPos();
            runtime.onLocalChunkUnloaded(sl, pos.x, pos.z);
        }
    }

    @SubscribeEvent
    public void onLivingAttack(LivingAttackEvent event) {
        ServerRuntime runtime = activeRuntime;
        if (runtime == null || event.getEntity().level().isClientSide()) {
            return;
        }
        var source = event.getSource();
        if (source != null
            && source.getEntity() instanceof CompanionPlayer cp
            && EntityAndSurvivalInteractions.shouldBlockCompanionDamage(
                cp, event.getEntity(), runtime.getAccessPolicy(), runtime.findBoundOwner())) {
            event.setCanceled(true);
        }
    }
}
