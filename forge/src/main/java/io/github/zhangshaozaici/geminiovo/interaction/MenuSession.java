package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;

import javax.annotation.Nullable;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import java.util.Objects;

/**
 * Game-thread-maintained menu identity snapshot distinguishing self inventory,
 * external containers, and transitional/unknown states. Never caches authorization.
 */
public final class MenuSession {

    public enum Kind {
        SELF_INVENTORY("self"),
        EXTERNAL_CONTAINER("external"),
        TRANSITIONAL_UNKNOWN("transitional_unknown");

        private final String wire;

        Kind(String wire) {
            this.wire = wire;
        }

        public String wire() {
            return wire;
        }
    }

    public record Snapshot(
        Kind kind,
        String connectionSessionId,
        String companionUuid,
        int containerId,
        long menuGeneration,
        long openCloseSeq,
        long inventoryRevision,
        @Nullable String selfViewId,
        @Nullable String dimensionId,
        @Nullable BlockPosDto openPos,
        List<BlockPosDto> containerCluster,
        int menuIdentityHash,
        String reason
    ) {
        public Snapshot {
            kind = kind == null ? Kind.TRANSITIONAL_UNKNOWN : kind;
            connectionSessionId = connectionSessionId == null ? "" : connectionSessionId;
            companionUuid = companionUuid == null ? "" : companionUuid;
            containerCluster = containerCluster == null ? List.of() : List.copyOf(containerCluster);
            reason = reason == null ? "" : reason;
        }

        public boolean isSelfInventory() {
            return kind == Kind.SELF_INVENTORY;
        }

        public boolean isExternalContainer() {
            return kind == Kind.EXTERNAL_CONTAINER;
        }

        public boolean isTransitionalUnknown() {
            return kind == Kind.TRANSITIONAL_UNKNOWN;
        }

        public boolean matchesSelfView(@Nullable String candidateViewId) {
            return isSelfInventory()
                && selfViewId != null
                && !selfViewId.isBlank()
                && candidateViewId != null
                && selfViewId.equals(candidateViewId.trim());
        }

        public boolean sameMenuWindow(@Nullable Snapshot other) {
            if (other == null) return false;
            if (this.kind != other.kind || this.kind == Kind.TRANSITIONAL_UNKNOWN) return false;
            if (!Objects.equals(this.connectionSessionId, other.connectionSessionId)
                || !Objects.equals(this.companionUuid, other.companionUuid)) {
                return false;
            }
            if (this.containerId != other.containerId) return false;
            if (this.menuIdentityHash != 0 && other.menuIdentityHash != 0
                && this.menuIdentityHash != other.menuIdentityHash) {
                return false;
            }
            if (this.openCloseSeq != other.openCloseSeq) return false;
            if (this.kind == Kind.EXTERNAL_CONTAINER) {
                return this.menuGeneration > 0L
                    && this.menuGeneration == other.menuGeneration
                    && Objects.equals(this.openPos, other.openPos)
                    && Objects.equals(this.dimensionId, other.dimensionId);
            }
            return true;
        }
    }

    private final MenuControls controls = new MenuControls();
    private final MenuTargets targets = new MenuTargets();

    public MenuTargets targets() {
        return targets;
    }

    public MenuControls controls() {
        return controls;
    }

    private String lastConnectionSessionId = "";
    private String lastCompanionUuid = "";
    private Kind lastKind = Kind.TRANSITIONAL_UNKNOWN;
    private int lastContainerId = -1;
    private long lastMenuGeneration = 0L;
    @Nullable private String lastDimensionId = null;
    @Nullable private BlockPosDto lastOpenPos = null;
    private List<BlockPosDto> lastCluster = List.of();
    @Nullable private WeakReference<AbstractContainerMenu> lastMenuRef = null;
    private long openCloseSeq = 0L;
    private long inventoryRevision = 0L;
    private long viewSeq = 0L;
    @Nullable private String lastInventoryDigest = null;
    @Nullable private String currentSelfViewId = null;
    @Nullable private Snapshot lastSnapshot = null;

    public synchronized Snapshot sync(
        @Nullable CompanionPlayer companion,
        @Nullable ServerLevel level,
        @Nullable BlockPosDto openPos,
        @Nullable String openDim,
        @Nullable List<BlockPosDto> containerCluster,
        long openMenuGen,
        @Nullable PacketEvidenceBus evidenceBus
    ) {
        String connSession = evidenceBus == null ? "" : evidenceBus.getConnectionSessionId();
        String compUuid = (companion != null && companion.getUUID() != null)
            ? companion.getUUID().toString()
            : "";
        if (!Objects.equals(lastConnectionSessionId, connSession)
            || !Objects.equals(lastCompanionUuid, compUuid)) {
            resetTrackingForTransition();
            lastConnectionSessionId = connSession;
            lastCompanionUuid = compUuid;
        }

        if (companion == null || companion.isRemoved() || companion.containerMenu == null) {
            return transitionToUnknown(connSession, compUuid, -1, 0L, 0, "Companion or containerMenu unavailable");
        }

        AbstractContainerMenu menu = companion.containerMenu;
        int menuIdentity = System.identityHashCode(menu);
        boolean menuObjectChanged = lastMenuRef == null || lastMenuRef.get() != menu;
        String actualDim = level != null ? AccessPolicy.dimensionIdOf(level) : null;

        if (menu == companion.inventoryMenu) {
            if (menu.containerId != 0) {
                return transitionToUnknown(
                    connSession, compUuid, menu.containerId, 0L, menuIdentity,
                    "inventoryMenu has non-zero containerId=" + menu.containerId
                );
            }
            if (lastKind != Kind.SELF_INVENTORY || menuObjectChanged || lastContainerId != 0) {
                clearExternalTracking();
                openCloseSeq++;
                lastKind = Kind.SELF_INVENTORY;
                lastContainerId = 0;
                lastMenuGeneration = 0L;
                lastMenuRef = new WeakReference<>(menu);
                lastInventoryDigest = null;
                currentSelfViewId = null;
            }
            String digest = computeSelfInventoryDigest(menu, companion);
            if (!digest.equals(lastInventoryDigest) || currentSelfViewId == null) {
                inventoryRevision++;
                viewSeq++;
                lastInventoryDigest = digest;
                currentSelfViewId = "self-v" + viewSeq + "-" + openCloseSeq + "-" + inventoryRevision;
            }
            Snapshot snap = new Snapshot(
                Kind.SELF_INVENTORY,
                connSession,
                compUuid,
                0,
                0L,
                openCloseSeq,
                inventoryRevision,
                currentSelfViewId,
                actualDim,
                null,
                List.of(),
                menuIdentity,
                ""
            );
            lastSnapshot = snap;
            return snap;
        }

        // External container menu path.
        currentSelfViewId = null;
        lastInventoryDigest = null;
        long busGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (menu.containerId <= 0) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, openMenuGen, menuIdentity,
                "External menu containerId must be positive"
            );
        }
        if (openPos == null) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, busGen > 0L ? busGen : openMenuGen, menuIdentity,
                "External menu origin position is unknown"
            );
        }
        if (openMenuGen <= 0L) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, busGen, menuIdentity,
                "External menu generation is missing or non-positive"
            );
        }
        if (evidenceBus == null || !evidenceBus.matchesOpenMenu(menu, menu.containerId, openMenuGen)) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, busGen, menuIdentity,
                "External menu closed or replaced (tracked=" + openMenuGen + ", bus=" + busGen + ")"
            );
        }
        if (actualDim == null) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, openMenuGen, menuIdentity,
                "External menu dimension is unavailable"
            );
        }
        if (openDim != null && !openDim.isBlank() && !AccessPolicy.normalizeDimension(openDim).equals(actualDim)) {
            return transitionToUnknown(
                connSession, compUuid, menu.containerId, openMenuGen, menuIdentity,
                "External menu dimension mismatch"
            );
        }
        List<BlockPosDto> effectiveCluster = (containerCluster == null || containerCluster.isEmpty())
            ? List.of(openPos)
            : List.copyOf(containerCluster);
        if (lastKind != Kind.EXTERNAL_CONTAINER
            || menuObjectChanged
            || lastContainerId != menu.containerId
            || lastMenuGeneration != openMenuGen
            || !Objects.equals(lastOpenPos, openPos)
            || !Objects.equals(lastDimensionId, actualDim)) {
            openCloseSeq++;
        }
        lastKind = Kind.EXTERNAL_CONTAINER;
        lastContainerId = menu.containerId;
        lastMenuGeneration = openMenuGen;
        lastDimensionId = actualDim;
        lastOpenPos = openPos;
        lastCluster = effectiveCluster;
        lastMenuRef = new WeakReference<>(menu);

        Snapshot snap = new Snapshot(
            Kind.EXTERNAL_CONTAINER,
            connSession,
            compUuid,
            menu.containerId,
            openMenuGen,
            openCloseSeq,
            inventoryRevision,
            null,
            actualDim,
            openPos,
            effectiveCluster,
            menuIdentity,
            ""
        );
        lastSnapshot = snap;
        return snap;
    }

    /**
     * Marks an external open transition so the next sync binds the new menu object cleanly
     * and invalidates any previously issued self_view_id.
     */
    public synchronized void onExternalMenuOpened(
        @Nullable BlockPosDto openPos,
        @Nullable String dimensionId,
        @Nullable List<BlockPosDto> containerCluster,
        long menuGeneration
    ) {
        clearExternalTracking();
        openCloseSeq++;
        lastKind = Kind.TRANSITIONAL_UNKNOWN;
        lastMenuRef = null;
        lastOpenPos = openPos;
        lastDimensionId = dimensionId;
        lastCluster = (containerCluster == null || containerCluster.isEmpty())
            ? (openPos != null ? List.of(openPos) : List.of())
            : List.copyOf(containerCluster);
        lastMenuGeneration = menuGeneration;
        lastInventoryDigest = null;
        currentSelfViewId = null;
        lastSnapshot = null;
    }

    public synchronized void onExternalMenuClosed() {
        clearExternalTracking();
        openCloseSeq++;
        lastKind = Kind.TRANSITIONAL_UNKNOWN;
        lastMenuRef = null;
        lastInventoryDigest = null;
        currentSelfViewId = null;
        lastSnapshot = null;
    }

    /**
     * Forces invalidation of the current self_view_id (for example after a completed
     * identical-item SWAP with zero net content delta).
     */
    public synchronized void invalidateSelfView() {
        inventoryRevision++;
        viewSeq++;
        lastInventoryDigest = null;
        currentSelfViewId = null;
        if (lastSnapshot != null && lastSnapshot.isSelfInventory()) {
            lastSnapshot = new Snapshot(
                lastSnapshot.kind(),
                lastSnapshot.connectionSessionId(),
                lastSnapshot.companionUuid(),
                lastSnapshot.containerId(),
                lastSnapshot.menuGeneration(),
                lastSnapshot.openCloseSeq(),
                inventoryRevision,
                null,
                lastSnapshot.dimensionId(),
                null,
                List.of(),
                lastSnapshot.menuIdentityHash(),
                "Self view invalidated"
            );
        }
    }

    public synchronized Snapshot currentSnapshot() {
        if (lastSnapshot != null) {
            return lastSnapshot;
        }
        return new Snapshot(
            Kind.TRANSITIONAL_UNKNOWN,
            lastConnectionSessionId,
            lastCompanionUuid,
            -1,
            0L,
            openCloseSeq,
            inventoryRevision,
            null,
            null,
            null,
            List.of(),
            0,
            "MenuSession not yet synchronized"
        );
    }

    /** A previous snapshot is an identity claim, never a cached authorization. */
    public static boolean isExternalAccessAuthorized(
        @Nullable Snapshot snapshot, AccessPolicy policy, @Nullable ServerLevel level,
        @Nullable BlockPosDto expectedPos, long expectedMenuGen, @Nullable PacketEvidenceBus menuTracker
    ) {
        return snapshot != null && snapshot.isExternalContainer() && menuTracker != null
            && snapshot.containerId() > 0 && snapshot.menuGeneration() > 0L
            && menuTracker.getOpenContainerId() == snapshot.containerId()
            && menuTracker.getCurrentMenuGeneration() == snapshot.menuGeneration()
            && (expectedMenuGen <= 0L || expectedMenuGen == snapshot.menuGeneration())
            && (expectedPos == null || expectedPos.equals(snapshot.openPos()))
            && originIssue(policy, level, snapshot.openPos(), snapshot.dimensionId()) == null;
    }

    public static boolean canInspectExternalMenu(
        AbstractContainerMenu menu, AccessPolicy policy, @Nullable ServerLevel level,
        @Nullable BlockPosDto pos, @Nullable String dimension, long generation, @Nullable PacketEvidenceBus menuTracker
    ) {
        return externalViewBlocker(menu, policy, level, pos, dimension, generation, menuTracker) == null;
    }

    @Nullable
    public static String externalViewBlocker(
        AbstractContainerMenu menu, AccessPolicy policy, @Nullable ServerLevel level,
        @Nullable BlockPosDto pos, @Nullable String dimension, long generation, @Nullable PacketEvidenceBus menuTracker
    ) {
        if (menuTracker == null || !menuTracker.matchesOpenMenu(menu, menu.containerId, generation))
            return "source_unreadable";
        return originIssue(policy, level, pos, dimension);
    }

    @Nullable
    private static String originIssue(
        AccessPolicy policy, @Nullable ServerLevel level, @Nullable BlockPosDto pos, @Nullable String dimension
    ) {
        if (level == null || policy == null || pos == null) return "source_unreadable";
        String actualDim = AccessPolicy.dimensionIdOf(level);
        if (dimension != null && !dimension.isBlank()
            && !AccessPolicy.normalizeDimension(dimension).equals(actualDim)) return "source_unreadable";
        int cx = pos.x() >> 4;
        int cz = pos.z() >> 4;
        if (!level.getChunkSource().hasChunk(cx, cz) || level.getChunkSource().getChunkNow(cx, cz) == null)
            return "source_unreadable";
        return switch (policy.checkContainerAccess(level, pos)) {
            case ALLOWED -> null;
            case UNLOADED -> "source_unreadable";
            case PRIVATE_DENIED, ZONE_DENIED -> "access_revoked";
        };
    }

    private Snapshot transitionToUnknown(
        String connSession,
        String compUuid,
        int containerId,
        long menuGen,
        int menuIdentity,
        String reason
    ) {
        if (lastKind != Kind.TRANSITIONAL_UNKNOWN || lastContainerId != containerId || lastMenuGeneration != menuGen) {
            openCloseSeq++;
        }
        clearExternalTracking();
        lastKind = Kind.TRANSITIONAL_UNKNOWN;
        lastContainerId = containerId;
        lastMenuGeneration = menuGen;
        lastMenuRef = null;
        lastInventoryDigest = null;
        currentSelfViewId = null;
        Snapshot snap = new Snapshot(
            Kind.TRANSITIONAL_UNKNOWN,
            connSession,
            compUuid,
            containerId,
            menuGen,
            openCloseSeq,
            inventoryRevision,
            null,
            null,
            null,
            List.of(),
            menuIdentity,
            reason
        );
        lastSnapshot = snap;
        return snap;
    }

    private void resetTrackingForTransition() {
        clearExternalTracking();
        openCloseSeq++;
        lastKind = Kind.TRANSITIONAL_UNKNOWN;
        lastContainerId = -1;
        lastMenuRef = null;
        lastInventoryDigest = null;
        currentSelfViewId = null;
    }

    private void clearExternalTracking() {
        controls.invalidate();
        targets.clear();
        lastContainerId = -1;
        lastOpenPos = null;
        lastDimensionId = null;
        lastCluster = List.of();
        lastMenuGeneration = 0L;
    }

    private static String computeSelfInventoryDigest(AbstractContainerMenu menu, CompanionPlayer companion) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            DataOutputStream dos = new DataOutputStream(new OutputStream() {
                @Override public void write(int b) { md.update((byte) b); }
                @Override public void write(byte[] b, int off, int len) { md.update(b, off, len); }
            });
            int slotCount = menu.slots != null ? menu.slots.size() : 0;
            dos.writeInt(slotCount);
            if (slotCount > 0) {
                for (int i = 0; i < slotCount; i++) {
                    Slot slot = menu.slots.get(i);
                    ItemStack st = slot != null ? slot.getItem() : ItemStack.EMPTY;
                    writeSnap(dos, PacketEvidenceBus.captureItemStack(i, st));
                }
            } else if (companion.getInventory() != null) {
                int invSize = companion.getInventory().getContainerSize();
                dos.writeInt(-invSize);
                for (int i = 0; i < invSize; i++) {
                    writeSnap(dos, PacketEvidenceBus.captureItemStack(i, companion.getInventory().getItem(i)));
                }
            }
            writeSnap(dos, PacketEvidenceBus.captureItemStack(-1, menu.getCarried()));
            dos.flush();
            return HexFormat.of().formatHex(md.digest());
        } catch (IOException | NoSuchAlgorithmException e) {
            throw new IllegalStateException("Failed to hash self inventory menu state", e);
        }
    }

    private static void writeSnap(DataOutputStream dos, PacketEvidenceBus.SlotItemSnapshot snap) throws IOException {
        dos.writeInt(snap.slot());
        writeStr(dos, snap.itemId());
        dos.writeInt(snap.count());
        dos.writeInt(snap.damage() == null ? -1 : snap.damage());
        writeStr(dos, snap.variantFingerprint());
    }

    private static void writeStr(DataOutputStream dos, @Nullable String s) throws IOException {
        if (s == null) {
            dos.writeInt(-1);
            return;
        }
        byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
        dos.writeInt(bytes.length);
        dos.write(bytes);
    }
}
