package io.github.zhangshaozaici.geminiovo.storage;

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal.BlockWrite;
import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.Tag;

import java.util.HashMap;

/** Optional v5 records. Neither live observations nor executable plan data are serialized. */
final class BlockHistoryTag {
    private BlockHistoryTag() {}

    private static CompoundTag scopeTag(BlockHistory.Scope scope) {
        var row = new CompoundTag();
        row.putString("world", scope.world());
        row.putUUID("owner", scope.owner());
        row.putUUID("companion", scope.companion());
        row.putString("dimension", scope.dimension());
        return row;
    }

    private static BlockHistory.Scope scopeOf(CompoundTag row) {
        return new BlockHistory.Scope(row.getString("world"), row.getUUID("companion"),
            row.getUUID("owner"), row.getString("dimension"));
    }

    static ListTag gaps(BlockHistory history) {
        var scopes = new ListTag();
        for (var scope : history.incompleteScopes()) scopes.add(scopeTag(scope));
        return scopes;
    }

    static void loadGaps(BlockHistory history, ListTag scopes) {
        for (int i = 0; i < scopes.size(); ++i) {
            var row = scopes.getCompound(i);
            if (row.hasUUID("owner") && row.hasUUID("companion")) history.markIncomplete(scopeOf(row));
        }
    }

    static ListTag save(BlockHistory history) {
        var rows = new ListTag();
        for (var entry : history.exportRecords()) {
            var row = scopeTag(entry.scope());
            var write = entry.write();
            var change = write.change();
            row.putString("job", write.jobId());
            row.putString("step", write.stepId());
            row.putString("op", write.opId());
            row.putString("source", write.source());
            row.putString("purpose", write.purpose());
            row.putLong("tick", write.tick());
            row.putIntArray("pos", new int[]{change.pos().x(), change.pos().y(), change.pos().z()});
            row.put("before", encode(change.before()));
            row.put("after", encode(change.after()));
            rows.add(row);
        }
        return rows;
    }

    static void load(BlockHistory history, ListTag rows) {
        // Disk order is newest first. Reinsert in chronological order even if ticks reset.
        for (int i = Math.min(rows.size(), BlockHistory.MAX_WRITES) - 1; i >= 0; --i) {
            var row = rows.getCompound(i);
            int[] pos = row.getIntArray("pos");
            if (pos.length != 3 || !row.hasUUID("owner") || !row.hasUUID("companion")
                || row.getString("job").isBlank() || row.getString("op").isBlank()
                || row.getString("source").isBlank() || !row.contains("tick", Tag.TAG_LONG)) continue;
            var scope = scopeOf(row);
            var before = decode(row.getCompound("before"));
            var after = decode(row.getCompound("after"));
            if (before.blockId().isBlank() || after.blockId().isBlank() || before.equals(after)) continue;
            var change = new BlockChange(scope.dimension(), new BlockPosDto(pos[0], pos[1], pos[2]), before, after);
            history.record(scope, new BlockWrite(row.getString("job"), row.getString("step"), row.getString("op"),
                row.getString("source"), row.getString("purpose"), row.getLong("tick"), change));
        }
    }

    private static CompoundTag encode(BlockChange.State state) {
        var encoded = new CompoundTag();
        encoded.putString("id", state.blockId());
        var properties = new CompoundTag();
        state.properties().forEach(properties::putString);
        encoded.put("properties", properties);
        return encoded;
    }

    private static BlockChange.State decode(CompoundTag encoded) {
        var properties = encoded.getCompound("properties");
        var values = new HashMap<String, String>();
        for (String key : properties.getAllKeys()) values.put(key, properties.getString(key));
        return new BlockChange.State(encoded.getString("id"), values);
    }
}
