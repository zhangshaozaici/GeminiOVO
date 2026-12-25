package io.github.zhangshaozaici.geminiovo.model;

import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraftforge.registries.ForgeRegistries;

import java.util.Map;
import java.util.TreeMap;

/** Immutable server evidence for the cell actually changed, never a target prediction. */
public record BlockChange(String dimension, BlockPosDto pos, State before, State after) {
    public record State(String blockId, Map<String, String> properties) {
        public State {
            properties = Map.copyOf(properties);
        }

        public static State capture(BlockState state) {
            var properties = new TreeMap<String, String>();
            for (var property : state.getProperties()) {
                properties.put(property.getName(), value(state, property));
            }
            var id = ForgeRegistries.BLOCKS.getKey(state.getBlock());
            return new State(id == null ? "" : id.toString(), properties);
        }

        private static <T extends Comparable<T>> String value(BlockState state, Property<T> property) {
            return property.getName(state.getValue(property));
        }

        public Map<String, Object> view() {
            return Map.of("block_id", blockId, "properties", properties);
        }
    }

    public static BlockChange capture(String dimension, BlockPosDto pos, BlockState before, BlockState after) {
        return new BlockChange(dimension, pos, State.capture(before), State.capture(after));
    }
}
