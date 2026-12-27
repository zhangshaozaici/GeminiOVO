package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.resources.ResourceLocation;

import javax.annotation.Nullable;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;

/**
 * Explicit opt-in by a trusted server menu. Both calls must be side-effect free, including selection
 * and cursor state. Never simulate input, fetch a client page or use a getter that changes selection.
 */
public interface RemoteMenuSource {
    /** Check this viewer's live permissions first. Return null if access cannot be proven. */
    @Nullable Scope remoteInventory(UUID viewer);

    /** All backing positions in the current dimension, checked before reading any rows.
     * The supplier is called synchronously and returns null when current data is unavailable. */
    record Scope(String id, List<BlockPosDto> origins, Supplier<Snapshot> read) {
        public Scope {
            origins = List.copyOf(origins);
        }
    }

    /** Stable, variant-specific row IDs and current counts. A bounded prefix must set complete=false. */
    record Snapshot(List<MenuListQuery.Row> rows, boolean complete) {
        public Snapshot {
            rows = List.copyOf(rows);
            // Validate before filtering. Missing identifiers could otherwise look like no matches.
            for (var row : rows) {
                var item = row.itemId() == null ? null : ResourceLocation.tryParse(row.itemId());
                if (item == null || !item.toString().equals(row.itemId()) || row.count() < 0
                    || row.id() == null || row.id().isBlank() || row.name() == null || row.name().isBlank())
                    throw new IllegalArgumentException("Incomplete remote inventory row");
            }
        }
    }
}
