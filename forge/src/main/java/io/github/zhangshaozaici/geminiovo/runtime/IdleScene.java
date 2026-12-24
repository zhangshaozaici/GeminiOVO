package io.github.zhangshaozaici.geminiovo.runtime;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.control.ActionControl;
import io.github.zhangshaozaici.geminiovo.control.ActionControl.InventorySnapshotCache.CachedSnapshot;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.level.entity.EntityTypeTest;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.*;

/** Only game-thread values cross the idle decision boundary. No entity labels or chat enter the scene. */
final class IdleScene {
    private static final int RADIUS = 8;
    private static final int MAX_ENTITIES = 48;
    private static final int MAX_KINDS = 8;
    record Facts(BlockPosDto feet, long inventory, int selected, Map<String, Object> signals) {}
    private Facts previous;
    private String id;
    private UUID binding;
    private long epoch;
    private long sampledAt = -1;

    boolean due(long tick) {
        return previous == null || tick - sampledAt >= 20;
    }

    void invalidate() {
        previous = null;
        id = null;
    }

    // Retire the proposal but remember the facts. An unsuccessful attempt should not
    // wake the controller again every time it starts another idle poll.
    void consume() {
        id = null;
    }

    @Nullable Map<String, Object> change(Facts facts, UUID owner, long generation, long tick) {
        sampledAt = tick;
        if (generation == epoch && owner.equals(binding) && facts.equals(previous)) return null;
        previous = facts;
        epoch = generation;
        binding = owner;
        id = UUID.randomUUID().toString();
        var event = new LinkedHashMap<>(facts.signals());
        event.put("scene_id", id);
        return event;
    }

    boolean current(String proposal, UUID owner, long generation, Facts now) {
        return proposal.equals(id) && owner.equals(binding) && epoch == generation && now.equals(previous);
    }

    static Facts inspect(CompanionPlayer player, @Nullable ServerPlayer owner, CachedSnapshot inventory) {
        var level = player.serverLevel();
        var feet = BlockPosDto.from(player.blockPosition());
        var facts = new LinkedHashMap<String, Object>();
        facts.put("dimension", AccessPolicy.dimensionIdOf(level));
        facts.put("owner", owner == null || !owner.isAlive() ? "absent" : owner.serverLevel() != level ? "other_dimension"
            : player.distanceToSqr(owner) > RADIUS * RADIUS ? "far" : "near");
        facts.put("night", level.isNight());
        facts.put("food_level", player.getFoodData().getFoodLevel());
        facts.put("free_slots", inventory.freeMainSlots());
        facts.put("menu_open", player.containerMenu != player.inventoryMenu);
        facts.put("radius", RADIUS);
        int unloaded = ActionControl.countUnloadedChunks(feet, RADIUS, level.getChunkSource()::hasChunk);
        if (unloaded != 0) facts.put("unloaded_chunks", unloaded);

        var nearby = new ArrayList<Entity>();
        level.getEntities(EntityTypeTest.forClass(Entity.class), player.getBoundingBox().inflate(RADIUS, 4, RADIUS),
            e -> (e instanceof ItemEntity || e instanceof Enemy) && e.isAlive()
                && player.distanceToSqr(e) <= RADIUS * RADIUS, nearby, MAX_ENTITIES + 1);
        var drops = new TreeMap<String, Integer>();
        var enemies = new TreeSet<String>();
        boolean truncated = nearby.size() > MAX_ENTITIES;
        for (int i = 0; i < Math.min(MAX_ENTITIES, nearby.size()); i++) {
            var e = nearby.get(i);
            if (e instanceof ItemEntity item) {
                if (item.getItem().isEmpty() || player.isIgnoringPickup(e.getUUID())
                    || !ActionExecutor.isSafeDropPosition(level, item.blockPosition())) continue;
                String key = PacketEvidenceBus.itemIdOf(item.getItem());
                if (drops.size() < MAX_KINDS || drops.containsKey(key)) drops.merge(key, item.getItem().getCount(), Integer::sum);
                else truncated = true;
            } else {
                var key = ForgeRegistries.ENTITY_TYPES.getKey(e.getType());
                if (key != null && enemies.size() < MAX_KINDS) enemies.add(key.toString());
                else if (key == null || !enemies.contains(key.toString())) truncated = true;
            }
        }
        if (!drops.isEmpty()) facts.put("drops", Map.copyOf(drops));
        if (!enemies.isEmpty()) facts.put("hostiles", List.copyOf(enemies));
        if (truncated) facts.put("truncated", true);
        return new Facts(feet, inventory.fingerprint(), player.getInventory().selected, Map.copyOf(facts));
    }
}
