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
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

/**
 * Lightweight open-menu session tracker and pure ItemStack/BlockState snapshot helpers.
 * No packet interception or inbound evidence bus is used for in-process Forge execution.
 */
public final class PacketEvidenceBus {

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

    private String connectionSessionId = UUID.randomUUID().toString();
    private long currentMenuGeneration = 0L;
    private int openContainerId = 0;
    @Nullable private BlockPosDto openContainerPos = null;
    @Nullable private String openContainerDimension = null;
    @Nullable private WeakReference<AbstractContainerMenu> openMenuRef = null;

    public PacketEvidenceBus() {
    }

    public synchronized String getConnectionSessionId() {
        return connectionSessionId;
    }

    public synchronized long getCurrentMenuGeneration() {
        return currentMenuGeneration;
    }

    public synchronized int getOpenContainerId() {
        return openContainerId;
    }

    public synchronized long onMenuOpened(int containerId, @Nullable BlockPosDto pos, @Nullable String dimId) {
        currentMenuGeneration++;
        openContainerId = containerId;
        openContainerPos = pos;
        openContainerDimension = dimId;
        openMenuRef = null;
        return currentMenuGeneration;
    }

    public synchronized void onMenuClosed() {
        openContainerId = 0;
        openContainerPos = null;
        openContainerDimension = null;
        openMenuRef = null;
    }

    @Nullable
    public synchronized BlockPosDto getOpenContainerPos() {
        return openContainerPos;
    }

    @Nullable
    public synchronized String getOpenContainerDimension() {
        return openContainerDimension;
    }

    /** Bind at most one menu object to each opening; a different instance fails closed. */
    public synchronized boolean matchesOpenMenu(
        @Nullable AbstractContainerMenu menu,
        int expectedContainerId,
        long expectedMenuGen
    ) {
        if (menu == null || expectedContainerId <= 0 || expectedMenuGen <= 0L) return false;
        if (openContainerId != expectedContainerId || menu.containerId != expectedContainerId) return false;
        if (currentMenuGeneration != expectedMenuGen) return false;
        if (openMenuRef == null) {
            openMenuRef = new WeakReference<>(menu);
            return true;
        }
        if (openMenuRef.get() == menu) return true;
        openMenuRef.clear();
        return false;
    }

    public synchronized void resetSession() {
        connectionSessionId = UUID.randomUUID().toString();
        openContainerId = 0;
        openContainerPos = null;
        openContainerDimension = null;
        openMenuRef = null;
    }

    public static String itemIdOf(@Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) return "minecraft:air";
        var key = ForgeRegistries.ITEMS.getKey(stack.getItem());
        return key == null ? "minecraft:air" : key.toString();
    }

    public static int damageOf(@Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) return 0;
        return stack.getDamageValue();
    }

    public static String variantFingerprintOf(@Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) return "";
        return canonicalTagFingerprint(stack.getTag(), damageOf(stack));
    }

    public static String normalizeItemId(@Nullable String itemId) {
        if (itemId == null) return "minecraft:air";
        String norm = itemId.trim().toLowerCase(Locale.ROOT);
        if (norm.isEmpty()) return "minecraft:air";
        return norm.indexOf(':') >= 0 ? norm : "minecraft:" + norm;
    }

    public static SlotItemSnapshot captureItemStack(int slot, @Nullable ItemStack stack) {
        if (stack == null || stack.isEmpty()) {
            return new SlotItemSnapshot(slot, "minecraft:air", 0, 0, "");
        }
        int dmg = damageOf(stack);
        return new SlotItemSnapshot(slot, itemIdOf(stack), stack.getCount(), dmg, canonicalTagFingerprint(stack.getTag(), dmg));
    }

    public static SlotItemSnapshot snapshotOf(int slot, @Nullable ItemStack stack) {
        return captureItemStack(slot, stack);
    }

    public static String blockIdOf(@Nullable BlockState state) {
        if (state == null) return "minecraft:air";
        var key = ForgeRegistries.BLOCKS.getKey(state.getBlock());
        return key == null ? "minecraft:air" : key.toString();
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
                writeString(dos, key);
                writeTag(dos, tag.get(key));
            }
            dos.flush();
            return "sha256:" + HexFormat.of().formatHex(md.digest());
        } catch (NoSuchAlgorithmException | IOException ex) {
            throw new IllegalStateException("Failed to compute canonical item tag fingerprint", ex);
        }
    }

    private static void writeString(DataOutputStream dos, String value) throws IOException {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        dos.writeInt(bytes.length);
        dos.write(bytes);
    }

    private static void writeTag(DataOutputStream dos, @Nullable Tag tag) throws IOException {
        if (tag == null) {
            dos.writeByte(Tag.TAG_END);
            return;
        }
        dos.writeByte(tag.getId());
        if (tag instanceof CompoundTag compound) {
            List<String> keys = new ArrayList<>(compound.getAllKeys());
            Collections.sort(keys);
            dos.writeInt(keys.size());
            for (String key : keys) {
                writeString(dos, key);
                writeTag(dos, compound.get(key));
            }
        } else if (tag instanceof ListTag list) {
            dos.writeInt(list.size());
            for (Tag elem : list) writeTag(dos, elem);
        } else if (tag instanceof StringTag str) {
            writeString(dos, str.getAsString());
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
            writeString(dos, tag.getAsString());
        }
    }
}
