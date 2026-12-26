package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.BlockGetter;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.shapes.Shapes;

import javax.annotation.Nullable;

/** A floor and one column, read live without loading chunks, inspecting inventories or assuming reach. */
public record SpaceCheck(String state, @Nullable Double floorY) {
    private SpaceCheck(String state) { this(state, null); }

    public boolean usable() { return "usable".equals(state); }

    public static SpaceCheck inspect(ServerLevel level, AccessPolicy policy, CompanionPlayer companion,
                                     BlockPosDto point, boolean placing) {
        try {
            var view = new LocalBlockFacts.LoadedView(level, policy);
            var target = point.toBlockPos();
            var problem = denied(level, policy, target);
            if (problem != null) return problem;
            var state = view.getBlockState(target);
            problem = unsafe(view, target, state);
            if (problem != null) return problem;
            if (placing && !state.canBeReplaced()) return new SpaceCheck("collision");
            var collision = state.getCollisionShape(view, target).toAabbs();
            if (placing && !collision.isEmpty()) return new SpaceCheck("collision");

            // Match the navigation convention: either the partial floor cell or the air above it
            // names the same standing surface. Placement always addresses the exact supplied cell.
            Double feet = LocalBlockFacts.centeredSurface(point.y(), collision);
            if (feet != null && feet >= point.y() + 1) return new SpaceCheck("collision");
            if (feet == null) {
                var floor = target.below();
                problem = denied(level, policy, floor);
                if (problem != null) return problem;
                var support = view.getBlockState(floor);
                problem = unsafe(view, floor, support);
                if (problem != null) return problem;
                feet = LocalBlockFacts.centeredSurface(floor.getY(), support.getCollisionShape(view, floor).toAabbs());
                if (feet == null || placing && (support.canBeReplaced() || support.getShape(view, floor).isEmpty()))
                    return new SpaceCheck("no_support");
                if (placing && feet > point.y()) return new SpaceCheck("collision");
            }
            if (!Double.isFinite(feet) || feet <= point.y() - 1 || feet >= point.y() + 1)
                return new SpaceCheck("unreadable");
            var body = placing ? new AABB(target) : new AABB(point.x() + 0.2, feet, point.z() + 0.2,
                point.x() + 0.8, feet + 1.8, point.z() + 0.8);
            for (int y = target.getY() + 1; y < body.maxY; y++) {
                var pos = target.atY(y);
                problem = denied(level, policy, pos);
                if (problem != null) return problem;
                var block = view.getBlockState(pos);
                problem = unsafe(view, pos, block);
                if (problem != null) return problem;
                for (var box : block.getCollisionShape(view, pos).toAabbs()) {
                    if (body.intersects(box.move(pos))) return new SpaceCheck("clearance");
                }
            }
            if (!level.isUnobstructed(placing ? null : companion, Shapes.create(body))) return new SpaceCheck("entity");
            return new SpaceCheck("usable", feet);
        } catch (RuntimeException unavailable) {
            // A dynamic shape may need an unavailable neighbor or reject this read.
            return new SpaceCheck("unreadable");
        }
    }

    @Nullable
    private static SpaceCheck denied(ServerLevel level, AccessPolicy policy, BlockPos pos) {
        if (!level.isInWorldBounds(pos) || !level.getWorldBorder().isWithinBounds(pos)) return new SpaceCheck("out_of_bounds");
        if (level.getChunkSource().getChunkNow(pos.getX() >> 4, pos.getZ() >> 4) == null) return new SpaceCheck("unloaded");
        var point = BlockPosDto.from(pos);
        if (policy.checkContainerAccess(level, point) != AccessPolicy.ContainerAccess.ALLOWED) return new SpaceCheck("unreadable");
        return policy.isBlockProtectedForModify(level, point) ? new SpaceCheck("protected") : null;
    }

    @Nullable
    private static SpaceCheck unsafe(BlockGetter view, BlockPos pos, BlockState state) {
        if (TerrainSnapshot.classifyHazard(view, pos, state) != TerrainSnapshot.HazardKind.NONE)
            return new SpaceCheck("hazard");
        return state.getFluidState().isEmpty() ? null : new SpaceCheck("liquid");
    }
}
