package io.github.zhangshaozaici.geminiovo.model;

public record ItemView(
    int slot,
    String itemId,
    int count,
    int maxStackSize,
    int damage,
    int maxDamage,
    String nbtHash,
    @javax.annotation.Nullable FluidView fluids
) {
    public ItemView(int slot, String itemId, int count, int maxStackSize, int damage, int maxDamage, String nbtHash) {
        this(slot, itemId, count, maxStackSize, damage, maxDamage, nbtHash, null);
    }

    public ItemView(int slot, String itemId, int count, int maxStackSize) {
        this(slot, itemId, count, maxStackSize, 0, 0, "");
    }
}
