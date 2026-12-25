package io.github.zhangshaozaici.geminiovo.navigation;

import net.minecraft.core.BlockPos;

/**
 * Walk-equivalent cost, calibrated by verify-forge routecost. Predicted ticks only
 * rank feasible edges. Material and terrain preferences never charge the journal.
 */
public record RouteCost(int availableBlocks, float yaw) {
    public RouteCost {
        availableBlocks = Math.max(0, availableBlocks);
    }
    // Test snapshots without a live inventory assume their budget is fully supplied.
    static final RouteCost DEFAULT = new RouteCost(Integer.MAX_VALUE, Float.NaN);

    public record Estimate(double ticks, double score, int breaks, int places) {}

    static final double WALK_TICKS = 4.6;
    // One extra block of walking is preferable to one more edit at otherwise similar cost.
    private static final double EDIT_PREFERENCE = 1.0;

    // Walking can turn concurrently. A click must wait for the look ray. Compare
    // the last approach direction (or the actual starting yaw) with this edit.
    static final int START = 4;
    private static final int[] YAW = {135, 90, 45, 180, 0, 0, -135, -90, -45};

    static int direction(long from, long to) {
        return START + 3 * Integer.signum(BlockPos.getX(to) - BlockPos.getX(from))
            + Integer.signum(BlockPos.getZ(to) - BlockPos.getZ(from));
    }

    double turn(int previous, int next, boolean placing) {
        if (!Float.isFinite(yaw) || next == START) return 0;
        double from = previous == START ? yaw : YAW[previous];
        double degrees = Math.abs(Math.IEEEremainder(YAW[next] - from, 360));
        // 90/180 degree looks took 5/9 ticks at the player's 22 degree cap.
        double ticks = Math.ceil(degrees / 22.0);
        return Math.max(0, ticks - (placing ? 3 : 0)) / WALK_TICKS;
    }

    double place(int used) {
        // Crossing a single deep gap took 40 ticks vs 37 for plain walking,
        // including aim and placement. Hotbar and menu swaps completed on that tick.
        // The last spare block carries a four-step preference for a detour.
        return EDIT_PREFERENCE + 3.0 / WALK_TICKS + scarcity(used);
    }

    private double scarcity(int used) {
        return 4.0 / (availableBlocks - used);
    }

    Estimate estimate(double walkUnits, int breaks, int places) {
        double preference = EDIT_PREFERENCE * (breaks + places);
        for (int used = 0; used < places; used++) preference += scarcity(used);
        return new Estimate((walkUnits - preference) * WALK_TICKS, walkUnits * WALK_TICKS, breaks, places);
    }

    static double clear(TerrainSnapshot terrain, int x, int y, int z) {
        double extra = 0;
        for (int by = y; by <= y + 1; by++) {
            if (terrain.isPassableBody(x, by, z)) continue;
            float speed = terrain.destroyProgress(x, by, z);
            // Synthetic terrain without an equipped player uses a neutral 15-tick break.
            double ticks = speed > 0 ? Math.max(1, Math.ceil(1.0F / speed)) : 15;
            extra += EDIT_PREFERENCE + ticks / WALK_TICKS;
        }
        return extra;
    }
}
