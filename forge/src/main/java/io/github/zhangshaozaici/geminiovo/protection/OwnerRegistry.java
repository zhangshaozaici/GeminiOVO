package io.github.zhangshaozaici.geminiovo.protection;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.storage.HomePaths;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.UUID;

/**
 * Local owner identity registry backed by <home>/binding.json.
 * Only local explicit binding establishes trust; chat messages, signs, and entity names
 * can never modify or bypass this registry.
 */
public final class OwnerRegistry {
    private static final Gson GSON = new GsonBuilder().setPrettyPrinting().create();

    public record BoundOwner(UUID ownerUuid, String ownerName, String boundAt) {}

    public record BindOutcome(boolean ok, String errorCode, String message, BoundOwner owner) {}

    private final HomePaths paths;
    private volatile BoundOwner current;

    public OwnerRegistry(HomePaths paths) {
        this.paths = paths;
        reload();
    }

    public synchronized void reload() {
        Path file = paths.bindingFile();
        if (!Files.exists(file)) {
            current = null;
            return;
        }
        try {
            String raw = Files.readString(file, StandardCharsets.UTF_8);
            JsonObject obj = JsonParser.parseString(raw).getAsJsonObject();
            if (obj.has("owner_uuid") && !obj.get("owner_uuid").isJsonNull()) {
                UUID uuid = UUID.fromString(obj.get("owner_uuid").getAsString());
                String name = obj.has("owner_name") && !obj.get("owner_name").isJsonNull()
                    ? obj.get("owner_name").getAsString()
                    : "Owner";
                String boundAt = obj.has("bound_at") && !obj.get("bound_at").isJsonNull()
                    ? obj.get("bound_at").getAsString()
                    : Instant.now().toString();
                current = new BoundOwner(uuid, name, boundAt);
            } else {
                current = null;
            }
        } catch (Exception ignored) {
            current = null;
        }
    }

    public synchronized BoundOwner bind(UUID ownerUuid, String ownerName) throws IOException {
        paths.ensureExists();
        String now = Instant.now().toString();
        BoundOwner bound = new BoundOwner(ownerUuid, ownerName, now);
        JsonObject obj = new JsonObject();
        obj.addProperty("owner_uuid", ownerUuid.toString());
        obj.addProperty("owner_name", ownerName);
        obj.addProperty("bound_at", now);

        Path target = paths.bindingFile();
        Path tmp = target.resolveSibling("binding.json.tmp");
        Files.writeString(tmp, GSON.toJson(obj) + "\n", StandardCharsets.UTF_8);
        try {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
        }
        current = bound;
        return bound;
    }

    public boolean canManageBinding(MinecraftServer server, ServerPlayer actor) {
        if (server == null || actor == null || actor instanceof CompanionPlayer) {
            return false;
        }
        return server.isSingleplayer() && server.isSingleplayerOwner(actor.getGameProfile());
    }

    public boolean canViewPairing(MinecraftServer server, ServerPlayer actor) {
        return actor != null
            && !(actor instanceof CompanionPlayer)
            && (isBoundOwner(actor.getUUID()) || canManageBinding(server, actor));
    }

    public synchronized BindOutcome bindByHost(MinecraftServer server, ServerPlayer actor, UUID targetUuid, String targetName) {
        if (!canManageBinding(server, actor)) {
            return new BindOutcome(
                false,
                "UNAUTHORIZED",
                "Only the local singleplayer host can establish or change owner binding",
                current
            );
        }
        if (targetUuid == null) {
            return new BindOutcome(false, "INVALID_PARAMS", "target owner UUID is required", current);
        }
        try {
            BoundOwner bound = bind(targetUuid, targetName == null || targetName.isBlank() ? "Owner" : targetName);
            return new BindOutcome(true, null, "bound", bound);
        } catch (IOException e) {
            return new BindOutcome(false, "INTERNAL_ERROR", "Bind failed. Check local file permissions.", current);
        }
    }

    public boolean isBound() {
        return current != null;
    }

    public BoundOwner getBoundOwner() {
        return current;
    }

    public boolean isBoundOwner(UUID uuid) {
        BoundOwner owner = current;
        return owner != null && uuid != null && owner.ownerUuid().equals(uuid);
    }

    public UUID getOwnerUuid() {
        BoundOwner owner = current;
        return owner == null ? null : owner.ownerUuid();
    }

    public String getOwnerName() {
        BoundOwner owner = current;
        return owner == null ? null : owner.ownerName();
    }
}
