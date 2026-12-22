package io.github.zhangshaozaici.geminiovo.tts;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

/**
 * Pure Java client configuration for local AnifLive-TTS integration.
 * Kept free of net.minecraft.* imports so it can be shared by commands and unit tests.
 */
public record TtsConfig(
    boolean enabled,
    boolean autoStart,
    String anifliveDir,
    String baseUrl,
    String model,
    String voiceProfile,
    String language,
    boolean stream,
    float volume,
    int startupTimeoutSec,
    boolean autoPrepareReferences
) {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final Gson GSON = new GsonBuilder()
        .setPrettyPrinting()
        .disableHtmlEscaping()
        .create();

    public static final float MIN_VOLUME = 0.0f;
    public static final float MAX_VOLUME = 1.5f;
    public static final int MIN_STARTUP_TIMEOUT_SEC = 5;
    public static final int MAX_STARTUP_TIMEOUT_SEC = 600;

    public TtsConfig {
        anifliveDir = (anifliveDir == null) ? "" : anifliveDir.trim();
        baseUrl = trimTrailingSlashes((baseUrl == null || baseUrl.isBlank()) ? "http://127.0.0.1:9880" : baseUrl);
        model = (model == null) ? "" : model.trim();
        voiceProfile = (voiceProfile == null) ? "" : voiceProfile.trim();
        language = (language == null || language.isBlank()) ? "auto" : language.trim();
        volume = clampVolume(volume, 1.0f);
        startupTimeoutSec = clampTimeout(startupTimeoutSec);
    }

    public static TtsConfig defaults() {
        return defaultsForDir(System.getenv("ANIFLIVE_TTS_DIR"));
    }

    public static TtsConfig defaultsForDir(String envDir) {
        String dir = (envDir == null) ? "" : envDir.trim();
        return new TtsConfig(
            true,
            !dir.isEmpty(),
            dir,
            "http://127.0.0.1:9880",
            "shared-v2proplus",
            "",
            "auto",
            true,
            1.0f,
            120,
            true
        );
    }

    public static TtsConfig loadOrCreate(Path file) {
        TtsConfig def = defaults();
        if (file == null) {
            return def;
        }
        if (!Files.exists(file)) {
            try {
                save(file, def);
            } catch (IOException e) {
                LOGGER.warn("Failed to create default TTS config at {}: {}", file, e.getMessage());
            }
            return def;
        }
        try {
            String raw = Files.readString(file, StandardCharsets.UTF_8);
            JsonElement parsed = JsonParser.parseString(raw);
            if (!parsed.isJsonObject()) {
                LOGGER.warn("TTS config at {} is not a JSON object; using defaults", file);
                return def;
            }
            JsonObject obj = parsed.getAsJsonObject();
            return new TtsConfig(
                readBoolean(obj, "enabled", def.enabled()),
                readBoolean(obj, "autoStart", def.autoStart()),
                readStringAllowBlank(obj, "anifliveDir", def.anifliveDir()),
                readNonBlankString(obj, "baseUrl", def.baseUrl()),
                readStringAllowBlank(obj, "model", def.model()),
                readStringAllowBlank(obj, "voiceProfile", def.voiceProfile()),
                readNonBlankString(obj, "language", def.language()),
                readBoolean(obj, "stream", def.stream()),
                readFloat(obj, "volume", def.volume()),
                readInt(obj, "startupTimeoutSec", def.startupTimeoutSec()),
                readBoolean(obj, "autoPrepareReferences", def.autoPrepareReferences())
            );
        } catch (Exception e) {
            LOGGER.warn("Failed to read TTS config at {}; using defaults: {}", file, e.getMessage());
            return def;
        }
    }

    public static void save(Path file, TtsConfig config) throws IOException {
        Path normalized = file.toAbsolutePath().normalize();
        Path parent = normalized.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        Path tmp = Files.createTempFile(parent != null ? parent : Path.of("."), normalized.getFileName().toString() + ".", ".tmp");
        try {
            Files.writeString(tmp, GSON.toJson(config), StandardCharsets.UTF_8);
            try {
                Files.move(tmp, normalized, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException e) {
                Files.move(tmp, normalized, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            try {
                Files.deleteIfExists(tmp);
            } catch (IOException ignored) {
            }
        }
    }

    public TtsConfig withEnabled(boolean enabled) {
        return new TtsConfig(enabled, autoStart, anifliveDir, baseUrl, model, voiceProfile, language, stream, volume, startupTimeoutSec, autoPrepareReferences);
    }

    public TtsConfig withVoiceProfile(String voiceProfile) {
        return new TtsConfig(enabled, autoStart, anifliveDir, baseUrl, model, voiceProfile, language, stream, volume, startupTimeoutSec, autoPrepareReferences);
    }

    public TtsConfig withVolume(float volume) {
        return new TtsConfig(enabled, autoStart, anifliveDir, baseUrl, model, voiceProfile, language, stream, volume, startupTimeoutSec, autoPrepareReferences);
    }

    public TtsConfig withAutoStart(boolean autoStart) {
        return new TtsConfig(enabled, autoStart, anifliveDir, baseUrl, model, voiceProfile, language, stream, volume, startupTimeoutSec, autoPrepareReferences);
    }

    public TtsConfig withBaseUrl(String baseUrl) {
        return new TtsConfig(enabled, autoStart, anifliveDir, baseUrl, model, voiceProfile, language, stream, volume, startupTimeoutSec, autoPrepareReferences);
    }

    private static String trimTrailingSlashes(String raw) {
        String s = raw.trim();
        int end = s.length();
        while (end > 0 && s.charAt(end - 1) == '/') {
            end--;
        }
        return end == 0 ? "http://127.0.0.1:9880" : s.substring(0, end);
    }

    private static float clampVolume(float value, float fallback) {
        if (!Float.isFinite(value)) {
            return fallback;
        }
        return Math.max(MIN_VOLUME, Math.min(MAX_VOLUME, value));
    }

    private static int clampTimeout(int value) {
        return Math.max(MIN_STARTUP_TIMEOUT_SEC, Math.min(MAX_STARTUP_TIMEOUT_SEC, value));
    }

    private static boolean readBoolean(JsonObject obj, String key, boolean fallback) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isBoolean()) {
            return fallback;
        }
        return el.getAsBoolean();
    }

    private static String readNonBlankString(JsonObject obj, String key, String fallback) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            return fallback;
        }
        String val = el.getAsString().trim();
        return val.isEmpty() ? fallback : val;
    }

    private static String readStringAllowBlank(JsonObject obj, String key, String fallback) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            return fallback;
        }
        return el.getAsString().trim();
    }

    private static float readFloat(JsonObject obj, String key, float fallback) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isNumber()) {
            return fallback;
        }
        try {
            return clampVolume(el.getAsFloat(), fallback);
        } catch (RuntimeException e) {
            return fallback;
        }
    }

    private static int readInt(JsonObject obj, String key, int fallback) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isNumber()) {
            return fallback;
        }
        try {
            return clampTimeout(el.getAsInt());
        } catch (RuntimeException e) {
            return fallback;
        }
    }
}
