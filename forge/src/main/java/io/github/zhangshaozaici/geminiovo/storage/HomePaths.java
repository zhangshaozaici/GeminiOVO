package io.github.zhangshaozaici.geminiovo.storage;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * Resolves the isolated GeminiOVO Forge home directory.
 * Strict resolution order:
 *   1. JVM property: -Dgeminiovo.home=...
 *   2. Environment variable: GEMINI_OVO_FORGE_HOME
 *   3. Default: ~/.gemini-ovo-forge
 * Never reads or writes the legacy ~/.gemini-ovo/profiles.json directory.
 */
public final class HomePaths {
    private static final String PROP_HOME = "geminiovo.home";
    private static final String ENV_HOME = "GEMINI_OVO_FORGE_HOME";
    private static final String DEFAULT_DIR_NAME = ".gemini-ovo-forge";

    private final Path homeDir;

    public HomePaths(Path homeDir) {
        this.homeDir = homeDir.toAbsolutePath().normalize();
    }

    public static HomePaths resolve() {
        String prop = System.getProperty(PROP_HOME);
        if (prop != null && !prop.isBlank()) {
            return new HomePaths(Paths.get(prop.trim()));
        }
        String env = System.getenv(ENV_HOME);
        if (env != null && !env.isBlank()) {
            return new HomePaths(Paths.get(env.trim()));
        }
        String userHome = System.getProperty("user.home", ".");
        return new HomePaths(Paths.get(userHome, DEFAULT_DIR_NAME));
    }

    public Path homeDir() {
        return homeDir;
    }

    public Path bindingFile() {
        return homeDir.resolve("binding.json");
    }

    public Path runtimeEndpointFile() {
        return homeDir.resolve("runtime-endpoint.json");
    }

    public Path tokenFile() {
        return homeDir.resolve("mcp-token");
    }

    public Path skinFile() {
        return homeDir.resolve("skin.png");
    }

    public Path skinModelFile() {
        return homeDir.resolve("skin.model");
    }

    public Path ttsConfigFile() {
        return homeDir.resolve("tts.json");
    }

    public Path logsDir() {
        return homeDir.resolve("logs");
    }

    public void ensureExists() throws IOException {
        Files.createDirectories(homeDir);
    }
}
