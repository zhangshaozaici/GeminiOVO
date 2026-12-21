package io.github.zhangshaozaici.geminiovo.model;

import net.minecraft.core.BlockPos;

import java.util.Objects;

public record BlockPosDto(int x, int y, int z) {
    public static BlockPosDto from(BlockPos pos) {
        return new BlockPosDto(pos.getX(), pos.getY(), pos.getZ());
    }

    public BlockPos toBlockPos() {
        return new BlockPos(x, y, z);
    }

    public String key() {
        return x + "," + y + "," + z;
    }

    public double distanceTo(double ox, double oy, double oz) {
        double dx = (x + 0.5) - ox;
        double dy = (y + 0.5) - oy;
        double dz = (z + 0.5) - oz;
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    public double horizontalDistSq(double ox, double oz) {
        double dx = (x + 0.5) - ox;
        double dz = (z + 0.5) - oz;
        return dx * dx + dz * dz;
    }

    public static BlockPosDto parseKey(String key) {
        Objects.requireNonNull(key, "key");
        String[] parts = key.split(",");
        if (parts.length != 3) {
            throw new IllegalArgumentException("Invalid BlockPosDto key: " + key);
        }
        return new BlockPosDto(
            Integer.parseInt(parts[0].trim()),
            Integer.parseInt(parts[1].trim()),
            Integer.parseInt(parts[2].trim())
        );
    }
}
