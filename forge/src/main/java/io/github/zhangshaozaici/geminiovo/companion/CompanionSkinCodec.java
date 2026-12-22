package io.github.zhangshaozaici.geminiovo.companion;

import io.github.zhangshaozaici.geminiovo.storage.HomePaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.annotation.Nullable;
import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;

/**
 * Pure-JVM companion skin PNG validation, arm-width model detection, and home-directory storage.
 * Must stay free of net.minecraft.client.* imports so dedicated servers can load and sync skins.
 */
public final class CompanionSkinCodec {
    public static final String DEFAULT_SKIN_RESOURCE = "assets/geminiovo/textures/companion/default_skin.png";
    public static final int MAX_SKIN_BYTES = 256 * 1024;

    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final byte[] PNG_SIGNATURE = {
        (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
    };

    public record SkinPayload(byte[] pngBytes, String modelName, boolean custom, String sourceLabel) {}

    private CompanionSkinCodec() {}

    public static byte[] sha256(@Nullable byte[] bytes) {
        if (bytes == null || bytes.length == 0) {
            return new byte[0];
        }
        try {
            return MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    public static boolean isSameSyncState(
        boolean hasApplied,
        @Nullable UUID prevUuid,
        @Nullable String prevModel,
        int prevRevision,
        @Nullable byte[] prevDigest,
        @Nullable UUID nextUuid,
        @Nullable String nextModel,
        int nextRevision,
        @Nullable byte[] nextDigest
    ) {
        return hasApplied
            && Objects.equals(prevUuid, nextUuid)
            && Objects.equals(prevModel, nextModel)
            && prevRevision == nextRevision
            && Arrays.equals(prevDigest, nextDigest);
    }

    public static String normalizeModel(@Nullable String raw) {
        if (raw == null || raw.isBlank()) {
            return "auto";
        }
        return switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case "auto" -> "auto";
            case "slim", "alex" -> "slim";
            case "default", "steve", "classic" -> "default";
            default -> throw new IllegalArgumentException(
                "Invalid skin model: " + raw + " (expected auto, slim, or default)"
            );
        };
    }

    public static byte[] validatePngBytes(byte[] pngBytes) {
        decodeValidatedPng(pngBytes);
        return pngBytes;
    }

    /**
     * Converts legacy 2:1 player skins (64x32 or 128x64) into modern square UV layout (64x64 or 128x128)
     * by copying the top half and horizontally mirroring the right leg and right arm onto the left leg/arm
     * regions, matching vanilla {@code HttpTexture.processLegacySkin}. Square skins are returned untouched.
     */
    public static byte[] normalizeLegacySkinPng(byte[] pngBytes) {
        BufferedImage src = decodeValidatedPng(pngBytes);
        int width = src.getWidth();
        int height = src.getHeight();
        if (height == width) {
            return pngBytes;
        }
        int scale = width / 64;
        BufferedImage dst = new BufferedImage(width, width, BufferedImage.TYPE_INT_ARGB);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                dst.setRGB(x, y, src.getRGB(x, y));
            }
        }
        // Right leg -> Left leg (scaled vanilla HttpTexture.processLegacySkin offsets)
        copyMirroredRect(dst, 4 * scale, 16 * scale, 16 * scale, 32 * scale, 4 * scale, 4 * scale);
        copyMirroredRect(dst, 8 * scale, 16 * scale, 16 * scale, 32 * scale, 4 * scale, 4 * scale);
        copyMirroredRect(dst, 0, 20 * scale, 24 * scale, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 4 * scale, 20 * scale, 16 * scale, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 8 * scale, 20 * scale, 8 * scale, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 12 * scale, 20 * scale, 16 * scale, 32 * scale, 4 * scale, 12 * scale);
        // Right arm -> Left arm
        copyMirroredRect(dst, 44 * scale, 16 * scale, -8 * scale, 32 * scale, 4 * scale, 4 * scale);
        copyMirroredRect(dst, 48 * scale, 16 * scale, -8 * scale, 32 * scale, 4 * scale, 4 * scale);
        copyMirroredRect(dst, 40 * scale, 20 * scale, 0, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 44 * scale, 20 * scale, -8 * scale, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 48 * scale, 20 * scale, -16 * scale, 32 * scale, 4 * scale, 12 * scale);
        copyMirroredRect(dst, 52 * scale, 20 * scale, -8 * scale, 32 * scale, 4 * scale, 12 * scale);

        ByteArrayOutputStream out = new ByteArrayOutputStream(Math.max(1024, pngBytes.length * 2));
        try {
            if (!ImageIO.write(dst, "png", out)) {
                throw new IllegalStateException("PNG writer unavailable");
            }
        } catch (IOException e) {
            throw new IllegalArgumentException("Failed to encode normalized skin PNG: " + e.getMessage(), e);
        }
        return out.toByteArray();
    }

    private static void copyMirroredRect(
        BufferedImage image,
        int srcX,
        int srcY,
        int dx,
        int dy,
        int width,
        int height
    ) {
        int dstX = srcX + dx;
        int dstY = srcY + dy;
        for (int ry = 0; ry < height; ry++) {
            for (int rx = 0; rx < width; rx++) {
                int argb = image.getRGB(srcX + rx, srcY + ry);
                image.setRGB(dstX + (width - 1 - rx), dstY + ry, argb);
            }
        }
    }

    public static String detectModelFromPng(byte[] pngBytes) {
        BufferedImage image = decodeValidatedPng(pngBytes);
        int width = image.getWidth();
        int height = image.getHeight();
        if (height == width / 2) {
            return "default";
        }
        int scale = width / 64;
        if (!isRegionTransparent(image, 54 * scale, 20 * scale, 2 * scale, 12 * scale)
            || !isRegionTransparent(image, 50 * scale, 16 * scale, 2 * scale, 4 * scale)) {
            return "default";
        }
        return "slim";
    }

    public static SkinPayload loadConfiguredSkin(HomePaths homePaths) {
        String configuredModel = readConfiguredModel(homePaths.skinModelFile());
        Path skinFile = homePaths.skinFile();
        if (Files.isRegularFile(skinFile)) {
            try {
                byte[] bytes = validatePngBytes(Files.readAllBytes(skinFile));
                String model = resolveModel(configuredModel, bytes);
                return new SkinPayload(bytes, model, true, skinFile.toString());
            } catch (IOException | IllegalArgumentException e) {
                LOGGER.warn("Failed to load custom skin from {}; falling back to built-in default: {}",
                    skinFile, e.getMessage());
            }
        }
        return loadBuiltinSkin(configuredModel);
    }

    public static SkinPayload installSkinFile(
        HomePaths homePaths,
        Path sourcePng,
        @Nullable String modelOverride
    ) throws IOException {
        byte[] validated = validatePngBytes(Files.readAllBytes(sourcePng));
        String normalizedModel = normalizeModel(modelOverride);
        homePaths.ensureExists();
        Files.write(homePaths.skinFile(), validated);
        if ("auto".equals(normalizedModel)) {
            Files.deleteIfExists(homePaths.skinModelFile());
        } else {
            Files.writeString(homePaths.skinModelFile(), normalizedModel, StandardCharsets.UTF_8);
        }
        return loadConfiguredSkin(homePaths);
    }

    public static SkinPayload resetSkinFile(HomePaths homePaths) throws IOException {
        Files.deleteIfExists(homePaths.skinFile());
        Files.deleteIfExists(homePaths.skinModelFile());
        return loadConfiguredSkin(homePaths);
    }

    private static BufferedImage decodeValidatedPng(byte[] pngBytes) {
        if (pngBytes == null || pngBytes.length == 0) {
            throw new IllegalArgumentException("Skin PNG bytes must not be empty");
        }
        if (pngBytes.length > MAX_SKIN_BYTES) {
            throw new IllegalArgumentException(
                "Skin PNG exceeds " + MAX_SKIN_BYTES + " bytes: " + pngBytes.length
            );
        }
        if (pngBytes.length < PNG_SIGNATURE.length
            || !Arrays.equals(Arrays.copyOf(pngBytes, PNG_SIGNATURE.length), PNG_SIGNATURE)) {
            throw new IllegalArgumentException("Skin data is not a valid PNG");
        }
        BufferedImage image;
        try {
            image = ImageIO.read(new ByteArrayInputStream(pngBytes));
        } catch (IOException e) {
            throw new IllegalArgumentException("Failed to decode skin PNG: " + e.getMessage(), e);
        }
        if (image == null) {
            throw new IllegalArgumentException("Skin data could not be decoded as PNG");
        }
        int w = image.getWidth();
        int h = image.getHeight();
        boolean supported = (w == 64 && (h == 64 || h == 32)) || (w == 128 && (h == 128 || h == 64));
        if (!supported) {
            throw new IllegalArgumentException(
                "Unsupported skin dimensions: " + w + "x" + h + " (expected 64x64, 64x32, 128x128, or 128x64)"
            );
        }
        return image;
    }

    private static boolean isRegionTransparent(BufferedImage image, int startX, int startY, int width, int height) {
        for (int x = startX; x < startX + width; x++) {
            for (int y = startY; y < startY + height; y++) {
                if ((image.getRGB(x, y) >>> 24) != 0) {
                    return false;
                }
            }
        }
        return true;
    }

    private static String readConfiguredModel(Path modelFile) {
        if (!Files.isRegularFile(modelFile)) {
            return "auto";
        }
        try {
            return normalizeModel(Files.readString(modelFile, StandardCharsets.UTF_8));
        } catch (IOException | IllegalArgumentException e) {
            LOGGER.warn("Ignoring invalid skin model override in {}: {}", modelFile, e.getMessage());
            return "auto";
        }
    }

    private static SkinPayload loadBuiltinSkin(String configuredModel) {
        ClassLoader loader = CompanionSkinCodec.class.getClassLoader();
        try (InputStream in = loader != null ? loader.getResourceAsStream(DEFAULT_SKIN_RESOURCE) : null) {
            if (in == null) {
                LOGGER.warn("Built-in companion skin resource missing: {}", DEFAULT_SKIN_RESOURCE);
                return new SkinPayload(new byte[0], "slim", false, "builtin:missing");
            }
            byte[] bytes = validatePngBytes(in.readAllBytes());
            String model = resolveModel(configuredModel, bytes);
            return new SkinPayload(bytes, model, false, "builtin:" + DEFAULT_SKIN_RESOURCE);
        } catch (IOException | IllegalArgumentException e) {
            LOGGER.warn("Failed to read built-in companion skin resource {}: {}",
                DEFAULT_SKIN_RESOURCE, e.getMessage());
            return new SkinPayload(new byte[0], "slim", false, "builtin:missing");
        }
    }

    private static String resolveModel(String configuredModel, byte[] pngBytes) {
        return "auto".equals(configuredModel) ? detectModelFromPng(pngBytes) : configuredModel;
    }
}
