package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.LinkedHashMap;
import java.util.Map;

/** Read a goal from the current, accessible chunk. Never infer air from a missing observation. */
public final class BlockGoal {
    private BlockGoal() {}

    public enum Result { MATCH, NEEDS_WRITE, CONFLICT, UNKNOWN, PROTECTED }

    public record Inspection(Result result, @Nullable String block, Map<String, String> properties) {
        public Inspection(Result result) { this(result, null, Map.of()); }
    }

    private static <T extends Comparable<T>> String serialized(BlockState state, Property<T> property) {
        return property.getName(state.getValue(property));
    }

    public static Inspection inspect(@Nullable ServerLevel level, AccessPolicy policy, PlanStepDto step) {
        var pos = step.targetPos();
        if (level == null || pos == null || !level.isInWorldBounds(pos.toBlockPos())
            || !level.hasChunkAt(pos.toBlockPos())
            || step.dimensionId() != null && !step.dimensionId().equals(AccessPolicy.dimensionIdOf(level))) {
            return new Inspection(Result.UNKNOWN);
        }
        if (policy.isBlockProtectedForModify(level, pos)
            || policy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED) {
            return new Inspection(Result.PROTECTED);
        }
        var state = level.getBlockState(pos.toBlockPos());
        String actual = PacketEvidenceBus.blockIdOf(state);
        if ("break_block".equals(step.type())) {
            return new Inspection(state.isAir() ? Result.MATCH : Result.NEEDS_WRITE, actual, Map.of());
        }
        var key = step.itemId() == null ? null : ResourceLocation.tryParse(step.itemId());
        if (key == null || !(ForgeRegistries.ITEMS.getValue(key) instanceof BlockItem item)) return new Inspection(Result.UNKNOWN);
        Map<String, String> expected = BlockAim.expected(step);
        boolean matches = state.is(item.getBlock()) && WorldInteractions.stateMismatch(state, expected) == null;
        var result = matches ? Result.MATCH : state.isAir() ? Result.NEEDS_WRITE : Result.CONFLICT;
        if (expected.isEmpty() || !state.is(item.getBlock())) return new Inspection(result, actual, Map.of());
        Map<String, String> properties = new LinkedHashMap<>();
        for (String name : expected.keySet()) {
            var property = state.getBlock().getStateDefinition().getProperty(name);
            if (property != null) properties.put(name, serialized(state, property));
        }
        return new Inspection(result, actual, Map.copyOf(properties));
    }
}
