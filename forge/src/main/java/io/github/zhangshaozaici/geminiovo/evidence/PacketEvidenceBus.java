package io.github.zhangshaozaici.geminiovo.evidence;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.nbt.ByteArrayTag;
import net.minecraft.nbt.ByteTag;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.DoubleTag;
import net.minecraft.nbt.FloatTag;
import net.minecraft.nbt.IntArrayTag;
import net.minecraft.nbt.IntTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.LongArrayTag;
import net.minecraft.nbt.LongTag;
import net.minecraft.nbt.ShortTag;
import net.minecraft.nbt.StringTag;
import net.minecraft.nbt.Tag;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.game.ClientboundBlockUpdatePacket;
import net.minecraft.network.protocol.game.ClientboundContainerClosePacket;
import net.minecraft.network.protocol.game.ClientboundContainerSetContentPacket;
import net.minecraft.network.protocol.game.ClientboundContainerSetDataPacket;
import net.minecraft.network.protocol.game.ClientboundContainerSetSlotPacket;
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket;
import net.minecraft.network.protocol.game.ClientboundEntityEventPacket;
import net.minecraft.network.protocol.game.ClientboundOpenScreenPacket;
import net.minecraft.network.protocol.game.ClientboundRemoveEntitiesPacket;
import net.minecraft.network.protocol.game.ClientboundSectionBlocksUpdatePacket;
import net.minecraft.network.protocol.game.ClientboundSetEntityDataPacket;
import net.minecraft.network.protocol.game.ClientboundSetHealthPacket;
import net.minecraft.network.protocol.game.ClientboundSetPassengersPacket;
import net.minecraft.network.syncher.SynchedEntityData;
import net.minecraft.world.entity.Pose;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;

/**
 * Captures real server-to-companion inbound sync packets from CompanionConnection
 * and delivery attribution confirmations, routing them to OperationJournal.
 *
 * Packet fault injection (hold/release/drop/duplicate) is strictly gated behind
 * -Dgeminiovo.acceptance.harness=true and is permanently inert in production.
 */
public final class PacketEvidenceBus {

    public enum FaultMode {
        NORMAL, HOLD, DROP
    }

    public enum FaultMatch {
        ALL, CONTAINER_SYNC, DELIVERY_ATTRIBUTION
    }

    public sealed interface InboundEvidence permits
        ContainerSlotPacketEvidence,
        ContainerContentPacketEvidence,
        ContainerDataPacketEvidence,
        ContainerOpenEvidence,
        ContainerCloseEvidence,
        BlockUpdateEvidence,
        DeliveryAttributionEvidence,
        PlayerHealthFoodEvidence,
        EntityMountEvidence,
        EntityEventEvidence,
        SleepStateEvidence {
        String packetKey();
        long capturedAtTick();
        boolean isContainerSync();
        boolean isDeliveryAttribution();
    }

    public record SlotItemSnapshot(
        int slot,
        String itemId,
        int count,
        @Nullable Integer damage,
        @Nullable String variantFingerprint
    ) {
        public SlotItemSnapshot(int slot, String itemId, int count) {
            this(slot, itemId, count, null, null);
        }

        public SlotItemSnapshot(int slot, String itemId, int count, int damage, @Nullable String variantFingerprint) {
            this(slot, itemId, count, Integer.valueOf(damage), variantFingerprint);
        }

        public boolean matchesComparable(@Nullable SlotItemSnapshot other) {
            if (other == null) return false;
            if (slot != other.slot || count != other.count || !Objects.equals(itemId, other.itemId)) {
                return false;
            }
            if (damage != null && other.damage != null && !damage.equals(other.damage)) {
                return false;
            }
            return variantFingerprint == null || other.variantFingerprint == null
                || variantFingerprint.equals(other.variantFingerprint);
        }
    }

    public record ContainerSlotPacketEvidence(
        String packetKey,
        long capturedAtTick,
        int containerId,
        int stateId,
        int slot,
        String itemId,
        int count,
        long menuGeneration,
        @Nullable Integer damage,
        @Nullable String variantFingerprint,
        @Nullable String connectionSessionId,
        long evidenceSeq
    ) implements InboundEvidence {
        public ContainerSlotPacketEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId,
            int stateId,
            int slot,
            String itemId,
            int count
        ) {
            this(packetKey, capturedAtTick, containerId, stateId, slot, itemId, count, 0L, null, null, null, 0L);
        }
        public ContainerSlotPacketEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId,
            int stateId,
            int slot,
            String itemId,
            int count,
            long menuGeneration
        ) {
            this(packetKey, capturedAtTick, containerId, stateId, slot, itemId, count, menuGeneration, null, null, null, 0L);
        }
        public SlotItemSnapshot toSlotSnapshot() {
            return new SlotItemSnapshot(slot, itemId, count, damage, variantFingerprint);
        }
        @Override public boolean isContainerSync() { return true; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record ContainerContentPacketEvidence(
        String packetKey,
        long capturedAtTick,
        int containerId,
        int stateId,
        List<SlotItemSnapshot> slots,
        String carriedItemId,
        int carriedCount,
        long menuGeneration,
        @Nullable Integer carriedDamage,
        @Nullable String carriedVariantFingerprint,
        @Nullable String connectionSessionId,
        long evidenceSeq
    ) implements InboundEvidence {
        public ContainerContentPacketEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId,
            int stateId,
            List<SlotItemSnapshot> slots,
            String carriedItemId,
            int carriedCount
        ) {
            this(packetKey, capturedAtTick, containerId, stateId, slots, carriedItemId, carriedCount, 0L, null, null, null, 0L);
        }
        public ContainerContentPacketEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId,
            int stateId,
            List<SlotItemSnapshot> slots,
            String carriedItemId,
            int carriedCount,
            long menuGeneration
        ) {
            this(packetKey, capturedAtTick, containerId, stateId, slots, carriedItemId, carriedCount, menuGeneration, null, null, null, 0L);
        }
        @Override public boolean isContainerSync() { return true; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record ContainerDataPacketEvidence(
        String packetKey,
        long capturedAtTick,
        int containerId,
        int dataId,
        int value,
        long menuGeneration
    ) implements InboundEvidence {
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record InteractionContext(
        @Nullable String opId,
        @Nullable String dimensionId,
        @Nullable BlockPosDto pos,
        int targetEntityId,
        @Nullable String sessionId
    ) {}

    public record BlockUpdateEvidence(
        String packetKey,
        long capturedAtTick,
        BlockPosDto pos,
        String blockId,
        @Nullable String dimensionId,
        @Nullable String blockStateSignature
    ) implements InboundEvidence {
        public BlockUpdateEvidence(
            String packetKey,
            long capturedAtTick,
            BlockPosDto pos,
            String blockId,
            @Nullable String dimensionId
        ) {
            this(packetKey, capturedAtTick, pos, blockId, dimensionId, null);
        }
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    private record MenuDataKey(int containerId, long menuGeneration) {}

    public record ContainerOpenEvidence(
        String packetKey,
        long capturedAtTick,
        int containerId,
        long menuGeneration,
        @Nullable String sourceOpId,
        @Nullable BlockPosDto sourcePos,
        @Nullable String dimensionId,
        int sourceEntityId,
        @Nullable String connectionSessionId
    ) implements InboundEvidence {
        public ContainerOpenEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId
        ) {
            this(packetKey, capturedAtTick, containerId, 0L, null, null, null, -1, null);
        }
        public ContainerOpenEvidence(
            String packetKey,
            long capturedAtTick,
            int containerId,
            long menuGeneration
        ) {
            this(packetKey, capturedAtTick, containerId, menuGeneration, null, null, null, -1, null);
        }
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record ContainerCloseEvidence(
        String packetKey,
        long capturedAtTick,
        int containerId
    ) implements InboundEvidence {
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record DeliveryAttributionEvidence(
        String packetKey,
        long capturedAtTick,
        String opId,
        UUID ownerUuid,
        UUID itemEntityUuid,
        String itemId,
        int pickedCount,
        int ownerTotalItemCountAfter
    ) implements InboundEvidence {
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return true; }
    }

    public record PlayerHealthFoodEvidence(
        String packetKey,
        long capturedAtTick,
        float health,
        int food,
        float saturation
    ) implements InboundEvidence {
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record EntityMountEvidence(
        String packetKey,
        long capturedAtTick,
        int vehicleEntityId,
        List<Integer> passengerEntityIds
    ) implements InboundEvidence {
        public EntityMountEvidence {
            passengerEntityIds = passengerEntityIds == null ? List.of() : List.copyOf(passengerEntityIds);
        }
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record EntityEventEvidence(
        String packetKey,
        long capturedAtTick,
        String eventKind,
        int entityId,
        int eventCode,
        int sourceTypeId,
        int sourceCauseId,
        int sourceDirectId,
        List<Integer> removedEntityIds
    ) implements InboundEvidence {
        public EntityEventEvidence {
            eventKind = eventKind == null ? "" : eventKind;
            removedEntityIds = removedEntityIds == null ? List.of() : List.copyOf(removedEntityIds);
        }
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public record SleepStateEvidence(
        String packetKey,
        long capturedAtTick,
        int entityId,
        Pose pose,
        boolean sleeping
    ) implements InboundEvidence {
        @Override public boolean isContainerSync() { return false; }
        @Override public boolean isDeliveryAttribution() { return false; }
    }

    public interface Listener {
        void onEvidence(InboundEvidence evidence);
    }

    private final boolean harnessEnabled;
    private final AtomicLong seq = new AtomicLong(1);
    private final AtomicLong sessionSeq = new AtomicLong(1);
    private final List<Listener> listeners = new CopyOnWriteArrayList<>();
    private final List<InboundEvidence> heldQueue = new ArrayList<>();
    private final Map<MenuDataKey, Map<Integer, Integer>> latestMenuData = new HashMap<>();
    private final ThreadLocal<InteractionContext> activeInteractionContext = new ThreadLocal<>();

    private volatile FaultMode faultMode = FaultMode.NORMAL;
    private volatile FaultMatch faultMatch = FaultMatch.ALL;
    private volatile long currentTick = 0L;
    private volatile String connectionSessionId = "session-1";
    @Nullable
    private volatile Supplier<String> dimensionSupplier = null;
    private long currentMenuGeneration = 0L;
    private int currentOpenContainerId = 0;
    @Nullable private WeakReference<AbstractContainerMenu> openMenuRef;
    @Nullable
    private volatile PlayerHealthFoodEvidence latestHealthFood = null;
    @Nullable
    private volatile EntityMountEvidence latestMount = null;
    @Nullable
    private volatile SleepStateEvidence latestSleepState = null;

    public PacketEvidenceBus(boolean harnessEnabled) {
        this.harnessEnabled = harnessEnabled;
    }

    public void setDimensionSupplier(@Nullable Supplier<String> dimensionSupplier) {
        this.dimensionSupplier = dimensionSupplier;
    }

    public synchronized long getCurrentMenuGeneration() {
        return currentMenuGeneration;
    }

    public String getConnectionSessionId() {
        return connectionSessionId;
    }

    public long getCurrentEvidenceSeq() {
        return Math.max(0L, seq.get() - 1L);
    }

    public synchronized String startNewSession() {
        String next = "session-" + sessionSeq.incrementAndGet();
        this.connectionSessionId = next;
        this.currentOpenContainerId = 0;
        this.openMenuRef = null;
        this.latestMenuData.clear();
        this.activeInteractionContext.remove();
        return next;
    }

    public synchronized void resetSession() {
        this.connectionSessionId = "session-1";
        this.sessionSeq.set(1L);
        this.currentOpenContainerId = 0;
        this.openMenuRef = null;
        this.latestMenuData.clear();
        this.activeInteractionContext.remove();
    }

    public void beginInteractionContext(
        @Nullable String opId,
        @Nullable String dimensionId,
        @Nullable BlockPosDto pos,
        int targetEntityId
    ) {
        beginInteractionContext(opId, dimensionId, pos, targetEntityId, this.connectionSessionId);
    }

    public void beginInteractionContext(
        @Nullable String opId,
        @Nullable String dimensionId,
        @Nullable BlockPosDto pos,
        int targetEntityId,
        @Nullable String sessionId
    ) {
        String effSession = (sessionId == null || sessionId.isBlank()) ? this.connectionSessionId : sessionId;
        activeInteractionContext.set(new InteractionContext(opId, dimensionId, pos, targetEntityId, effSession));
    }

    public void endInteractionContext() {
        activeInteractionContext.remove();
    }

    @Nullable
    public InteractionContext getActiveInteractionContext() {
        return activeInteractionContext.get();
    }

    public synchronized boolean isCurrentMenu(int containerId, long generation) {
        return containerId > 0 && containerId == currentOpenContainerId && generation == currentMenuGeneration
            && (openMenuRef == null || openMenuRef.get() != null);
    }

    /** Bind at most one game menu to each opening. Only another open packet can replace it. */
    public synchronized boolean matchesOpenMenu(@Nullable AbstractContainerMenu menu, long generation) {
        if (menu == null || !isCurrentMenu(menu.containerId, generation)) return false;
        if (openMenuRef == null) openMenuRef = new WeakReference<>(menu);
        if (openMenuRef.get() == menu) return true;
        openMenuRef.clear();
        return false;
    }

    public synchronized Map<Integer, Integer> getLatestMenuData(int containerId, long menuGeneration) {
        Map<Integer, Integer> cached = latestMenuData.get(new MenuDataKey(containerId, menuGeneration));
        return cached == null || cached.isEmpty() ? Map.of() : Map.copyOf(cached);
    }

    @Nullable
    public PlayerHealthFoodEvidence getLatestHealthFood() {
        return latestHealthFood;
    }

    @Nullable
    public EntityMountEvidence getLatestMount() {
        return latestMount;
    }

    @Nullable
    public SleepStateEvidence getLatestSleepState() {
        return latestSleepState;
    }

    public void setCurrentTick(long tick) {
        this.currentTick = tick;
    }

    public void addListener(Listener listener) {
        listeners.add(listener);
    }

    public synchronized void configureFault(FaultMode mode, FaultMatch match, int duplicateCount) {
        if (!harnessEnabled) {
            return;
        }
        if (mode == FaultMode.DROP) {
            heldQueue.clear();
            this.faultMode = FaultMode.DROP;
            this.faultMatch = match == null ? FaultMatch.ALL : match;
            return;
        }
        if (mode == FaultMode.HOLD) {
            this.faultMode = FaultMode.HOLD;
            this.faultMatch = match == null ? FaultMatch.ALL : match;
            return;
        }
        // NORMAL or RELEASE
        this.faultMode = FaultMode.NORMAL;
        this.faultMatch = FaultMatch.ALL;
        List<InboundEvidence> toRelease = new ArrayList<>(heldQueue);
        heldQueue.clear();
        int copies = Math.max(1, duplicateCount);
        for (InboundEvidence ev : toRelease) {
            for (int c = 0; c < copies; c++) {
                dispatchToListeners(ev);
            }
        }
    }

    public synchronized void releaseHeld(int duplicateCount) {
        configureFault(FaultMode.NORMAL, FaultMatch.ALL, duplicateCount);
    }

    public synchronized void resetFaults() {
        heldQueue.clear();
        latestMenuData.clear();
        this.faultMode = FaultMode.NORMAL;
        this.faultMatch = FaultMatch.ALL;
    }

    public void onServerPacketToCompanion(Packet<?> packet) {
        String dim = dimensionSupplier != null ? dimensionSupplier.get() : null;
        onServerPacketToCompanion(packet, dim);
    }

    public void onServerPacketToCompanion(Packet<?> packet, @Nullable String dimensionId) {
        if (packet == null) return;
        if (packet instanceof ClientboundContainerSetSlotPacket slotPkt) {
            int cid = slotPkt.getContainerId();
            int slot = slotPkt.getSlot();
            SlotItemSnapshot snap = snapshotOf(slot, slotPkt.getItem());
            long menuGen = menuGenerationForSlotPacket(cid, slot);
            long evSeq = seq.getAndIncrement();
            String sess = connectionSessionId;
            String key = "slot:" + evSeq + ":" + cid + ":" + slotPkt.getStateId() + ":" + slot;
            publish(new ContainerSlotPacketEvidence(
                key, currentTick, cid, slotPkt.getStateId(), slot, snap.itemId(), snap.count(), menuGen,
                snap.damage(), snap.variantFingerprint(), sess, evSeq
            ));
        } else if (packet instanceof ClientboundContainerSetContentPacket contentPkt) {
            List<ItemStack> items = contentPkt.getItems();
            List<SlotItemSnapshot> snaps = new ArrayList<>(items.size());
            for (int i = 0; i < items.size(); i++) {
                snaps.add(snapshotOf(i, items.get(i)));
            }
            SlotItemSnapshot carried = snapshotOf(-1, contentPkt.getCarriedItem());
            int cid = contentPkt.getContainerId();
            long menuGen = menuGenerationForContentPacket(cid);
            long evSeq = seq.getAndIncrement();
            String sess = connectionSessionId;
            String key = "content:" + evSeq + ":" + cid + ":" + contentPkt.getStateId();
            publish(new ContainerContentPacketEvidence(
                key, currentTick, cid, contentPkt.getStateId(),
                List.copyOf(snaps), carried.itemId(), carried.count(), menuGen,
                carried.damage(), carried.variantFingerprint(), sess, evSeq
            ));
        } else if (packet instanceof ClientboundContainerSetDataPacket dataPkt) {
            int cid = dataPkt.getContainerId();
            int dataId = dataPkt.getId();
            int value = dataPkt.getValue();
            long menuGen;
            synchronized (this) {
                menuGen = menuGenerationForContentPacket(cid);
                if (menuGen > 0L) {
                    latestMenuData
                        .computeIfAbsent(new MenuDataKey(cid, menuGen), k -> new LinkedHashMap<>())
                        .put(dataId, value);
                }
            }
            String key = "data:" + seq.getAndIncrement() + ":" + cid + ":" + dataId;
            publish(new ContainerDataPacketEvidence(key, currentTick, cid, dataId, value, menuGen));
        } else if (packet instanceof ClientboundBlockUpdatePacket blockPkt) {
            BlockPosDto pos = BlockPosDto.from(blockPkt.getPos());
            BlockState state = blockPkt.getBlockState();
            String blockId = blockIdOf(state);
            String stateSig = state == null ? null : state.toString();
            String key = "block:" + seq.getAndIncrement() + ":" + pos.key();
            publish(new BlockUpdateEvidence(key, currentTick, pos, blockId, dimensionId, stateSig));
        } else if (packet instanceof ClientboundSectionBlocksUpdatePacket secPkt) {
            secPkt.runUpdates((pos, state) -> {
                BlockPosDto dto = BlockPosDto.from(pos);
                String blockId = blockIdOf(state);
                String stateSig = state == null ? null : state.toString();
                String key = "secblock:" + seq.getAndIncrement() + ":" + dto.key();
                publish(new BlockUpdateEvidence(key, currentTick, dto, blockId, dimensionId, stateSig));
            });
        } else if (packet instanceof ClientboundOpenScreenPacket openPkt) {
            int cid = openPkt.getContainerId();
            long menuGen = onMenuOpened(cid);
            InteractionContext ctx = activeInteractionContext.get();
            String srcOpId = ctx != null ? ctx.opId() : null;
            BlockPosDto srcPos = ctx != null ? ctx.pos() : null;
            String srcDim = ctx != null && ctx.dimensionId() != null ? ctx.dimensionId() : dimensionId;
            int srcEntityId = ctx != null ? ctx.targetEntityId() : -1;
            String sessId = ctx != null && ctx.sessionId() != null && !ctx.sessionId().isBlank()
                ? ctx.sessionId() : connectionSessionId;
            String key = "open:" + seq.getAndIncrement() + ":" + cid;
            publish(new ContainerOpenEvidence(
                key, currentTick, cid, menuGen, srcOpId, srcPos, srcDim, srcEntityId, sessId
            ));
        } else if (packet instanceof ClientboundContainerClosePacket closePkt) {
            int cid = closePkt.getContainerId();
            onMenuClosed(cid);
            String key = "close:" + seq.getAndIncrement() + ":" + cid;
            publish(new ContainerCloseEvidence(key, currentTick, cid));
        } else if (packet instanceof ClientboundSetHealthPacket healthPkt) {
            String key = "health:" + seq.getAndIncrement();
            PlayerHealthFoodEvidence ev = new PlayerHealthFoodEvidence(
                key, currentTick, healthPkt.getHealth(), healthPkt.getFood(), healthPkt.getSaturation()
            );
            this.latestHealthFood = ev;
            publish(ev);
        } else if (packet instanceof ClientboundSetPassengersPacket passPkt) {
            int[] rawPassengers = passPkt.getPassengers();
            List<Integer> passengers = new ArrayList<>(rawPassengers.length);
            for (int pid : rawPassengers) {
                passengers.add(pid);
            }
            String key = "mount:" + seq.getAndIncrement() + ":" + passPkt.getVehicle();
            EntityMountEvidence ev = new EntityMountEvidence(
                key, currentTick, passPkt.getVehicle(), passengers
            );
            this.latestMount = ev;
            publish(ev);
        } else if (packet instanceof ClientboundDamageEventPacket dmgPkt) {
            String key = "damage:" + seq.getAndIncrement() + ":" + dmgPkt.entityId();
            publish(new EntityEventEvidence(
                key, currentTick, "damage", dmgPkt.entityId(), 0,
                dmgPkt.sourceTypeId(), dmgPkt.sourceCauseId(), dmgPkt.sourceDirectId(), List.of()
            ));
        } else if (packet instanceof ClientboundEntityEventPacket entEvPkt) {
            int eventCode = Byte.toUnsignedInt(entEvPkt.getEventId());
            String key = "entity_event:" + seq.getAndIncrement() + ":" + eventCode;
            publish(new EntityEventEvidence(
                key, currentTick, "entity_event", -1, eventCode, -1, -1, -1, List.of()
            ));
        } else if (packet instanceof ClientboundRemoveEntitiesPacket remPkt) {
            List<Integer> removed = List.copyOf(remPkt.getEntityIds());
            String key = "remove_entities:" + seq.getAndIncrement();
            publish(new EntityEventEvidence(
                key, currentTick, "remove_entities", -1, 0, -1, -1, -1, removed
            ));
        } else if (packet instanceof ClientboundSetEntityDataPacket dataPkt) {
            Pose updatedPose = null;
            for (SynchedEntityData.DataValue<?> item : dataPkt.packedItems()) {
                if (item.value() instanceof Pose pose) {
                    updatedPose = pose;
                }
            }
            if (updatedPose != null) {
                String key = "sleep:" + seq.getAndIncrement() + ":" + dataPkt.id();
                SleepStateEvidence ev = new SleepStateEvidence(
                    key, currentTick, dataPkt.id(), updatedPose, updatedPose == Pose.SLEEPING
                );
                this.latestSleepState = ev;
                publish(ev);
            }
        }
    }

    private synchronized long onMenuOpened(int containerId) {
        currentMenuGeneration++;
        currentOpenContainerId = containerId;
        openMenuRef = null;
        latestMenuData.clear();
        return currentMenuGeneration;
    }

    private synchronized void onMenuClosed(int containerId) {
        if (containerId == currentOpenContainerId) {
            currentOpenContainerId = 0;
            openMenuRef = null;
            latestMenuData.clear();
        }
    }

    private synchronized long menuGenerationForSlotPacket(int containerId, int slot) {
        if (currentOpenContainerId != 0 && (containerId == currentOpenContainerId || (containerId == -1 && slot == -1))) {
            return currentMenuGeneration;
        }
        return 0L;
    }

    private synchronized long menuGenerationForContentPacket(int containerId) {
        if (currentOpenContainerId != 0 && containerId == currentOpenContainerId) {
            return currentMenuGeneration;
        }
        return 0L;
    }

    public void onOwnerDeliveryPickup(
        String opId,
        UUID ownerUuid,
        UUID itemEntityUuid,
        String itemId,
        int pickedCount,
        int ownerTotalItemCountAfter
    ) {
        String key = "deliver:" + seq.getAndIncrement() + ":" + opId + ":" + itemEntityUuid;
        publish(new DeliveryAttributionEvidence(
            key, currentTick, opId, ownerUuid, itemEntityUuid, itemId, pickedCount, ownerTotalItemCountAfter
        ));
    }

    private void publish(InboundEvidence evidence) {
        if (harnessEnabled && matchesFault(evidence)) {
            synchronized (this) {
                if (faultMode == FaultMode.DROP) {
                    return;
                }
                if (faultMode == FaultMode.HOLD) {
                    heldQueue.add(evidence);
                    return;
                }
            }
        }
        dispatchToListeners(evidence);
    }

    private boolean matchesFault(InboundEvidence ev) {
        if (faultMode == FaultMode.NORMAL) return false;
        return switch (faultMatch) {
            case ALL -> ev.isContainerSync() || ev.isDeliveryAttribution();
            case CONTAINER_SYNC -> ev.isContainerSync();
            case DELIVERY_ATTRIBUTION -> ev.isDeliveryAttribution();
        };
    }

    private void dispatchToListeners(InboundEvidence ev) {
        for (Listener l : listeners) {
            l.onEvidence(ev);
        }
    }

    public static String itemIdOf(ItemStack stack) {
        if (stack == null || stack.isEmpty()) return "minecraft:air";
        var key = ForgeRegistries.ITEMS.getKey(stack.getItem());
        return key == null ? "minecraft:air" : key.toString();
    }

    public static int damageOf(@Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) return 0;
        return stack.getDamageValue();
    }

    public static SlotItemSnapshot snapshotOf(int slot, @Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) {
            return new SlotItemSnapshot(slot, "minecraft:air", 0, 0, "");
        }
        int dmg = damageOf(stack);
        return new SlotItemSnapshot(slot, itemIdOf(stack), stack.getCount(), dmg, canonicalTagFingerprint(stack.getTag(), dmg));
    }

    public static String canonicalTagFingerprint(@Nullable CompoundTag tag) {
        return canonicalTagFingerprint(tag, null);
    }

    static String canonicalTagFingerprint(@Nullable CompoundTag tag, @Nullable Integer damageValue) {
        if (tag == null || tag.isEmpty()) return "";
        List<String> keys = new ArrayList<>();
        for (String key : tag.getAllKeys()) {
            Tag val = tag.get(key);
            if (damageValue != null && ItemStack.TAG_DAMAGE.equals(key)
                && val instanceof IntTag intTag && intTag.getAsInt() == damageValue) {
                continue;
            }
            keys.add(key);
        }
        if (keys.isEmpty()) return "";
        Collections.sort(keys);
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            DataOutputStream dos = new DataOutputStream(new OutputStream() {
                @Override public void write(int b) { md.update((byte) b); }
                @Override public void write(byte[] b, int off, int len) { md.update(b, off, len); }
            });
            dos.writeByte(Tag.TAG_COMPOUND);
            dos.writeInt(keys.size());
            for (String key : keys) {
                writeLengthPrefixedString(dos, key);
                writeCanonicalTag(dos, tag.get(key));
            }
            dos.flush();
            return "sha256:" + HexFormat.of().formatHex(md.digest());
        } catch (NoSuchAlgorithmException | IOException ex) {
            throw new IllegalStateException("Failed to compute canonical item tag fingerprint", ex);
        }
    }

    private static void writeLengthPrefixedString(DataOutputStream dos, String value) throws IOException {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        dos.writeInt(bytes.length);
        dos.write(bytes);
    }

    private static void writeCanonicalTag(DataOutputStream dos, @Nullable Tag tag) throws IOException {
        if (tag == null) {
            dos.writeByte(Tag.TAG_END);
            return;
        }
        byte id = tag.getId();
        dos.writeByte(id);
        if (tag instanceof CompoundTag compound) {
            List<String> keys = new ArrayList<>(compound.getAllKeys());
            Collections.sort(keys);
            dos.writeInt(keys.size());
            for (String key : keys) {
                writeLengthPrefixedString(dos, key);
                writeCanonicalTag(dos, compound.get(key));
            }
        } else if (tag instanceof ListTag list) {
            dos.writeInt(list.size());
            for (Tag elem : list) {
                writeCanonicalTag(dos, elem);
            }
        } else if (tag instanceof StringTag str) {
            writeLengthPrefixedString(dos, str.getAsString());
        } else if (tag instanceof ByteTag b) {
            dos.writeByte(b.getAsByte());
        } else if (tag instanceof ShortTag s) {
            dos.writeShort(s.getAsShort());
        } else if (tag instanceof IntTag i) {
            dos.writeInt(i.getAsInt());
        } else if (tag instanceof LongTag l) {
            dos.writeLong(l.getAsLong());
        } else if (tag instanceof FloatTag f) {
            dos.writeInt(Float.floatToIntBits(f.getAsFloat()));
        } else if (tag instanceof DoubleTag d) {
            dos.writeLong(Double.doubleToLongBits(d.getAsDouble()));
        } else if (tag instanceof ByteArrayTag ba) {
            byte[] arr = ba.getAsByteArray();
            dos.writeInt(arr.length);
            dos.write(arr);
        } else if (tag instanceof IntArrayTag ia) {
            int[] arr = ia.getAsIntArray();
            dos.writeInt(arr.length);
            for (int v : arr) dos.writeInt(v);
        } else if (tag instanceof LongArrayTag la) {
            long[] arr = la.getAsLongArray();
            dos.writeInt(arr.length);
            for (long v : arr) dos.writeLong(v);
        } else {
            writeLengthPrefixedString(dos, tag.getAsString());
        }
    }

    public static String blockIdOf(BlockState state) {
        if (state == null) return "minecraft:air";
        var key = ForgeRegistries.BLOCKS.getKey(state.getBlock());
        return key == null ? "minecraft:air" : key.toString();
    }
}
