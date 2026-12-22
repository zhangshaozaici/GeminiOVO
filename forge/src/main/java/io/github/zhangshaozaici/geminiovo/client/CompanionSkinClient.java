package io.github.zhangshaozaici.geminiovo.client;

import com.mojang.authlib.minecraft.MinecraftProfileTexture;
import com.mojang.blaze3d.platform.NativeImage;
import io.github.zhangshaozaici.geminiovo.companion.CompanionSkinCodec;
import io.github.zhangshaozaici.geminiovo.runtime.GeminiOVO;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.resources.ResourceLocation;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.annotation.Nullable;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.lang.reflect.Field;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Client-side skin applier that registers dynamic companion textures and patches PlayerInfo.
 */
public final class CompanionSkinClient {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final ResourceLocation DEFAULT_SKIN_LOCATION =
        new ResourceLocation(GeminiOVO.MOD_ID, "textures/companion/default_skin.png");

    @Nullable
    private static final Field TEXTURE_LOCATIONS_FIELD = findField("f_105299_", "textureLocations");
    @Nullable
    private static final Field PENDING_TEXTURES_FIELD = findField("f_105302_", "pendingTextures");
    @Nullable
    private static final Field SKIN_MODEL_FIELD = findField("f_105303_", "skinModel");

    private static final AtomicLong SESSION_GEN = new AtomicLong(0L);

    @Nullable
    private static UUID targetUuid;
    private static String targetModel = "slim";
    private static ResourceLocation targetLocation = DEFAULT_SKIN_LOCATION;
    @Nullable
    private static ResourceLocation activeDynamicLocation;
    private static int currentRevision;
    private static boolean hasAppliedSync = false;
    @Nullable
    private static byte[] appliedPngDigest = null;
    private static int dynamicTextureSeq = 0;
    @Nullable
    private static PlayerInfo lastPatchedInfo;
    private static int lastPatchedRevision = -1;

    private CompanionSkinClient() {}

    public static void applySync(UUID companionUuid, String skinModel, int revision, byte[] pngBytes) {
        String resolvedModel = resolveModel(skinModel);
        long capturedGen = SESSION_GEN.get();
        byte[] incomingDigest = CompanionSkinCodec.sha256(pngBytes);
        Minecraft mc = Minecraft.getInstance();
        mc.execute(() -> {
            if (capturedGen != SESSION_GEN.get()) {
                return;
            }
            if (CompanionSkinCodec.isSameSyncState(
                hasAppliedSync, targetUuid, targetModel, currentRevision, appliedPngDigest,
                companionUuid, resolvedModel, revision, incomingDigest
            )) {
                tryPatchPlayerInfo();
                return;
            }
            ResourceLocation nextLocation = DEFAULT_SKIN_LOCATION;
            if (pngBytes != null && pngBytes.length > 0) {
                try {
                    byte[] normalizedBytes = CompanionSkinCodec.normalizeLegacySkinPng(pngBytes);
                    NativeImage image = NativeImage.read(new ByteArrayInputStream(normalizedBytes));
                    DynamicTexture texture;
                    try {
                        texture = new DynamicTexture(image);
                    } catch (RuntimeException e) {
                        image.close();
                        throw e;
                    }
                    ResourceLocation dynamicLoc =
                        new ResourceLocation(GeminiOVO.MOD_ID, "dynamic/companion_skin_" + (++dynamicTextureSeq));
                    releaseActiveDynamicTexture(mc);
                    mc.getTextureManager().register(dynamicLoc, texture);
                    activeDynamicLocation = dynamicLoc;
                    nextLocation = dynamicLoc;
                } catch (IOException | RuntimeException e) {
                    LOGGER.warn("Failed to register dynamic companion skin rev {}: {}", revision, e.getMessage());
                    releaseActiveDynamicTexture(mc);
                }
            } else {
                releaseActiveDynamicTexture(mc);
            }
            targetUuid = companionUuid;
            targetModel = resolvedModel;
            targetLocation = nextLocation;
            currentRevision = revision;
            appliedPngDigest = incomingDigest;
            hasAppliedSync = true;
            lastPatchedInfo = null;
            lastPatchedRevision = -1;
            tryPatchPlayerInfo();
        });
    }

    public static void onClientTick() {
        tryPatchPlayerInfo();
    }

    public static void clearSession() {
        SESSION_GEN.incrementAndGet();
        Minecraft mc = Minecraft.getInstance();
        mc.execute(() -> {
            releaseActiveDynamicTexture(mc);
            targetUuid = null;
            targetModel = "slim";
            targetLocation = DEFAULT_SKIN_LOCATION;
            currentRevision = 0;
            hasAppliedSync = false;
            appliedPngDigest = null;
            lastPatchedInfo = null;
            lastPatchedRevision = -1;
        });
    }

    private static void tryPatchPlayerInfo() {
        UUID uuid = targetUuid;
        if (uuid == null || TEXTURE_LOCATIONS_FIELD == null || PENDING_TEXTURES_FIELD == null || SKIN_MODEL_FIELD == null) {
            return;
        }
        ClientPacketListener conn = Minecraft.getInstance().getConnection();
        if (conn == null) {
            return;
        }
        PlayerInfo info = conn.getPlayerInfo(uuid);
        if (info == null) {
            return;
        }
        synchronized (info) {
            try {
                @SuppressWarnings("unchecked")
                Map<MinecraftProfileTexture.Type, ResourceLocation> locations =
                    (Map<MinecraftProfileTexture.Type, ResourceLocation>) TEXTURE_LOCATIONS_FIELD.get(info);
                if (locations == null) {
                    return;
                }
                if (info == lastPatchedInfo
                    && lastPatchedRevision == currentRevision
                    && targetLocation.equals(locations.get(MinecraftProfileTexture.Type.SKIN))
                    && targetModel.equals(SKIN_MODEL_FIELD.get(info))) {
                    return;
                }
                PENDING_TEXTURES_FIELD.setBoolean(info, true);
                locations.put(MinecraftProfileTexture.Type.SKIN, targetLocation);
                SKIN_MODEL_FIELD.set(info, targetModel);
                lastPatchedInfo = info;
                lastPatchedRevision = currentRevision;
            } catch (IllegalAccessException | RuntimeException e) {
                LOGGER.warn("Failed to patch PlayerInfo skin for {}: {}", uuid, e.getMessage());
            }
        }
    }

    private static void releaseActiveDynamicTexture(Minecraft mc) {
        ResourceLocation prev = activeDynamicLocation;
        activeDynamicLocation = null;
        if (prev != null) {
            mc.getTextureManager().release(prev);
        }
    }

    private static String resolveModel(@Nullable String rawModel) {
        try {
            String normalized = CompanionSkinCodec.normalizeModel(rawModel);
            return "auto".equals(normalized) ? "slim" : normalized;
        } catch (IllegalArgumentException ignored) {
            return "slim";
        }
    }

    @Nullable
    private static Field findField(String srgName, String officialName) {
        for (String name : new String[]{srgName, officialName}) {
            try {
                Field field = PlayerInfo.class.getDeclaredField(name);
                field.setAccessible(true);
                return field;
            } catch (NoSuchFieldException ignored) {
                // Fall back to the next mapping name
            }
        }
        LOGGER.warn("Failed to resolve PlayerInfo field {} / {}", srgName, officialName);
        return null;
    }
}
