package io.github.zhangshaozaici.geminiovo.companion;

import com.mojang.authlib.GameProfile;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.perception.StorageViews;
import io.github.zhangshaozaici.geminiovo.runtime.DiagnosticClock;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import net.minecraft.core.BlockPos;
import net.minecraft.tags.BlockTags;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.resources.ResourceKey;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.fml.util.ObfuscationReflectionHelper;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Manages the single persistent survival companion per world save.
 *
 * Invariants:
 * - One fixed companion UUID per world save (persisted in CompanionStore).
 * - First-ever join spawns safely near bound owner (or world spawn) with empty inventory.
 * - Repeat join while present returns identical UUID with alreadyPresent=true, spawnedFresh=false,
 *   never duplicating inventory and never teleporting.
 * - Leave saves vanilla playerdata/<uuid>.dat, removes from PlayerList/ServerLevel, and releases all chunk tracking.
 * - Rejoin after leave or server restart loads vanilla playerdata/<uuid>.dat preserving exact UUID & inventory.
 * - Respawn creates a fresh CompanionPlayer instance with the same UUID without resurrecting old plans.
 */
public final class CompanionLifecycle {
    public record JoinResult(
        UUID companionUuid,
        String companionName,
        boolean alreadyPresent,
        boolean spawnedFresh,
        BlockPosDto position,
        List<ItemView> inventorySummary
    ) {}

    public record LeaveResult(
        UUID companionUuid,
        boolean wasPresent,
        boolean saved,
        boolean chunksReleased
    ) {}

    private final MinecraftServer server;
    private final CompanionStore store;
    private final PacketEvidenceBus evidenceBus;
    private final CompanionPlayer.LifecycleHooks hooks;
    private final DiagnosticClock diagnostics;

    private CompanionPlayer activePlayer;
    private CompanionConnection activeConnection;
    private boolean holdingChunkTickets;
    private volatile Map<String, Long> lastJoinMicros = Map.of();

    public Map<String, Long> lastJoinMicros() { return lastJoinMicros; }
    @Nullable private Runnable skinSyncCallback;

    public void setSkinSyncCallback(@Nullable Runnable callback) {
        this.skinSyncCallback = callback;
    }

    private void applySkinLayersAndSync(CompanionPlayer player) {
        player.enableAllSkinLayers();
        Runnable cb = this.skinSyncCallback;
        if (cb != null) {
            cb.run();
        }
    }

    public CompanionLifecycle(
        MinecraftServer server,
        CompanionStore store,
        PacketEvidenceBus evidenceBus,
        CompanionPlayer.LifecycleHooks hooks,
        DiagnosticClock diagnostics
    ) {
        this.server = server;
        this.store = store;
        this.evidenceBus = evidenceBus;
        this.hooks = hooks;
        this.diagnostics = diagnostics;
    }

    @Nullable
    public CompanionPlayer getCompanion() {
        return activePlayer;
    }

    public boolean isPresent() {
        return activePlayer != null && !activePlayer.isRemoved();
    }

    public boolean isAlive() {
        return activePlayer != null && activePlayer.isAlive() && !activePlayer.isRemoved();
    }

    public boolean isHoldingChunkTickets() {
        return holdingChunkTickets && isPresent();
    }

    public UUID getCompanionUuid() {
        return store.getCompanionUuid();
    }

    public String getCompanionName() {
        return store.getCompanionName();
    }

    public JoinResult join(@Nullable ServerPlayer boundOwner, @Nullable CompanionConnection.Pending pending) {
        // Idempotent repeat join: never duplicate inventory, never teleport!
        if (activePlayer != null && !activePlayer.isRemoved()) {
            if (!activePlayer.isAlive()) return joinedAfterDeath();
            return new JoinResult(
                activePlayer.getUUID(),
                activePlayer.getGameProfile().getName(),
                true,
                false,
                BlockPosDto.from(activePlayer.blockPosition()),
                snapshotInventory(activePlayer)
            );
        }

        ServerLevel overworld = server.overworld();
        UUID uuid = store.getCompanionUuid();
        String name = store.getCompanionName();
        GameProfile profile = new GameProfile(uuid, name);

        long start = diagnostics.start();
        resetEvidenceSession();
        CompanionConnection conn = pending == null ? new CompanionConnection() : pending.take();
        long connectionReady = diagnostics.start();
        CompanionPlayer player = new CompanionPlayer(server, overworld, profile, hooks);
        CompanionPacketListener listener = new CompanionPacketListener(server, conn, player);
        player.connection = listener;

        long playerReady = diagnostics.start();
        // Load vanilla playerdata/<uuid>.dat if it already exists
        CompoundTag savedTag = server.getPlayerList().load(player);
        boolean spawnedFresh = (savedTag == null && !store.isCompanionEverSpawned());

        ServerLevel initialLevel = spawnedFresh && boundOwner != null ? boundOwner.serverLevel() : overworld;
        BlockPos firstSpawn = null;
        if (savedTag == null) {
            if (!spawnedFresh) {
                conn.closeEmbedded();
                throw new IllegalStateException("Companion playerdata is missing. Restore the save before joining.");
            }
            firstSpawn = findSafeSpawnNear(initialLevel, boundOwner == null
                ? initialLevel.getSharedSpawnPos() : boundOwner.blockPosition());
            if (firstSpawn == null) {
                conn.closeEmbedded();
                throw new IllegalStateException("No safe loaded first spawn near the owner");
            }
        }

        // Register in PlayerList and ServerLevel cleanly using real Minecraft player lifecycle
        long loaded = diagnostics.start();
        server.getPlayerList().placeNewPlayer(conn, player);
        long registered = diagnostics.start();
        // Re-attach our CompanionPacketListener so keep-alive never kicks
        player.connection = new CompanionPacketListener(server, conn, player);
        player.setGameMode(GameType.SURVIVAL);
        clearSpawnInvulnerability(player);

        this.activePlayer = player;
        this.activeConnection = conn;
        this.holdingChunkTickets = true;
        // PlayerList can restore Health and Pos again during login. Only a dead player uses respawn.
        if (!player.isAlive()) return joinedAfterDeath();
        if (firstSpawn != null) {
            player.teleportTo(initialLevel, firstSpawn.getX() + 0.5, firstSpawn.getY(), firstSpawn.getZ() + 0.5, 0, 0);
            player.serverLevel().getChunkSource().move(player);
        }

        store.markCompanionSpawned();
        store.setCompanionWasPresentOnShutdown(true);

        applySkinLayersAndSync(player);
        lastJoinMicros = start == 0L ? Map.of() : Map.of("connection", (connectionReady - start) / 1000,
            "player", (playerReady - connectionReady) / 1000, "load_spawn", (loaded - playerReady) / 1000,
            "registration", (registered - loaded) / 1000, "sync", (System.nanoTime() - registered) / 1000);

        return new JoinResult(
            player.getUUID(),
            name,
            false,
            spawnedFresh,
            BlockPosDto.from(player.blockPosition()),
            snapshotInventory(player)
        );
    }

    public LeaveResult leave(boolean saveWorldFlag) {
        if (activePlayer == null) {
            this.holdingChunkTickets = false;
            return new LeaveResult(store.getCompanionUuid(), false, true, true);
        }

        CompanionPlayer player = activePlayer;
        player.clearMovementIntent();
        player.closeContainer();

        // PlayerList.remove saves vanilla playerdata/<uuid>.dat, removes from ServerLevel,
        // and unregisters player from ChunkMap (releasing all chunk tickets!)
        server.getPlayerList().remove(player);

        if (activeConnection != null) {
            activeConnection.closeEmbedded();
        }

        this.activePlayer = null;
        this.activeConnection = null;
        this.holdingChunkTickets = false;
        resetEvidenceSession();

        if (saveWorldFlag) {
            store.setCompanionWasPresentOnShutdown(false);
        }

        return new LeaveResult(store.getCompanionUuid(), true, true, true);
    }

    private JoinResult joinedAfterDeath() {
        CompanionPlayer player = respawn();
        store.markCompanionSpawned();
        store.setCompanionWasPresentOnShutdown(true);
        return new JoinResult(player.getUUID(), player.getGameProfile().getName(), false, false,
            BlockPosDto.from(player.blockPosition()), snapshotInventory(player));
    }

    private CompanionPlayer respawn() {
        if (server.isHardcore()) throw new IllegalStateException("Hardcore world does not permit respawn");
        UUID uuid = store.getCompanionUuid();
        String name = store.getCompanionName();
        ServerLevel overworld = server.overworld();

        ServerLevel respawnLevel = overworld;
        BlockPos respawnPos = null;
        ResourceKey<Level> savedRespawnDim = null;
        BlockPos savedRespawnAnchor = null;
        float savedRespawnAngle = 0.0F;
        boolean savedRespawnForced = false;

        if (activePlayer != null) {
            savedRespawnDim = activePlayer.getRespawnDimension();
            savedRespawnAnchor = activePlayer.getRespawnPosition();
            savedRespawnAngle = activePlayer.getRespawnAngle();
            savedRespawnForced = activePlayer.isRespawnForced();
            if (savedRespawnAnchor != null && savedRespawnDim != null) {
                ServerLevel dimLevel = server.getLevel(savedRespawnDim);
                if (dimLevel != null) {
                    var resolved = Player.findRespawnPositionAndUseSpawnBlock(
                        dimLevel, savedRespawnAnchor, savedRespawnAngle, savedRespawnForced, false
                    );
                    if (resolved.isPresent()) {
                        respawnLevel = dimLevel;
                        Vec3 v = resolved.get();
                        respawnPos = BlockPos.containing(v.x, v.y, v.z);
                    }
                }
            }
        }
        if (respawnPos == null) {
            respawnLevel = overworld;
            respawnPos = findSafeSpawnNear(overworld, overworld.getSharedSpawnPos());
        }
        if (respawnPos == null) {
            throw new IllegalStateException("No safe loaded respawn at bed, anchor or world spawn");
        }
        // Keep the dead instance intact until a valid destination is known.
        leave(false);
        GameProfile profile = new GameProfile(uuid, name);
        CompanionConnection conn = new CompanionConnection();
        CompanionPlayer fresh = new CompanionPlayer(server, respawnLevel, profile, hooks);
        fresh.connection = new CompanionPacketListener(server, conn, fresh);

        fresh.moveTo(respawnPos.getX() + 0.5, respawnPos.getY(), respawnPos.getZ() + 0.5, savedRespawnAngle, 0.0F);
        if (savedRespawnAnchor != null && savedRespawnDim != null && respawnLevel.dimension().equals(savedRespawnDim)) {
            fresh.setRespawnPosition(savedRespawnDim, savedRespawnAnchor, savedRespawnAngle, savedRespawnForced, false);
        }

        server.getPlayerList().placeNewPlayer(conn, fresh);
        fresh.connection = new CompanionPacketListener(server, conn, fresh);
        fresh.setGameMode(GameType.SURVIVAL);
        fresh.setHealth(fresh.getMaxHealth());
        fresh.deathTime = 0;
        fresh.hurtTime = 0;
        fresh.fallDistance = 0;
        fresh.clearFire();
        fresh.setAirSupply(fresh.getMaxAirSupply());
        fresh.setDeltaMovement(Vec3.ZERO);
        fresh.getFoodData().setFoodLevel(20);
        fresh.getFoodData().setSaturation(5.0F);
        clearSpawnInvulnerability(fresh);
        fresh.teleportTo(respawnLevel, respawnPos.getX() + 0.5, respawnPos.getY(), respawnPos.getZ() + 0.5, savedRespawnAngle, 0.0F);
        fresh.serverLevel().getChunkSource().move(fresh);

        this.activePlayer = fresh;
        this.activeConnection = conn;
        this.holdingChunkTickets = true;
        applySkinLayersAndSync(fresh);
        return fresh;
    }

    public void onServerStopping() {
        // Save companion cleanly via vanilla playerdata path without flipping shutdown state unexpectedly
        if (activePlayer != null) {
            activePlayer.clearMovementIntent();
            activePlayer.closeContainer();
            server.getPlayerList().remove(activePlayer);
            if (activeConnection != null) {
                activeConnection.closeEmbedded();
            }
            activePlayer = null;
            activeConnection = null;
            holdingChunkTickets = false;
        }
        resetEvidenceSession();
    }

    private void resetEvidenceSession() {
        if (evidenceBus != null) {
            evidenceBus.resetSession();
        }
    }

    public static List<ItemView> snapshotInventory(@Nullable ServerPlayer player) {
        if (player == null) return List.of();
        List<ItemView> result = new ArrayList<>();
        var inv = player.getInventory();
        for (int i = 0; i < inv.items.size(); i++) {
            ItemStack st = inv.items.get(i);
            if (!st.isEmpty()) {
                result.add(StorageViews.item(i, st));
            }
        }
        return List.copyOf(result);
    }

    public static int countInventoryItem(@Nullable ServerPlayer player, String itemId) {
        if (player == null || itemId == null) return 0;
        int total = 0;
        for (ItemStack st : player.getInventory().items) {
            if (!st.isEmpty() && itemId.equals(PacketEvidenceBus.itemIdOf(st))) {
                total += st.getCount();
            }
        }
        return total;
    }

    private static void clearSpawnInvulnerability(ServerPlayer player) {
        try {
            ObfuscationReflectionHelper.setPrivateValue(ServerPlayer.class, player, 0, "f_8921_");
        } catch (Exception ignored) {
        }
    }

    @Nullable
    private static BlockPos findSafeSpawnNear(ServerLevel level, BlockPos anchor) {
        int[][] offsets = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {2, 0}, {-2, 0}, {0, 2}, {0, -2},
            {1, 1}, {-1, 1}, {1, -1}, {-1, -1}
        };
        for (int[] off : offsets) {
            BlockPos cand = anchor.offset(off[0], 0, off[1]);
            if (isStandable(level, cand)) {
                return cand;
            }
            if (isStandable(level, cand.above())) {
                return cand.above();
            }
            if (isStandable(level, cand.below())) {
                return cand.below();
            }
        }
        return isStandable(level, anchor) ? anchor : null;
    }

    private static boolean isStandable(Level level, BlockPos feet) {
        if (!level.hasChunkAt(feet) || !level.getWorldBorder().isWithinBounds(feet)
            || level.isOutsideBuildHeight(feet.above()) || level.isOutsideBuildHeight(feet.below())) return false;
        BlockState below = level.getBlockState(feet.below());
        BlockState at = level.getBlockState(feet);
        BlockState above = level.getBlockState(feet.above());
        if (below.is(Blocks.MAGMA_BLOCK) || below.is(Blocks.CACTUS) || below.is(Blocks.CAMPFIRE)
            || below.is(Blocks.SOUL_CAMPFIRE) || below.is(Blocks.POWDER_SNOW)
            || at.is(BlockTags.FIRE) || above.is(BlockTags.FIRE)
            || !at.getFluidState().isEmpty() || !above.getFluidState().isEmpty()) return false;
        return below.isFaceSturdy(level, feet.below(), net.minecraft.core.Direction.UP)
            && at.getCollisionShape(level, feet).isEmpty()
            && above.getCollisionShape(level, feet.above()).isEmpty();
    }
}
