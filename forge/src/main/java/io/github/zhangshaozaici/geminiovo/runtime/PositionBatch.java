package io.github.zhangshaozaici.geminiovo.runtime;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;

import java.util.HashSet;
import java.util.Set;

/** Wire shorthand only. The planner, dedup index, budgets and receipts see ordinary ordered steps. */
final class PositionBatch {
    static final int MAX_EXPANDED_STEPS = 256;
    private static final Set<String> CONFLICTS = Set.of(
        "pos", "target", "origin", "from_step_ref", "fromStepRef", "for_each_pos",
        "then_steps", "else_steps", "body_steps", "id"
    );

    private PositionBatch() {}

    static JsonArray expand(JsonArray input) {
        JsonArray out = new JsonArray();
        boolean batched = false;
        for (JsonElement el : input) {
            if (!el.isJsonObject()) throw new IllegalArgumentException("Each plan step must be an object");
            JsonObject group = el.getAsJsonObject();
            if (!group.has("for_each_pos")) {
                out.add(group);
                continue;
            }
            batched = true;
            if (!group.keySet().equals(Set.of("id", "for_each_pos", "body_steps"))
                || !group.get("id").isJsonPrimitive() || !group.getAsJsonPrimitive("id").isString()
                || group.get("id").getAsString().isBlank() || !group.get("body_steps").isJsonArray()) {
                throw new IllegalArgumentException("Use {id, for_each_pos, body_steps} for a position batch");
            }
            JsonArray body = group.getAsJsonArray("body_steps");
            JsonElement spec = group.get("for_each_pos");
            JsonObject line = spec.isJsonObject() ? spec.getAsJsonObject() : null;
            int count = line != null ? integer(line, "count") : spec.isJsonArray() ? spec.getAsJsonArray().size() : 0;
            if (count < 1 || body.size() == 0 || (long) count * body.size() + out.size() > MAX_EXPANDED_STEPS) {
                throw new IllegalArgumentException("Position batch needs 1.." + MAX_EXPANDED_STEPS + " expanded steps");
            }
            BlockPosDto start = null, stride = null;
            if (line != null) {
                if (!line.keySet().equals(Set.of("start", "stride", "count"))) {
                    throw new IllegalArgumentException("Use {start, stride, count} or a list of positions");
                }
                start = position(line.get("start"));
                stride = position(line.get("stride"));
                if (stride.x() == 0 && stride.y() == 0 && stride.z() == 0) {
                    throw new IllegalArgumentException("Position stride must be nonzero");
                }
            }
            for (JsonElement raw : body) {
                if (!raw.isJsonObject()) throw new IllegalArgumentException("Batch action must be an object");
                JsonObject action = raw.getAsJsonObject();
                if (action.keySet().stream().anyMatch(CONFLICTS::contains) || !action.has("type")
                    || !action.get("type").isJsonPrimitive() || !ActionRegistry.requiresPosition(action.get("type").getAsString())) {
                    throw new IllegalArgumentException("Use positional actions without id, target, references or nested steps in body_steps");
                }
            }
            for (int i = 0; i < count; i++) {
                BlockPosDto pos = line == null ? position(spec.getAsJsonArray().get(i)) : offset(start, stride, i);
                JsonObject point = new JsonObject();
                point.addProperty("x", pos.x());
                point.addProperty("y", pos.y());
                point.addProperty("z", pos.z());
                int part = 0;
                for (JsonElement raw : body) {
                    JsonObject step = new JsonObject();
                    raw.getAsJsonObject().entrySet().forEach(e -> step.add(e.getKey(), e.getValue()));
                    step.addProperty("id", group.get("id").getAsString() + "_" + (i + 1) + "_" + (++part));
                    step.add("pos", point);
                    out.add(step);
                }
            }
        }
        if (batched) {
            if (out.size() > MAX_EXPANDED_STEPS) throw new IllegalArgumentException("Too many expanded steps");
            Set<String> ids = new HashSet<>();
            for (JsonElement el : out) {
                JsonElement id = el.getAsJsonObject().get("id");
                if (id == null || !id.isJsonPrimitive() || !ids.add(id.getAsString())) {
                    throw new IllegalArgumentException("Every step in a batch plan needs a unique id");
                }
            }
        }
        return out;
    }

    static BlockPosDto position(JsonElement el) {
        if (el == null || !el.isJsonObject()) throw new IllegalArgumentException("Use pos={x,y,z} with integer coordinates");
        JsonObject obj = el.getAsJsonObject();
        return new BlockPosDto(integer(obj, "x"), integer(obj, "y"), integer(obj, "z"));
    }

    private static int integer(JsonObject obj, String name) {
        JsonElement value = obj.get(name);
        if (value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()) {
            try {
                return value.getAsBigDecimal().intValueExact();
            } catch (ArithmeticException | NumberFormatException ignored) {
                // Reject fractional or overflowing inputs instead of silently changing the target.
            }
        }
        throw new IllegalArgumentException("Expected integer " + name + " in position batch or pos={x,y,z}");
    }

    private static BlockPosDto offset(BlockPosDto p, BlockPosDto d, int i) {
        try {
            return new BlockPosDto(Math.toIntExact(p.x() + (long) i * d.x()),
                Math.toIntExact(p.y() + (long) i * d.y()), Math.toIntExact(p.z() + (long) i * d.z()));
        } catch (ArithmeticException overflow) {
            throw new IllegalArgumentException("Position batch exceeds integer coordinate range");
        }
    }
}
