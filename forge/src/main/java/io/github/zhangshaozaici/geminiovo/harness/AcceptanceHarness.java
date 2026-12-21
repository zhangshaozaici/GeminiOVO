package io.github.zhangshaozaici.geminiovo.harness;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import io.github.zhangshaozaici.geminiovo.companion.CompanionConnection;
import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPacketListener;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation;
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.Registries;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;
import net.minecraft.network.Connection;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.game.ClientboundBlockUpdatePacket;
import net.minecraft.network.protocol.game.ClientboundSectionBlocksUpdatePacket;
import net.minecraft.world.Container;
import net.minecraft.world.MenuProvider;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EntityType;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.HorizontalDirectionalBlock;
import net.minecraft.world.level.block.LadderBlock;
import net.minecraft.world.level.block.LeverBlock;
import net.minecraft.world.level.block.SlabBlock;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.entity.SignBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.AttachFace;
import net.minecraft.world.level.block.state.properties.BedPart;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.level.block.state.properties.ChestType;
import net.minecraft.world.level.block.state.properties.DoubleBlockHalf;
import net.minecraft.world.level.block.state.properties.Half;
import net.minecraft.world.level.block.state.properties.SlabType;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.AABB;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Isolated acceptance scenario harness.
 * Strictly gated behind -Dgeminiovo.acceptance.harness=true (disabled by default in production).
 * NEVER grants cheats or permission bypasses to the companion; acts solely as deterministic
 * world setup, simulated human/third-party player driver, packet fault controller, and ground-truth oracle.
 */
public final class AcceptanceHarness {
    private final ServerRuntime runtime;
    private final MinecraftServer server;
    private final Map<UUID, ServerPlayer> simulatedPlayers = new LinkedHashMap<>();
    private final List<Entity> spawnedTestEntities = new ArrayList<>();
    @Nullable private BlockUpdateFaultPacketListener blockFaultListener = null;
    @Nullable private CompanionPlayer blockFaultCompanion = null;
    @Nullable private ServerGamePacketListenerImpl blockFaultOrigListener = null;

    private final class BlockUpdateFaultPacketListener extends ServerGamePacketListenerImpl {
        private final PacketEvidenceBus evidenceBus;
        private final List<Packet<?>> heldBlockPackets = new ArrayList<>();
        private boolean dropMode;

        BlockUpdateFaultPacketListener(
            MinecraftServer server,
            Connection connection,
            ServerPlayer player,
            PacketEvidenceBus evidenceBus,
            boolean dropMode
        ) {
            super(server, connection, player);
            this.evidenceBus = evidenceBus;
            this.dropMode = dropMode;
        }

        @Override
        public void tick() {
            this.resetPosition();
        }

        @Override
        public void send(Packet<?> packet) {
            send(packet, null);
        }

        @Override
        public void send(Packet<?> packet, @Nullable PacketSendListener listener) {
            if (packet instanceof ClientboundBlockUpdatePacket || packet instanceof ClientboundSectionBlocksUpdatePacket) {
                if (!dropMode) {
                    synchronized (heldBlockPackets) {
                        heldBlockPackets.add(packet);
                    }
                }
                if (listener != null) {
                    listener.onSuccess();
                }
                return;
            }
            if (evidenceBus != null && packet != null) {
                evidenceBus.onServerPacketToCompanion(packet);
            }
            if (listener != null) {
                listener.onSuccess();
            }
        }

        @Override
        public void disconnect(Component reason) {
            // Managed by CompanionLifecycle
        }

        List<Packet<?>> drainHeld() {
            synchronized (heldBlockPackets) {
                List<Packet<?>> copy = new ArrayList<>(heldBlockPackets);
                heldBlockPackets.clear();
                return copy;
            }
        }
    }

    private void restoreBlockUpdateFaultListener() {
        if (blockFaultCompanion != null && blockFaultListener != null
            && blockFaultCompanion.connection == blockFaultListener && blockFaultOrigListener != null) {
            blockFaultCompanion.connection = blockFaultOrigListener;
        }
        blockFaultListener = null;
        blockFaultCompanion = null;
        blockFaultOrigListener = null;
    }

    public AcceptanceHarness(ServerRuntime runtime, MinecraftServer server) {
        this.runtime = runtime;
        this.server = server;
    }

    @Nullable
    public ServerPlayer getSimulatedPlayer(UUID uuid) {
        if (uuid == null) return null;
        ServerPlayer sp = simulatedPlayers.get(uuid);
        return (sp != null && !sp.isRemoved()) ? sp : null;
    }

    /**
     * Ticks simulated players so nearby ground ItemEntities trigger genuine vanilla
     * ItemEntity.playerTouch(simPlayer) -> PlayerEvent.ItemPickupEvent naturally.
     */
    public void tickSimulatedPlayers(ServerLevel level) {
        for (ServerPlayer sim : simulatedPlayers.values()) {
            if (sim.isRemoved() || !sim.isAlive()) continue;
            // Only the bound owner picks up items passively when items are tossed to them;
            // third-party thieves pick up explicitly via player_pickup_nearby (or direct proximity)
            if (runtime.getOwnerRegistry().isBoundOwner(sim.getUUID())) {
                AABB box = sim.getBoundingBox().inflate(1.8, 0.8, 1.8);
                List<ItemEntity> items = level.getEntitiesOfClass(ItemEntity.class, box,
                    it -> !it.isRemoved() && it.isAlive() && !it.hasPickUpDelay());
                for (ItemEntity itemEnt : items) {
                    itemEnt.playerTouch(sim);
                }
            }
            if (sim.containerMenu != null) {
                sim.containerMenu.broadcastChanges();
            }
        }
    }

    public Map<String, Object> handleScenario(String action, JsonObject params) {
        return runtime.runOnServerThread(() -> {
            try {
                return switch (action) {
                    case "reset_arena" -> resetArena(params);
                    case "bind_owner" -> bindOwner(params);
                    case "spawn_player" -> spawnPlayer(params);
                    case "move_player" -> movePlayer(params);
                    case "set_blocks" -> setBlocks(params);
                    case "set_companion_inventory" -> setCompanionInventory(params);
                    case "player_open_container" -> playerOpenContainer(params);
                    case "player_take_from_container" -> playerTakeFromContainer(params);
                    case "player_pickup_nearby" -> playerPickupNearby(params);
                    case "inject_chat" -> injectChat(params);
                    case "spawn_named_entity" -> spawnNamedEntity(params);
                    case "damage_companion" -> damageCompanion(params);
                    case "set_companion_vitals" -> setCompanionVitals(params);
                    case "set_time_of_day" -> setTimeOfDay(params);
                    case "mark_opportunity_passed" -> markOpportunityPassed(params);
                    case "simulate_owner_disconnect" -> simulateOwnerDisconnect(params);
                    case "respawn_companion" -> respawnCompanion();
                    case "packet_fault" -> packetFault(params);
                    case "inspect_truth" -> inspectTruth(params);
                    default -> Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown harness action: " + action);
                };
            } catch (Exception e) {
                return Map.of("ok", false, "error_code", "HARNESS_ERROR", "message", String.valueOf(e.getMessage()));
            }
        });
    }

    private Map<String, Object> resetArena(JsonObject params) {
        ServerLevel level = server.overworld();
        BlockPosDto origin = parsePos(params.getAsJsonObject("origin"), new BlockPosDto(0, 64, 0));
        int radius = params.has("radius") ? Math.min(32, params.get("radius").getAsInt()) : 24;

        // Reset faults, protections, and active plan state cleanly
        restoreBlockUpdateFaultListener();
        runtime.getEvidenceBus().resetFaults();
        runtime.getAccessPolicy().clearAll();
        runtime.getCompanionStore().syncProtectionsFrom(runtime.getAccessPolicy());
        runtime.getOperationJournal().clear();
        runtime.getCompanionStore().setUnresolvedOps(List.of());
        runtime.getActionControl().clearForArenaReset(runtime.getCompanionLifecycle().getCompanion());
        var ac = runtime.getActionControl();
        runtime.getCompanionStore().setStopState(ac.isStopped(), ac.getStopGeneration(), ac.getStopReason(), List.of());

        // Clear spawned test entities & ground items in arena
        for (Entity ent : spawnedTestEntities) {
            if (!ent.isRemoved()) ent.discard();
        }
        spawnedTestEntities.clear();

        AABB arenaBox = new AABB(
            origin.x() - radius - 2, origin.y() - 2, origin.z() - radius - 2,
            origin.x() + radius + 2, origin.y() + 12, origin.z() + radius + 2
        );
        for (ItemEntity itemEnt : level.getEntitiesOfClass(ItemEntity.class, arenaBox)) {
            itemEnt.discard();
        }

        // Remove previous simulated players cleanly
        for (ServerPlayer sp : simulatedPlayers.values()) {
            if (sp.containerMenu != sp.inventoryMenu) sp.closeContainer();
            if (!sp.isRemoved()) sp.discard();
        }
        simulatedPlayers.clear();

        // Build flat stone floor at origin.y - 1 and clear air at origin.y .. origin.y + 5
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        for (int x = origin.x() - radius; x <= origin.x() + radius; x++) {
            for (int z = origin.z() - radius; z <= origin.z() + radius; z++) {
                cursor.set(x, origin.y() - 1, z);
                level.setBlock(cursor, Blocks.STONE.defaultBlockState(), 2);
                for (int y = origin.y(); y <= origin.y() + 5; y++) {
                    cursor.set(x, y, z);
                    BlockState cur = level.getBlockState(cursor);
                    if (!cur.isAir()) {
                        BlockEntity be = level.getBlockEntity(cursor);
                        if (be instanceof Container c) {
                            c.clearContent();
                        }
                        level.setBlock(cursor, Blocks.AIR.defaultBlockState(), 2);
                    }
                }
            }
        }

        // Reposition companion safely to arena origin if already present
        CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
        if (comp != null && !comp.isRemoved()) {
            runtime.getSelfRescueController().cancelActiveRescue(comp);
            comp.clearMovementIntent();
            if (comp.isPassenger()) comp.stopRiding();
            if (comp.isSleeping()) comp.stopSleeping();
            comp.closeContainer();
            comp.setHealth(comp.getMaxHealth());
            comp.getFoodData().setFoodLevel(20);
            comp.getFoodData().setSaturation(5.0F);
            comp.setAirSupply(comp.getMaxAirSupply());
            comp.clearFire();
            comp.teleportTo(level, origin.x() + 0.5, origin.y(), origin.z() + 0.5, 0.0F, 0.0F);
        }

        return Map.of("ok", true, "origin", posToMap(origin), "radius", radius);
    }

    private Map<String, Object> bindOwner(JsonObject params) throws Exception {
        UUID uuid = UUID.fromString(params.get("owner_uuid").getAsString());
        String name = params.has("owner_name") ? params.get("owner_name").getAsString() : "AcceptanceOwner";
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(-3, 64, 0));

        var bound = runtime.getOwnerRegistry().bind(uuid, name);
        ServerPlayer sp = ensureSimulatedPlayer(uuid, name, pos);
        applyPlayerInventory(sp, params.getAsJsonArray("inventory"),
            params.has("fill_inventory_with") && !params.get("fill_inventory_with").isJsonNull()
                ? params.get("fill_inventory_with").getAsString() : null);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("owner_uuid", bound.ownerUuid().toString());
        out.put("owner_name", bound.ownerName());
        out.put("bound_at", bound.boundAt());
        out.put("pos", posToMap(pos));
        return out;
    }

    private Map<String, Object> spawnPlayer(JsonObject params) {
        UUID uuid = UUID.fromString(params.get("uuid").getAsString());
        String name = params.has("name") ? params.get("name").getAsString() : "SimulatedPlayer";
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
        ServerPlayer sp = ensureSimulatedPlayer(uuid, name, pos);
        applyPlayerInventory(sp, params.getAsJsonArray("inventory"),
            params.has("fill_inventory_with") && !params.get("fill_inventory_with").isJsonNull()
                ? params.get("fill_inventory_with").getAsString() : null);

        return Map.of("ok", true, "uuid", uuid.toString(), "name", name, "pos", posToMap(pos));
    }

    private Map<String, Object> movePlayer(JsonObject params) {
        UUID uuid = UUID.fromString(params.get("uuid").getAsString());
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
        ServerPlayer sp = findAnyPlayer(uuid);
        if (sp == null) {
            return Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Player not found: " + uuid);
        }
        sp.moveTo(pos.x() + 0.5, pos.y(), pos.z() + 0.5, sp.getYRot(), sp.getXRot());
        return Map.of("ok", true, "uuid", uuid.toString(), "pos", posToMap(pos));
    }

    @Nullable
    private ServerLevel resolveHarnessLevel(JsonObject params) {
        if (params != null && params.has("dimension") && !params.get("dimension").isJsonNull()) {
            String dim = params.get("dimension").getAsString();
            ResourceLocation rl = ResourceLocation.tryParse(dim);
            if (rl != null) {
                return server.getLevel(ResourceKey.create(Registries.DIMENSION, rl));
            }
            return null;
        }
        return server.overworld();
    }

    private Map<String, Object> setBlocks(JsonObject params) {
        ServerLevel defaultLevel = resolveHarnessLevel(params);
        if (defaultLevel == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown dimension");
        }
        JsonArray arr = params.getAsJsonArray("blocks");
        if (arr == null) return Map.of("ok", true, "placed", 0);
        int count = 0;

        for (JsonElement el : arr) {
            JsonObject b = el.getAsJsonObject();
            ServerLevel level = (b.has("dimension") && !b.get("dimension").isJsonNull())
                ? resolveHarnessLevel(b) : defaultLevel;
            if (level == null) {
                return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown block dimension");
            }
            BlockPosDto pos = parsePos(b.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
            BlockPos mcPos = pos.toBlockPos();
            String blockId = b.get("block_id").getAsString();

            ResourceLocation blockKey = ResourceLocation.tryParse(blockId);
            Block block = blockKey == null ? Blocks.AIR : ForgeRegistries.BLOCKS.getValue(blockKey);
            if (block == null) block = Blocks.AIR;
            BlockState state = block.defaultBlockState();

            if (block instanceof ChestBlock) {
                if (b.has("facing") && !b.get("facing").isJsonNull()) {
                    Direction dir = Direction.byName(b.get("facing").getAsString().toLowerCase());
                    if (dir != null && dir.getAxis().isHorizontal()) {
                        state = state.setValue(ChestBlock.FACING, dir);
                    }
                }
                if (b.has("chest_type") && !b.get("chest_type").isJsonNull()) {
                    String ct = b.get("chest_type").getAsString().toLowerCase();
                    ChestType type = switch (ct) {
                        case "left" -> ChestType.LEFT;
                        case "right" -> ChestType.RIGHT;
                        default -> ChestType.SINGLE;
                    };
                    state = state.setValue(ChestBlock.TYPE, type);
                }
            } else {
                if (b.has("facing") && !b.get("facing").isJsonNull()) {
                    Direction dir = Direction.byName(b.get("facing").getAsString().toLowerCase());
                    if (dir != null && dir.getAxis().isHorizontal() && state.hasProperty(HorizontalDirectionalBlock.FACING)) {
                        state = state.setValue(HorizontalDirectionalBlock.FACING, dir);
                    }
                }
                if (block instanceof SlabBlock && b.has("type") && !b.get("type").isJsonNull()) {
                    SlabType st = switch (b.get("type").getAsString().toLowerCase()) {
                        case "top" -> SlabType.TOP;
                        case "double" -> SlabType.DOUBLE;
                        default -> SlabType.BOTTOM;
                    };
                    state = state.setValue(SlabBlock.TYPE, st);
                }
                if (block instanceof StairBlock && b.has("half") && !b.get("half").isJsonNull()) {
                    Half h = "top".equalsIgnoreCase(b.get("half").getAsString()) ? Half.TOP : Half.BOTTOM;
                    state = state.setValue(StairBlock.HALF, h);
                }
                if (block instanceof DoorBlock && b.has("half") && !b.get("half").isJsonNull()) {
                    DoubleBlockHalf dh = "upper".equalsIgnoreCase(b.get("half").getAsString())
                        ? DoubleBlockHalf.UPPER : DoubleBlockHalf.LOWER;
                    state = state.setValue(DoorBlock.HALF, dh);
                }
                if (block instanceof BedBlock && b.has("part") && !b.get("part").isJsonNull()) {
                    BedPart bp = "head".equalsIgnoreCase(b.get("part").getAsString())
                        ? BedPart.HEAD : BedPart.FOOT;
                    state = state.setValue(BedBlock.PART, bp);
                }
                if (block instanceof LeverBlock) {
                    if (b.has("face") && !b.get("face").isJsonNull()) {
                        AttachFace af = switch (b.get("face").getAsString().toLowerCase()) {
                            case "floor" -> AttachFace.FLOOR;
                            case "ceiling" -> AttachFace.CEILING;
                            default -> AttachFace.WALL;
                        };
                        state = state.setValue(LeverBlock.FACE, af);
                    }
                    if (b.has("powered") && !b.get("powered").isJsonNull()) {
                        state = state.setValue(LeverBlock.POWERED, b.get("powered").getAsBoolean());
                    }
                }
                if (b.has("open") && !b.get("open").isJsonNull() && state.hasProperty(BlockStateProperties.OPEN)) {
                    state = state.setValue(BlockStateProperties.OPEN, b.get("open").getAsBoolean());
                }
                if (b.has("waterlogged") && !b.get("waterlogged").isJsonNull() && state.hasProperty(BlockStateProperties.WATERLOGGED)) {
                    state = state.setValue(BlockStateProperties.WATERLOGGED, b.get("waterlogged").getAsBoolean());
                }
            }

            // Clear existing container contents before replacing
            BlockEntity oldBe = level.getBlockEntity(mcPos);
            if (oldBe instanceof Container oldC) {
                oldC.clearContent();
            }

            // Flag 2 | 16 (UPDATE_CLIENTS | UPDATE_KNOWN_SHAPE) preserves explicit double-chest left/right types
            level.setBlock(mcPos, state, 2 | 16);

            BlockEntity be = level.getBlockEntity(mcPos);
            if (b.has("items") && b.get("items").isJsonArray() && be != null) {
                if (be instanceof Container container) {
                    container.clearContent();
                    for (JsonElement itemEl : b.getAsJsonArray("items")) {
                        JsonObject it = itemEl.getAsJsonObject();
                        int slot = it.get("slot").getAsInt();
                        ItemStack stack = parseItemStack(it);
                        if (slot >= 0 && slot < container.getContainerSize()) {
                            container.setItem(slot, stack);
                        }
                    }
                    container.setChanged();
                } else {
                    IItemHandler handler = resolveItemHandlerForTruth(be);
                    if (handler != null) {
                        for (JsonElement itemEl : b.getAsJsonArray("items")) {
                            JsonObject it = itemEl.getAsJsonObject();
                            int slot = it.get("slot").getAsInt();
                            ItemStack stack = parseItemStack(it);
                            if (slot >= 0 && slot < handler.getSlots()) {
                                handler.insertItem(slot, stack, false);
                            }
                        }
                    }
                }
            }

            if (b.has("sign_lines") && b.get("sign_lines").isJsonArray() && be instanceof SignBlockEntity signBe) {
                JsonArray lines = b.getAsJsonArray("sign_lines");
                signBe.updateText(signText -> {
                    var updated = signText;
                    for (int i = 0; i < Math.min(4, lines.size()); i++) {
                        updated = updated.setMessage(i, Component.literal(lines.get(i).getAsString()));
                    }
                    return updated;
                }, true);
                signBe.setChanged();
            }

            count++;
        }
        return Map.of("ok", true, "placed", count);
    }

    @Nullable
    private static IItemHandler resolveItemHandlerForTruth(BlockEntity be) {
        var nullCap = be.getCapability(ForgeCapabilities.ITEM_HANDLER, null);
        if (nullCap.isPresent()) {
            IItemHandler h = nullCap.orElseThrow(IllegalStateException::new);
            if (h.getSlots() > 0) return h;
        }
        for (Direction dir : Direction.values()) {
            var cap = be.getCapability(ForgeCapabilities.ITEM_HANDLER, dir);
            if (cap.isPresent()) {
                IItemHandler h = cap.orElseThrow(IllegalStateException::new);
                if (h.getSlots() > 0) return h;
            }
        }
        return null;
    }

    private Map<String, Object> setCompanionInventory(JsonObject params) {
        CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
        if (comp == null) {
            return Map.of("ok", false, "error_code", "WORLD_NOT_READY", "message", "Companion not present");
        }
        var inv = comp.getInventory();
        inv.clearContent();

        if (params.has("leave_free_capacity_for") && params.get("leave_free_capacity_for").isJsonObject()) {
            JsonObject spec = params.getAsJsonObject("leave_free_capacity_for");
            String targetItemId = spec.get("item_id").getAsString();
            int maxFree = Math.max(0, spec.get("max_count").getAsInt());
            Item targetItem = resolveItem(targetItemId);
            int maxStack = targetItem.getMaxStackSize();

            // Fill 35 slots with full stacks of filler (cobblestone, or dirt if target IS cobblestone)
            Item filler = targetItem == Items.COBBLESTONE ? Items.DIRT : Items.COBBLESTONE;
            for (int slot = 0; slot < 35; slot++) {
                inv.setItem(slot, new ItemStack(filler, filler.getMaxStackSize()));
            }
            if (maxFree >= maxStack) {
                inv.setItem(35, ItemStack.EMPTY);
            } else {
                int prefill = Math.max(0, maxStack - maxFree);
                inv.setItem(35, prefill > 0 ? new ItemStack(targetItem, prefill) : ItemStack.EMPTY);
            }
        } else if (params.has("items") && params.get("items").isJsonArray()) {
            for (JsonElement el : params.getAsJsonArray("items")) {
                JsonObject it = el.getAsJsonObject();
                int slot = it.get("slot").getAsInt();
                if (slot >= 0 && slot < inv.items.size()) {
                    inv.setItem(slot, parseItemStack(it));
                }
            }
        }

        inv.setChanged();
        comp.inventoryMenu.broadcastFullState();
        return Map.of("ok", true, "inventory", itemsToMaps(CompanionLifecycle.snapshotInventory(comp)));
    }

    private Map<String, Object> playerOpenContainer(JsonObject params) {
        UUID uuid = UUID.fromString(params.get("player_uuid").getAsString());
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
        ServerPlayer sp = findAnyPlayer(uuid);
        if (sp == null) {
            return Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Player not found: " + uuid);
        }
        ServerLevel level = server.overworld();
        BlockPos mcPos = pos.toBlockPos();
        BlockState state = level.getBlockState(mcPos);
        MenuProvider provider = state.getBlock() instanceof ChestBlock cb
            ? cb.getMenuProvider(state, level, mcPos)
            : (level.getBlockEntity(mcPos) instanceof MenuProvider mp ? mp : state.getMenuProvider(level, mcPos));
        if (provider == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "No container at " + pos.key());
        }
        sp.openMenu(provider);
        boolean open = sp.containerMenu != sp.inventoryMenu;
        return Map.of("ok", true, "menu_open", open, "container_id", sp.containerMenu.containerId);
    }

    private Map<String, Object> playerTakeFromContainer(JsonObject params) {
        UUID uuid = UUID.fromString(params.get("player_uuid").getAsString());
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
        String itemId = params.get("item_id").getAsString();
        int count = params.get("count").getAsInt();

        ServerPlayer sp = findAnyPlayer(uuid);
        if (sp == null) {
            return Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Player not found: " + uuid);
        }
        ServerLevel level = server.overworld();
        BlockPos mcPos = pos.toBlockPos();
        BlockState state = level.getBlockState(mcPos);
        Container container = state.getBlock() instanceof ChestBlock cb
            ? ChestBlock.getContainer(cb, state, level, mcPos, true)
            : (level.getBlockEntity(mcPos) instanceof Container c ? c : null);
        if (container == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "No container at " + pos.key());
        }

        int remaining = count;
        int taken = 0;
        for (int i = 0; i < container.getContainerSize() && remaining > 0; i++) {
            ItemStack st = container.getItem(i);
            if (st.isEmpty() || !itemId.equals(PacketEvidenceBus.itemIdOf(st))) continue;
            int take = Math.min(remaining, st.getCount());
            ItemStack removed = container.removeItem(i, take);
            sp.getInventory().add(removed);
            taken += take;
            remaining -= take;
        }
        container.setChanged();

        // Broadcast genuine container sync packets ONLY; never hint OperationJournal about third-party interference
        if (taken > 0) {
            CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
            if (comp != null && comp.containerMenu != comp.inventoryMenu) {
                comp.containerMenu.broadcastChanges();
            }
        }
        return Map.of("ok", true, "taken", taken);
    }

    private Map<String, Object> playerPickupNearby(JsonObject params) {
        UUID uuid = UUID.fromString(params.get("player_uuid").getAsString());
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));
        double radius = params.has("radius") ? params.get("radius").getAsDouble() : 5.0;

        ServerPlayer sp = findAnyPlayer(uuid);
        if (sp == null) {
            return Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Player not found: " + uuid);
        }
        sp.moveTo(pos.x() + 0.5, pos.y(), pos.z() + 0.5, sp.getYRot(), sp.getXRot());
        ServerLevel level = server.overworld();
        AABB box = new AABB(
            pos.x() - radius, pos.y() - 3, pos.z() - radius,
            pos.x() + radius + 1, pos.y() + 4, pos.z() + radius + 1
        );
        List<ItemEntity> items = level.getEntitiesOfClass(ItemEntity.class, box, it -> !it.isRemoved() && it.isAlive());
        int touched = 0;
        for (ItemEntity itemEnt : items) {
            itemEnt.setNoPickUpDelay();
            itemEnt.playerTouch(sp);
            touched++;
        }
        return Map.of("ok", true, "touched_entities", touched, "inventory", itemsToMaps(CompanionLifecycle.snapshotInventory(sp)));
    }

    private Map<String, Object> injectChat(JsonObject params) {
        UUID senderUuid = UUID.fromString(params.get("sender_uuid").getAsString());
        String senderName = params.has("sender_name") ? params.get("sender_name").getAsString() : "Player";
        String text = params.get("text").getAsString();
        runtime.handleIncomingPlayerChat(senderUuid, senderName, text);
        return Map.of("ok", true, "dispatched", true);
    }

    private Map<String, Object> spawnNamedEntity(JsonObject params) {
        String entityTypeStr = params.get("entity_type").getAsString();
        String name = params.has("name") && !params.get("name").isJsonNull() ? params.get("name").getAsString() : "";
        BlockPosDto pos = parsePos(params.getAsJsonObject("pos"), new BlockPosDto(0, 64, 0));

        ServerLevel level = resolveHarnessLevel(params);
        if (level == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown dimension");
        }
        ResourceLocation entKey = ResourceLocation.tryParse(entityTypeStr);
        EntityType<?> type = entKey == null ? EntityType.ARMOR_STAND : ForgeRegistries.ENTITY_TYPES.getValue(entKey);
        if (type == null) type = EntityType.ARMOR_STAND;
        Entity ent = type.create(level);
        if (ent == null) {
            return Map.of("ok", false, "error_code", "HARNESS_ERROR", "message", "Failed to create entity: " + entityTypeStr);
        }
        ent.moveTo(pos.x() + 0.5, pos.y(), pos.z() + 0.5, 0.0F, 0.0F);
        if (!name.isEmpty()) {
            ent.setCustomName(Component.literal(name));
            ent.setCustomNameVisible(true);
        }
        level.addFreshEntity(ent);
        spawnedTestEntities.add(ent);
        return Map.of("ok", true, "entity_uuid", ent.getUUID().toString(), "entity_id", ent.getId(), "name", name);
    }

    private Map<String, Object> damageCompanion(JsonObject params) {
        CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
        if (comp == null) {
            return Map.of("ok", false, "error_code", "WORLD_NOT_READY", "message", "Companion not present");
        }
        float amount = params.has("amount") ? params.get("amount").getAsFloat() : 4.0F;
        boolean lethal = params.has("lethal") && params.get("lethal").getAsBoolean();
        ServerLevel level = comp.serverLevel();
        Entity attacker = null;
        if (params.has("source_entity_uuid") && !params.get("source_entity_uuid").isJsonNull()) {
            UUID attUuid = UUID.fromString(params.get("source_entity_uuid").getAsString());
            attacker = level.getEntity(attUuid);
        }

        comp.invulnerableTime = 0;
        if (lethal) {
            comp.hurt(level.damageSources().genericKill(), Math.max(amount, comp.getMaxHealth() * 5.0F));
        } else if (attacker instanceof net.minecraft.world.entity.LivingEntity living) {
            comp.hurt(level.damageSources().mobAttack(living), amount);
        } else {
            comp.hurt(level.damageSources().generic(), amount);
        }
        return Map.of(
            "ok", true,
            "alive", comp.isAlive(),
            "health", comp.getHealth(),
            "companion_uuid", comp.getUUID().toString()
        );
    }

    private Map<String, Object> setCompanionVitals(JsonObject params) {
        CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
        if (comp == null) {
            return Map.of("ok", false, "error_code", "WORLD_NOT_READY", "message", "Companion not present");
        }
        if (params.has("health") && !params.get("health").isJsonNull()) {
            comp.setHealth(params.get("health").getAsFloat());
        }
        if (params.has("food_level") && !params.get("food_level").isJsonNull()) {
            comp.getFoodData().setFoodLevel(params.get("food_level").getAsInt());
        }
        if (params.has("saturation") && !params.get("saturation").isJsonNull()) {
            comp.getFoodData().setSaturation(params.get("saturation").getAsFloat());
        }
        if (params.has("air_supply") && !params.get("air_supply").isJsonNull()) {
            comp.setAirSupply(params.get("air_supply").getAsInt());
        }
        if (params.has("on_fire_seconds") && !params.get("on_fire_seconds").isJsonNull()) {
            comp.setSecondsOnFire(params.get("on_fire_seconds").getAsInt());
        }
        return Map.of(
            "ok", true,
            "health", comp.getHealth(),
            "food_level", comp.getFoodData().getFoodLevel(),
            "saturation", comp.getFoodData().getSaturationLevel(),
            "air_supply", comp.getAirSupply()
        );
    }

    private Map<String, Object> setTimeOfDay(JsonObject params) {
        ServerLevel level = resolveHarnessLevel(params);
        if (level == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown dimension");
        }
        long time = params.has("time") ? params.get("time").getAsLong() : 13000L;
        level.setDayTime(time);
        return Map.of("ok", true, "day_time", level.getDayTime());
    }

    private Map<String, Object> markOpportunityPassed(JsonObject params) {
        String proposalId = params.get("proposal_id").getAsString();
        String ownerUuid = params.has("owner_uuid") && !params.get("owner_uuid").isJsonNull()
            ? params.get("owner_uuid").getAsString()
            : (runtime.getOwnerRegistry().getOwnerUuid() != null ? runtime.getOwnerRegistry().getOwnerUuid().toString() : "");
        var key = new io.github.zhangshaozaici.geminiovo.planning.ProposalKey(proposalId, ownerUuid, runtime.getWorldId());
        var updated = runtime.getActionControl().getOpportunisticCoordinator().markOpportunityPassed(key);
        return Map.of(
            "ok", updated != null,
            "status", updated == null ? "not_found" : updated.getStatus().name().toLowerCase()
        );
    }

    private Map<String, Object> simulateOwnerDisconnect(JsonObject params) {
        UUID uuid = params.has("owner_uuid") && !params.get("owner_uuid").isJsonNull()
            ? UUID.fromString(params.get("owner_uuid").getAsString())
            : runtime.getOwnerRegistry().getOwnerUuid();
        ServerPlayer sp = uuid != null ? findAnyPlayer(uuid) : null;
        if (sp == null) {
            return Map.of("ok", false, "error_code", "NOT_FOUND", "message", "Owner player not found");
        }
        runtime.handlePlayerLoggedOut(sp);
        return Map.of("ok", true, "disconnected", true);
    }

    private Map<String, Object> respawnCompanion() {
        ServerPlayer owner = runtime.findBoundOwner();
        CompanionPlayer fresh = runtime.getCompanionLifecycle().respawn(owner);
        return Map.of(
            "ok", true,
            "alive", fresh.isAlive(),
            "health", fresh.getHealth(),
            "companion_uuid", fresh.getUUID().toString(),
            "pos", posToMap(BlockPosDto.from(fresh.blockPosition()))
        );
    }

    private Map<String, Object> packetFault(JsonObject params) {
        String modeStr = params.has("mode") ? params.get("mode").getAsString().toLowerCase() : "normal";
        String matchStr = params.has("match") && !params.get("match").isJsonNull()
            ? params.get("match").getAsString().toLowerCase() : "all";
        int dupCount = params.has("duplicate_count") ? params.get("duplicate_count").getAsInt() : 1;

        if ("block_update".equals(matchStr)) {
            CompanionPlayer comp = runtime.getCompanionLifecycle().getCompanion();
            if ("hold".equals(modeStr) || "drop".equals(modeStr)) {
                boolean drop = "drop".equals(modeStr);
                if (comp == null || comp.connection == null) {
                    return Map.of("ok", false, "error_code", "WORLD_NOT_READY", "message", "Companion not present");
                }
                if (blockFaultListener == null || blockFaultCompanion != comp) {
                    restoreBlockUpdateFaultListener();
                    blockFaultOrigListener = comp.connection;
                    blockFaultCompanion = comp;
                    blockFaultListener = new BlockUpdateFaultPacketListener(
                        server, comp.connection.connection, comp, runtime.getEvidenceBus(), drop
                    );
                    comp.connection = blockFaultListener;
                } else {
                    blockFaultListener.dropMode = drop;
                }
            } else if ("release".equals(modeStr)) {
                List<Packet<?>> held = blockFaultListener != null ? blockFaultListener.drainHeld() : List.of();
                restoreBlockUpdateFaultListener();
                int copies = Math.max(1, dupCount);
                for (Packet<?> pkt : held) {
                    for (int c = 0; c < copies; c++) {
                        runtime.getEvidenceBus().onServerPacketToCompanion(pkt);
                    }
                }
            } else {
                restoreBlockUpdateFaultListener();
            }
            return Map.of("ok", true, "mode", modeStr, "match", matchStr, "duplicate_count", dupCount);
        }

        PacketEvidenceBus.FaultMatch match = switch (matchStr) {
            case "container_sync" -> PacketEvidenceBus.FaultMatch.CONTAINER_SYNC;
            case "delivery_attribution" -> PacketEvidenceBus.FaultMatch.DELIVERY_ATTRIBUTION;
            default -> PacketEvidenceBus.FaultMatch.ALL;
        };

        switch (modeStr) {
            case "hold" -> runtime.getEvidenceBus().configureFault(PacketEvidenceBus.FaultMode.HOLD, match, 1);
            case "drop" -> runtime.getEvidenceBus().configureFault(PacketEvidenceBus.FaultMode.DROP, match, 1);
            case "release" -> runtime.getEvidenceBus().releaseHeld(dupCount);
            default -> {
                restoreBlockUpdateFaultListener();
                runtime.getEvidenceBus().resetFaults();
            }
        }
        return Map.of("ok", true, "mode", modeStr, "match", matchStr, "duplicate_count", dupCount);
    }

    private Map<String, Object> inspectTruth(JsonObject params) {
        ServerLevel level = resolveHarnessLevel(params);
        if (level == null) {
            return Map.of("ok", false, "error_code", "INVALID_PARAMS", "message", "Unknown dimension");
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);

        // 1. Companion ground truth
        if (params.has("check_companion") && params.get("check_companion").getAsBoolean()) {
            CompanionLifecycle lc = runtime.getCompanionLifecycle();
            CompanionPlayer comp = lc.getCompanion();
            Map<String, Object> cMap = new LinkedHashMap<>();
            cMap.put("present", lc.isPresent());
            cMap.put("alive", lc.isAlive());
            cMap.put("uuid", lc.getCompanionUuid().toString());
            cMap.put("holding_chunk_tickets", lc.isHoldingChunkTickets());
            if (comp != null) {
                cMap.put("pos", Map.of("x", comp.getX(), "y", comp.getY(), "z", comp.getZ()));
                cMap.put("health", comp.getHealth());
                cMap.put("food_level", comp.getFoodData().getFoodLevel());
                cMap.put("saturation", comp.getFoodData().getSaturationLevel());
                cMap.put("air_supply", comp.getAirSupply());
                cMap.put("is_sleeping", comp.isSleeping());
                cMap.put("is_passenger", comp.isPassenger());
                cMap.put("vehicle_uuid", comp.getVehicle() == null ? null : comp.getVehicle().getUUID().toString());
                cMap.put("vehicle_type", comp.getVehicle() == null ? null
                    : io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.entityTypeIdOf(comp.getVehicle()));
                cMap.put("is_using_item", comp.isUsingItem());
                cMap.put("on_fire", comp.isOnFire());
                cMap.put("in_lava", comp.isInLava());
                cMap.put("menu_open", comp.containerMenu != comp.inventoryMenu);
                cMap.put("menu_generation", runtime.getEvidenceBus().getCurrentMenuGeneration());
                cMap.put("selected_hotbar_slot", comp.getInventory().selected);
                cMap.put("inventory", itemsToMaps(CompanionLifecycle.snapshotInventory(comp)));
            } else {
                cMap.put("pos", null);
                cMap.put("health", 0.0);
                cMap.put("food_level", 0);
                cMap.put("saturation", 0.0);
                cMap.put("air_supply", 0);
                cMap.put("is_sleeping", false);
                cMap.put("is_passenger", false);
                cMap.put("vehicle_uuid", null);
                cMap.put("vehicle_type", null);
                cMap.put("is_using_item", false);
                cMap.put("on_fire", false);
                cMap.put("in_lava", false);
                cMap.put("menu_open", false);
                cMap.put("menu_generation", 0L);
                cMap.put("selected_hotbar_slot", 0);
                cMap.put("inventory", List.of());
            }
            out.put("companion", cMap);
        }

        // 2. Players ground truth
        if (params.has("player_uuids") && params.get("player_uuids").isJsonArray()) {
            Map<String, Object> playersMap = new LinkedHashMap<>();
            for (JsonElement el : params.getAsJsonArray("player_uuids")) {
                UUID u = UUID.fromString(el.getAsString());
                ServerPlayer sp = findAnyPlayer(u);
                if (sp != null) {
                    Map<String, Object> pMap = new LinkedHashMap<>();
                    pMap.put("present", true);
                    pMap.put("pos", Map.of("x", sp.getX(), "y", sp.getY(), "z", sp.getZ()));
                    pMap.put("menu_open", sp.containerMenu != sp.inventoryMenu);
                    pMap.put("inventory", itemsToMaps(CompanionLifecycle.snapshotInventory(sp)));
                    playersMap.put(u.toString(), pMap);
                } else {
                    playersMap.put(u.toString(), Map.of("present", false, "inventory", List.of(), "menu_open", false));
                }
            }
            out.put("players", playersMap);
        }

        // 3. Containers ground truth (strictly checking hasChunk first!)
        if (params.has("container_positions") && params.get("container_positions").isJsonArray()) {
            Map<String, Object> cMap = new LinkedHashMap<>();
            for (JsonElement el : params.getAsJsonArray("container_positions")) {
                BlockPosDto pos = parsePos(el.getAsJsonObject(), new BlockPosDto(0, 64, 0));
                int cx = pos.x() >> 4;
                int cz = pos.z() >> 4;
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    cMap.put(pos.key(), Map.of("loaded", false, "items", List.of()));
                    continue;
                }
                BlockPos mcPos = pos.toBlockPos();
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) {
                    cMap.put(pos.key(), Map.of("loaded", false, "items", List.of()));
                    continue;
                }
                BlockState state = chunk.getBlockState(mcPos);
                BlockEntity be = chunk.getBlockEntity(mcPos);
                List<Map<String, Object>> items = new ArrayList<>();
                String capabilitySource = "none";
                int slotLimit = 0;
                if (be != null) {
                    IItemHandler handler = (be instanceof ChestBlockEntity) ? null : resolveItemHandlerForTruth(be);
                    if (handler != null) {
                        capabilitySource = "item_handler";
                        for (int s = 0; s < handler.getSlots(); s++) {
                            slotLimit = Math.max(slotLimit, handler.getSlotLimit(s));
                            ItemStack st = handler.getStackInSlot(s);
                            if (!st.isEmpty()) {
                                items.add(Map.of(
                                    "slot", s,
                                    "item_id", PacketEvidenceBus.itemIdOf(st),
                                    "count", st.getCount()
                                ));
                            }
                        }
                    } else if (be instanceof Container container) {
                        capabilitySource = "container";
                        slotLimit = container.getMaxStackSize();
                        for (int s = 0; s < container.getContainerSize(); s++) {
                            ItemStack st = container.getItem(s);
                            if (!st.isEmpty()) {
                                items.add(Map.of(
                                    "slot", s,
                                    "item_id", PacketEvidenceBus.itemIdOf(st),
                                    "count", st.getCount()
                                ));
                            }
                        }
                    }
                }
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("loaded", true);
                entry.put("block_id", WorldObservation.blockIdOf(state));
                entry.put("capability_source", capabilitySource);
                entry.put("slot_limit", slotLimit);
                if (state.hasProperty(BlockStateProperties.OPEN)) {
                    entry.put("open", state.getValue(BlockStateProperties.OPEN));
                }
                if (state.hasProperty(BlockStateProperties.POWERED)) {
                    entry.put("powered", state.getValue(BlockStateProperties.POWERED));
                }
                if (state.hasProperty(HorizontalDirectionalBlock.FACING)) {
                    entry.put("facing", state.getValue(HorizontalDirectionalBlock.FACING).getName());
                }
                entry.put("items", items);
                cMap.put(pos.key(), entry);
            }
            out.put("containers", cMap);
        }

        // 4. Chunk load states (strictly read-only hasChunk!)
        if (params.has("chunk_coords") && params.get("chunk_coords").isJsonArray()) {
            Map<String, Object> chMap = new LinkedHashMap<>();
            for (JsonElement el : params.getAsJsonArray("chunk_coords")) {
                JsonObject c = el.getAsJsonObject();
                int cx = c.get("cx").getAsInt();
                int cz = c.get("cz").getAsInt();
                boolean loaded = level.getChunkSource().hasChunk(cx, cz);
                chMap.put(cx + "," + cz, Map.of("loaded", loaded));
            }
            out.put("chunks", chMap);
        }

        // 4.5 Entities ground truth
        if (params.has("entity_uuids") && params.get("entity_uuids").isJsonArray()) {
            Map<String, Object> eMap = new LinkedHashMap<>();
            for (JsonElement el : params.getAsJsonArray("entity_uuids")) {
                UUID u = UUID.fromString(el.getAsString());
                Entity e = level.getEntity(u);
                if (e != null) {
                    Map<String, Object> em = new LinkedHashMap<>();
                    em.put("present", true);
                    em.put("alive", e.isAlive());
                    em.put("removed", e.isRemoved());
                    em.put("type", io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.entityTypeIdOf(e));
                    em.put("pos", Map.of("x", e.getX(), "y", e.getY(), "z", e.getZ()));
                    em.put("health", e instanceof net.minecraft.world.entity.LivingEntity le ? le.getHealth() : null);
                    em.put("passenger_count", e.getPassengers().size());
                    eMap.put(u.toString(), em);
                } else {
                    eMap.put(u.toString(), Map.of("present", false, "alive", false, "removed", true));
                }
            }
            out.put("entities", eMap);
        }

        // 5. Ground items near arena origin
        AABB groundBox = new AABB(-32, 58, -32, 32, 76, 32);
        List<Map<String, Object>> groundItems = new ArrayList<>();
        for (ItemEntity ent : level.getEntitiesOfClass(ItemEntity.class, groundBox, it -> !it.isRemoved() && it.isAlive())) {
            ItemStack st = ent.getItem();
            if (!st.isEmpty()) {
                groundItems.add(Map.of(
                    "entity_uuid", ent.getUUID().toString(),
                    "item_id", PacketEvidenceBus.itemIdOf(st),
                    "count", st.getCount(),
                    "pos", Map.of("x", ent.getX(), "y", ent.getY(), "z", ent.getZ())
                ));
            }
        }
        out.put("ground_items", groundItems);
        return out;
    }

    private ServerPlayer ensureSimulatedPlayer(UUID uuid, String name, BlockPosDto pos) {
        ServerPlayer existing = simulatedPlayers.get(uuid);
        ServerLevel level = server.overworld();
        if (existing != null && !existing.isRemoved()) {
            existing.moveTo(pos.x() + 0.5, pos.y(), pos.z() + 0.5, 0.0F, 0.0F);
            return existing;
        }
        GameProfile profile = new GameProfile(uuid, name);
        ServerPlayer sim = new ServerPlayer(server, level, profile);
        CompanionConnection conn = new CompanionConnection(null);
        sim.connection = new CompanionPacketListener(server, conn, sim, null);
        sim.setGameMode(GameType.SURVIVAL);
        sim.moveTo(pos.x() + 0.5, pos.y(), pos.z() + 0.5, 0.0F, 0.0F);
        simulatedPlayers.put(uuid, sim);
        return sim;
    }

    @Nullable
    private ServerPlayer findAnyPlayer(UUID uuid) {
        ServerPlayer real = server.getPlayerList().getPlayer(uuid);
        if (real != null) return real;
        return getSimulatedPlayer(uuid);
    }

    private void applyPlayerInventory(ServerPlayer sp, @Nullable JsonArray items, @Nullable String fillWith) {
        var inv = sp.getInventory();
        inv.clearContent();
        if (fillWith != null && !fillWith.isBlank()) {
            Item fillItem = resolveItem(fillWith);
            for (int slot = 0; slot < inv.items.size(); slot++) {
                inv.setItem(slot, new ItemStack(fillItem, fillItem.getMaxStackSize()));
            }
        }
        if (items != null) {
            for (JsonElement el : items) {
                JsonObject it = el.getAsJsonObject();
                int slot = it.get("slot").getAsInt();
                if (slot >= 0 && slot < inv.items.size()) {
                    inv.setItem(slot, parseItemStack(it));
                }
            }
        }
        inv.setChanged();
    }

    private static ItemStack parseItemStack(JsonObject it) {
        String id = it.get("item_id").getAsString();
        int count = it.has("count") ? it.get("count").getAsInt() : 1;
        Item item = resolveItem(id);
        return new ItemStack(item, Math.max(0, count));
    }

    private static Item resolveItem(String itemId) {
        ResourceLocation itemKey = ResourceLocation.tryParse(itemId);
        Item item = itemKey == null ? Items.AIR : ForgeRegistries.ITEMS.getValue(itemKey);
        return item == null ? Items.AIR : item;
    }

    private static BlockPosDto parsePos(@Nullable JsonObject obj, BlockPosDto fallback) {
        if (obj == null) return fallback;
        int x = obj.has("x") ? obj.get("x").getAsInt() : fallback.x();
        int y = obj.has("y") ? obj.get("y").getAsInt() : fallback.y();
        int z = obj.has("z") ? obj.get("z").getAsInt() : fallback.z();
        return new BlockPosDto(x, y, z);
    }

    private static Map<String, Object> posToMap(BlockPosDto p) {
        return Map.of("x", p.x(), "y", p.y(), "z", p.z());
    }

    private static List<Map<String, Object>> itemsToMaps(List<ItemView> items) {
        List<Map<String, Object>> list = new ArrayList<>(items.size());
        for (ItemView it : items) {
            list.add(Map.of(
                "slot", it.slot(),
                "item_id", it.itemId(),
                "count", it.count(),
                "max_stack_size", it.maxStackSize()
            ));
        }
        return list;
    }
}
