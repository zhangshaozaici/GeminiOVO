package io.github.zhangshaozaici.geminiovo.model;

import javax.annotation.Nullable;
import java.util.List;

/** Immutable observations. A missing view means no readable capability was exposed. */
public record FluidView(String source, List<Tank> tanks, boolean truncated) {
    public FluidView {
        tanks = List.copyOf(tanks);
    }

    public record Tank(int index, @Nullable String fluid_id, int amount_mb, int capacity_mb) {}
}
