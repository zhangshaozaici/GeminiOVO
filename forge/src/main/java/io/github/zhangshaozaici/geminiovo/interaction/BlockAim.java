package io.github.zhangshaozaici.geminiovo.interaction;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/** Local block coordinates, independent of view and item. Only the two tangent axes are constrained. */
public record BlockAim(@Nullable Double u, @Nullable Double v, double tolerance,
                       @Nullable Double yaw, double yawTolerance, @Nullable Double pitch, double pitchTolerance) {
    private static final Set<String> KEYS = Set.of("u", "v", "tolerance", "yaw", "yaw_tolerance", "pitch", "pitch_tolerance");

    public static void parse(JsonObject input, String type, String face, Map<String, Object> extras) {
        if (input.has("aim")) {
            if (type == null || !Set.of("break_block", "left_click_block", "use_block", "place_block").contains(type) || !input.get("aim").isJsonObject())
                throw new IllegalArgumentException("aim requires a block action and an object");
            JsonObject a = input.getAsJsonObject("aim");
            if (!KEYS.containsAll(a.keySet()) || !(a.has("u") || a.has("pitch") || a.has("yaw"))
                || a.has("u") != a.has("v") || (a.has("u") && (face == null || face.isBlank()))
                || (a.has("tolerance") && !a.has("u")) || (a.has("yaw_tolerance") && !a.has("yaw"))
                || (a.has("pitch_tolerance") && !a.has("pitch")))
                throw new IllegalArgumentException("aim requires face with u,v or explicit view angles and matching tolerances");
            extras.put("aim", new BlockAim(number(a,"u",0,1,null), number(a,"v",0,1,null),
                number(a,"tolerance",0.001,0.5,0.0625), number(a,"yaw",-180,180,null),
                number(a,"yaw_tolerance",0.01,180,5.0), number(a,"pitch",-90,90,null),
                number(a,"pitch_tolerance",0.01,90,5.0)));
        }
        if (input.has("expect_state")) {
            if (!"place_block".equals(type) || !input.get("expect_state").isJsonObject())
                throw new IllegalArgumentException("expect_state requires place_block and an object");
            JsonObject states = input.getAsJsonObject("expect_state");
            if (states.size() == 0 || states.size() > 16) throw new IllegalArgumentException("expect_state requires 1..16 properties");
            Map<String, String> values = new LinkedHashMap<>();
            states.entrySet().forEach(e -> {
                JsonElement value = e.getValue();
                if (!e.getKey().matches("[a-z0-9_]{1,64}") || !value.isJsonPrimitive()
                    || !value.getAsJsonPrimitive().isString() || !value.getAsString().matches("[-a-z0-9_]{1,64}"))
                    throw new IllegalArgumentException("expect_state requires property names and serialized string values");
                values.put(e.getKey(),value.getAsString());
            });
            extras.put("expect_state", Map.copyOf(values));
        }
    }

    private static Double number(JsonObject a, String key, double min, double max, Double fallback) {
        if (!a.has(key)) return fallback;
        JsonElement e = a.get(key);
        if (e.isJsonPrimitive() && e.getAsJsonPrimitive().isNumber()) {
            double n = e.getAsDouble();
            if (n >= min && n <= max) return n;
        }
        throw new IllegalArgumentException("aim." + key + " must be numeric in [" + min + "," + max + "]");
    }

    @Nullable public static BlockAim of(PlanStepDto step) { return (BlockAim) step.rawExtras().get("aim"); }

    @SuppressWarnings("unchecked")
    public static Map<String, String> expected(PlanStepDto step) {
        return (Map<String, String>) step.rawExtras().getOrDefault("expect_state", Map.of());
    }

    public boolean acceptsAngles(double actualYaw, double actualPitch) {
        return (yaw == null || Math.abs(Math.IEEEremainder(actualYaw - yaw, 360)) <= yawTolerance)
            && (pitch == null || Math.abs(actualPitch - pitch) <= pitchTolerance);
    }

    public boolean acceptsPoint(BlockPos block, Direction face, Vec3 point) {
        if (u == null) return true;
        double horizontal = face.getAxis() == Direction.Axis.X ? point.z - block.getZ() : point.x - block.getX();
        double vertical = face.getAxis() == Direction.Axis.Y ? point.z - block.getZ() : point.y - block.getY();
        return Math.abs(horizontal - u) <= tolerance && Math.abs(vertical - v) <= tolerance;
    }

    public boolean reachableFrom(Vec3 eye, Vec3 point) {
        if (yaw == null && pitch == null) return true;
        Vec3 d = point.subtract(eye);
        return acceptsAngles(Math.toDegrees(Math.atan2(-d.x,d.z)), -Math.toDegrees(Math.atan2(d.y,d.horizontalDistance())));
    }

    /** Project narrow angle windows onto the real face plane before trying the other probes. */
    @Nullable Vec3 anglePoint(Vec3 eye, BlockPos block, AABB box, Direction face, Vec3 center) {
        if (yaw == null && pitch == null) return null;
        Vec3 offset = center.subtract(eye);
        double y = yaw != null ? yaw : Math.toDegrees(Math.atan2(-offset.x, offset.z));
        double p = pitch != null ? pitch : -Math.toDegrees(Math.atan2(offset.y, offset.horizontalDistance()));
        Vec3 ray = TargetReachPolicy.lookDirection((float)y, (float)p);
        double normal = ray.get(face.getAxis());
        if (Math.abs(normal) < 1e-8) return null;
        double distance = offset.get(face.getAxis()) / normal;
        if (distance <= 0) return null;
        Vec3 point = eye.add(ray.scale(distance));
        return box.move(block).inflate(1e-7).contains(point) ? point : null;
    }

    /** Keep the outline's true depth, including inset surfaces and separate component boxes. */
    @Nullable AABB region(AABB b, Direction face) {
        if (u == null) return b;
        boolean x = face.getAxis() == Direction.Axis.X, y = face.getAxis() == Direction.Axis.Y;
        double x0 = x ? b.minX : Math.max(b.minX, u - tolerance);
        double x1 = x ? b.maxX : Math.min(b.maxX, u + tolerance);
        double y0 = y ? b.minY : Math.max(b.minY, v - tolerance);
        double y1 = y ? b.maxY : Math.min(b.maxY, v + tolerance);
        double z0 = !x && !y ? b.minZ : Math.max(b.minZ, (x ? u : v) - tolerance);
        double z1 = !x && !y ? b.maxZ : Math.min(b.maxZ, (x ? u : v) + tolerance);
        return x0 >= x1 || y0 >= y1 || z0 >= z1 ? null : new AABB(x0,y0,z0,x1,y1,z1);
    }
}
