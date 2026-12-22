package io.github.zhangshaozaici.geminiovo.tts;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import io.github.zhangshaozaici.geminiovo.storage.HomePaths;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.annotation.Nullable;
import javax.sound.sampled.AudioFormat;
import javax.sound.sampled.AudioInputStream;
import javax.sound.sampled.AudioSystem;
import javax.sound.sampled.FloatControl;
import javax.sound.sampled.LineUnavailableException;
import javax.sound.sampled.SourceDataLine;
import javax.sound.sampled.UnsupportedAudioFileException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.DoubleSupplier;

/**
 * Pure Java client-side engine talking to a local AnifLive-TTS HTTP API.
 * Uses only JDK HttpClient, javax.sound.sampled, Gson, and SLF4J (no net.minecraft.* imports).
 */
public final class AnifLiveTtsEngine {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");

    private static final Set<String> CANONICAL_LANGUAGES = Set.of("zh", "yue", "en", "ja", "ko");
    private static final int MAX_QUEUE_SIZE = 8;
    private static final int PCM_CHUNK_BYTES = 2048;
    private static final int DEFAULT_SAMPLE_RATE = 32000;
    private static final int DEFAULT_CHANNELS = 1;
    private static final int DEFAULT_PORT = 9880;
    private static final long WARN_INTERVAL_MS = 10_000L;
    private static final Duration HEALTH_TIMEOUT = Duration.ofMillis(1500);
    private static final Duration CONTROL_TIMEOUT = Duration.ofSeconds(10);
    private static final Duration SPEECH_TIMEOUT = Duration.ofSeconds(60);
    private static final long PREPARE_TIMEOUT_MS = 30_000L;
    private static final long PREPARE_POLL_MS = 250L;
    private static final double DEFAULT_INTENSITY = 0.6;
    private static final int MAX_ERROR_BODY_BYTES = 8192;

    public interface AudioSink {
        void playPcmStream(
            InputStream pcmStream,
            int sampleRate,
            int channels,
            DoubleSupplier volumeSupplier,
            BooleanSupplier cancelled
        ) throws IOException;

        void playWavBytes(
            byte[] wavBytes,
            DoubleSupplier volumeSupplier,
            BooleanSupplier cancelled
        ) throws IOException;

        void stopActive();
    }

    public record StatusSnapshot(
        boolean enabled,
        boolean autoStart,
        boolean serviceHealthy,
        boolean managedByMod,
        boolean voiceReady,
        String baseUrl,
        String voiceProfile,
        float volume,
        int queuedCount,
        String lastError
    ) {}

    private record SpeakRequest(
        String text,
        @Nullable String emotion,
        @Nullable Double intensity,
        long cancelGen
    ) {}

    private record SpeechResponse(
        int status,
        HttpHeaders headers,
        @Nullable InputStream stream,
        @Nullable byte[] bytes,
        String errorBody
    ) implements AutoCloseable {
        @Override
        public void close() {
            if (stream != null) {
                try {
                    stream.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    private final HomePaths homePaths;
    private final DoubleSupplier externalVolumeMultiplier;
    private final AudioSink audioSink;
    private final HttpClient httpClient;

    private final Object lifecycleLock = new Object();
    private final Object queueLock = new Object();
    private final ExecutorService lifecycleExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "GeminiOVO-TTS-Lifecycle");
        t.setDaemon(true);
        return t;
    });
    private final Deque<SpeakRequest> queue = new ArrayDeque<>();
    private final AtomicLong sessionGen = new AtomicLong(0);
    private final AtomicLong cancelGen = new AtomicLong(0);
    private final AtomicLong lastWarnMs = new AtomicLong(0);

    private volatile TtsConfig config;
    private volatile boolean sessionActive = false;
    private volatile boolean starting = false;
    @Nullable private volatile CountDownLatch startupLatch = null;
    private volatile boolean serviceHealthy = false;
    private volatile boolean managedByMod = false;
    private volatile boolean voiceReady = false;
    private volatile String lastError = "";
    @Nullable private Process managedProcess = null;
    @Nullable private Future<?> activeStartupFuture = null;
    @Nullable private Future<?> pendingStopFuture = null;
    @Nullable private Thread workerThread = null;

    public AnifLiveTtsEngine(
        HomePaths homePaths,
        DoubleSupplier externalVolumeMultiplier,
        AudioSink audioSink
    ) {
        this.homePaths = homePaths;
        this.externalVolumeMultiplier = externalVolumeMultiplier != null ? externalVolumeMultiplier : () -> 1.0;
        this.audioSink = audioSink;
        this.httpClient = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(3))
            .build();
        this.config = TtsConfig.loadOrCreate(homePaths.ttsConfigFile());
    }

    public static AudioSink systemAudioSink() {
        return new SystemAudioSink();
    }

    public static String sanitizeText(@Nullable String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        return raw.replaceAll("\u00A7.", "").replaceAll("\\s+", " ").trim();
    }

    public static String detectLanguage(String text, @Nullable String configuredLanguage) {
        if (configuredLanguage != null) {
            String normalized = configuredLanguage.trim().toLowerCase(Locale.ROOT);
            if (CANONICAL_LANGUAGES.contains(normalized)) {
                return normalized;
            }
        }
        if (text == null || text.isEmpty()) {
            return "en";
        }
        boolean hasHangul = false;
        boolean hasCjk = false;
        for (int i = 0; i < text.length(); ) {
            int cp = text.codePointAt(i);
            i += Character.charCount(cp);
            if (isJapaneseKana(cp)) {
                return "ja";
            }
            if (isHangul(cp)) {
                hasHangul = true;
            } else if (isCjkIdeograph(cp)) {
                hasCjk = true;
            }
        }
        if (hasHangul) {
            return "ko";
        }
        if (hasCjk) {
            return "zh";
        }
        return "en";
    }

    private TtsConfig refreshConfig() {
        TtsConfig next = TtsConfig.loadOrCreate(homePaths.ttsConfigFile());
        this.config = next;
        return next;
    }

    public void reloadConfig() {
        TtsConfig prev = this.config;
        TtsConfig next = refreshConfig();
        if (prev.enabled() && !next.enabled()) {
            cancelSpeaking();
            return;
        }
        if (!prev.enabled() && next.enabled() && sessionActive && !serviceHealthy && !starting) {
            startSessionWithConfig(next);
        }
    }

    public void startSession() {
        TtsConfig cfg = refreshConfig();
        if (!cfg.enabled()) {
            sessionActive = true;
            return;
        }
        startSessionWithConfig(cfg);
    }

    private void startSessionWithConfig(TtsConfig cfg) {
        long myGen;
        CountDownLatch latch = new CountDownLatch(1);
        Future<?> prevStartup;
        synchronized (lifecycleLock) {
            if (startupLatch != null) {
                startupLatch.countDown();
            }
            prevStartup = activeStartupFuture;
            myGen = sessionGen.incrementAndGet();
            sessionActive = true;
            starting = true;
            startupLatch = latch;
            activeStartupFuture = lifecycleExecutor.submit(() -> runStartup(myGen, cfg, latch));
        }
        if (prevStartup != null) {
            prevStartup.cancel(true);
        }
    }

    private void runStartup(long myGen, TtsConfig cfg, CountDownLatch latch) {
        Thread.interrupted();
        try {
            if (!isCurrentSession(myGen)) {
                return;
            }
            if (probeHealth(cfg.baseUrl())) {
                if (!isCurrentSession(myGen)) {
                    return;
                }
                if (cfg.autoPrepareReferences() && !cfg.voiceProfile().isBlank()) {
                    ensureVoicePrepared(cfg.voiceProfile(), null, false);
                }
                synchronized (lifecycleLock) {
                    if (!isCurrentSession(myGen)) {
                        voiceReady = false;
                        return;
                    }
                    serviceHealthy = true;
                    managedByMod = false;
                    lastError = "";
                }
                return;
            }

            if (!cfg.autoStart()) {
                lastError = "AnifLive-TTS service unavailable (autoStart disabled)";
                return;
            }

            if (cfg.anifliveDir().isBlank()) {
                lastError = "AnifLive-TTS directory not configured (set anifliveDir or ANIFLIVE_TTS_DIR)";
                logWarnRateLimited(lastError, null);
                return;
            }

            Path dir = Path.of(cfg.anifliveDir());
            Path exe = dir.resolve(".venv").resolve("Scripts").resolve("aniflive-tts.exe");
            if (!Files.isRegularFile(exe)) {
                lastError = "AnifLive-TTS executable not found: " + exe;
                logWarnRateLimited(lastError, null);
                return;
            }

            HostPort hp = parseHostPort(cfg.baseUrl());
            String modelDirName = cfg.model().isBlank() ? "shared-v2proplus" : cfg.model();
            Path modelPackage = dir.resolve("models").resolve(modelDirName);
            Path sharedDir = dir.resolve("models").resolve("shared");
            Path cacheDir = dir.resolve("data").resolve("cache");
            Path voiceDir = dir.resolve("data").resolve("voices");
            Path sourceDir = dir.resolve("minimal_inference");
            Path logsDir = homePaths.logsDir();

            Files.createDirectories(cacheDir);
            Files.createDirectories(voiceDir);
            Files.createDirectories(logsDir);
            Path logFile = logsDir.resolve("aniflive-tts.log");

            ProcessBuilder pb = new ProcessBuilder(
                exe.toString(),
                "serve",
                "--model-package", modelPackage.toString(),
                "--shared-dir", sharedDir.toString(),
                "--host", hp.host,
                "--port", String.valueOf(hp.port)
            );
            pb.directory(dir.toFile());
            pb.redirectErrorStream(true);
            pb.redirectOutput(ProcessBuilder.Redirect.appendTo(logFile.toFile()));
            var env = pb.environment();
            env.put("ANIFLIVE_TTS_MODEL_PACKAGE", modelPackage.toString());
            env.put("ANIFLIVE_TTS_SHARED_DIR", sharedDir.toString());
            env.put("ANIFLIVE_TTS_CACHE_DIR", cacheDir.toString());
            env.put("ANIFLIVE_TTS_VOICE_DIR", voiceDir.toString());
            env.put("ANIFLIVE_TTS_SOURCE_DIR", sourceDir.toString());

            Process proc;
            synchronized (lifecycleLock) {
                if (!isCurrentSession(myGen)) {
                    return;
                }
                if (managedProcess != null && managedProcess.isAlive()) {
                    proc = managedProcess;
                } else {
                    proc = pb.start();
                    managedProcess = proc;
                    managedByMod = true;
                    serviceHealthy = false;
                    voiceReady = false;
                }
            }

            long deadline = System.currentTimeMillis() + cfg.startupTimeoutSec() * 1000L;
            while (System.currentTimeMillis() < deadline && isCurrentSession(myGen)) {
                if (!proc.isAlive()) {
                    synchronized (lifecycleLock) {
                        if (managedProcess == proc) {
                            managedProcess = null;
                            managedByMod = false;
                            serviceHealthy = false;
                            voiceReady = false;
                        }
                    }
                    lastError = "AnifLive-TTS exited prematurely (code=" + proc.exitValue() + ")";
                    logWarnRateLimited(lastError, null);
                    return;
                }
                if (probeHealth(cfg.baseUrl())) {
                    if (!isCurrentSession(myGen)) {
                        return;
                    }
                    if (cfg.autoPrepareReferences() && !cfg.voiceProfile().isBlank()) {
                        ensureVoicePrepared(cfg.voiceProfile(), null, false);
                    }
                    synchronized (lifecycleLock) {
                        if (!isCurrentSession(myGen)) {
                            voiceReady = false;
                            return;
                        }
                        serviceHealthy = true;
                        lastError = "";
                    }
                    return;
                }
                try {
                    Thread.sleep(1000L);
                } catch (InterruptedException e) {
                    return;
                }
            }

            if (isCurrentSession(myGen)) {
                lastError = "Timed out waiting for AnifLive-TTS /health";
                logWarnRateLimited(lastError, null);
            }
        } catch (Exception e) {
            if (isCurrentSession(myGen)) {
                lastError = "Failed to start AnifLive-TTS: " + e.getMessage();
                logWarnRateLimited(lastError, e);
            }
        } finally {
            synchronized (lifecycleLock) {
                if (sessionGen.get() == myGen) {
                    starting = false;
                    if (startupLatch == latch) {
                        startupLatch = null;
                    }
                    activeStartupFuture = null;
                }
            }
            latch.countDown();
        }
    }

    public boolean ensureVoicePrepared(
        String voiceProfile,
        @Nullable String emotionOrRefId,
        boolean forcePrepare
    ) {
        if (voiceProfile == null || voiceProfile.isBlank()) {
            voiceReady = false;
            return false;
        }
        String baseUrl = this.config.baseUrl();
        String encodedVoice = encodePathSegment(voiceProfile.trim());
        try {
            JsonObject voiceObj = getJsonObject(baseUrl + "/v1/voices/" + encodedVoice, CONTROL_TIMEOUT);
            if (voiceObj == null) {
                voiceReady = false;
                return false;
            }
            String defaultRefId = readString(voiceObj, "default_reference_id");
            JsonObject refsObj = getJsonObject(baseUrl + "/v1/voices/" + encodedVoice + "/references", CONTROL_TIMEOUT);
            JsonArray data = (refsObj != null && refsObj.has("data") && refsObj.get("data").isJsonArray())
                ? refsObj.getAsJsonArray("data")
                : new JsonArray();

            String emoKey = (emotionOrRefId != null) ? emotionOrRefId.trim() : "";
            boolean hasEmotion = !emoKey.isEmpty() && !"neutral".equalsIgnoreCase(emoKey);
            List<JsonObject> emoRefs = hasEmotion ? findEmotionRefs(data, emoKey) : List.of();
            boolean hasDistinctEmoRef = false;
            for (JsonObject emoRef : emoRefs) {
                String emoRefId = readString(emoRef, "id");
                if (emoRefId != null && !emoRefId.isBlank() && !emoRefId.equals(defaultRefId)) {
                    hasDistinctEmoRef = true;
                    break;
                }
            }

            boolean defaultReady = false;
            if (defaultRefId != null && !defaultRefId.isBlank()) {
                JsonObject defaultRef = findRefById(data, defaultRefId);
                String state = defaultRef != null ? readString(defaultRef, "prepare_state") : null;
                boolean defaultIsReady = "ready".equalsIgnoreCase(state);
                boolean shouldPrepareDefault = !defaultIsReady || (forcePrepare && !hasDistinctEmoRef);
                if (shouldPrepareDefault) {
                    defaultReady = prepareAndPoll(baseUrl, encodedVoice, defaultRefId);
                } else {
                    defaultReady = true;
                }
            }
            voiceReady = defaultReady;

            if (hasDistinctEmoRef) {
                for (JsonObject emoRef : emoRefs) {
                    String emoRefId = readString(emoRef, "id");
                    if (emoRefId == null || emoRefId.isBlank() || emoRefId.equals(defaultRefId)) {
                        continue;
                    }
                    String emoState = readString(emoRef, "prepare_state");
                    if (forcePrepare || !"ready".equalsIgnoreCase(emoState)) {
                        prepareAndPoll(baseUrl, encodedVoice, emoRefId);
                    }
                }
            }
            return defaultReady;
        } catch (Exception e) {
            voiceReady = false;
            lastError = "Voice prepare failed: " + e.getMessage();
            logWarnRateLimited(lastError, e);
            return false;
        }
    }

    private boolean prepareAndPoll(String baseUrl, String encodedVoice, String refId) {
        String encodedRef = encodePathSegment(refId);
        String refUrl = baseUrl + "/v1/voices/" + encodedVoice + "/references/" + encodedRef;
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(refUrl + "/prepare"))
                .timeout(CONTROL_TIMEOUT)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build();
            HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (resp.statusCode() >= 400) {
                lastError = "Prepare reference HTTP " + resp.statusCode();
                return false;
            }
            String initialState = parsePrepareState(resp.body());
            if ("ready".equalsIgnoreCase(initialState)) {
                return true;
            }
            if ("failed".equalsIgnoreCase(initialState)) {
                return false;
            }
        } catch (Exception e) {
            lastError = "Prepare request error: " + e.getMessage();
            return false;
        }

        long deadline = System.currentTimeMillis() + PREPARE_TIMEOUT_MS;
        while (System.currentTimeMillis() < deadline) {
            try {
                JsonObject statusObj = getJsonObject(refUrl, CONTROL_TIMEOUT);
                String state = statusObj != null ? readString(statusObj, "prepare_state") : null;
                if ("ready".equalsIgnoreCase(state)) {
                    return true;
                }
                if ("failed".equalsIgnoreCase(state)) {
                    return false;
                }
                Thread.sleep(PREPARE_POLL_MS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            } catch (Exception e) {
                lastError = "Prepare poll error: " + e.getMessage();
                return false;
            }
        }
        return false;
    }

    public void stopSession() {
        Future<?> stopFut = stopSessionAsync();
        if (stopFut != null && isShutdownHookThread()) {
            awaitStopFuture(stopFut, 15_000L);
        }
    }

    public void stopSessionBlocking(long timeoutMs) {
        Future<?> stopFut = stopSessionAsync();
        if (stopFut != null) {
            awaitStopFuture(stopFut, Math.max(100L, timeoutMs));
        }
    }

    @Nullable
    private Future<?> stopSessionAsync() {
        boolean sendRemoteCancel;
        Process proc;
        boolean wasManaged;
        CountDownLatch latch;
        Future<?> prevStartup;
        Future<?> stopFut;
        synchronized (lifecycleLock) {
            sessionGen.incrementAndGet();
            sessionActive = false;
            proc = managedProcess;
            wasManaged = managedByMod;
            sendRemoteCancel = !wasManaged && serviceHealthy;
            latch = startupLatch;
            startupLatch = null;
            prevStartup = activeStartupFuture;
            activeStartupFuture = null;
            starting = false;
            managedProcess = null;
            managedByMod = false;
            serviceHealthy = false;
            voiceReady = false;
            if (wasManaged && proc != null) {
                final Process toTerminate = proc;
                stopFut = lifecycleExecutor.submit(() -> {
                    Thread.interrupted();
                    terminateManagedProcess(toTerminate);
                });
                pendingStopFuture = stopFut;
            } else {
                stopFut = pendingStopFuture;
            }
        }
        if (prevStartup != null) {
            prevStartup.cancel(true);
        }
        if (latch != null) {
            latch.countDown();
        }

        cancelSpeakingInternal(sendRemoteCancel);
        return stopFut;
    }

    public void restartManagedServer() {
        if (!sessionActive) {
            return;
        }
        TtsConfig cfg = refreshConfig();
        boolean sendRemoteCancel;
        CountDownLatch oldLatch;
        Future<?> prevStartup;
        synchronized (lifecycleLock) {
            if (!sessionActive) {
                return;
            }
            Process proc = managedProcess;
            boolean wasManaged = managedByMod;
            sendRemoteCancel = !wasManaged && serviceHealthy;
            oldLatch = startupLatch;
            startupLatch = null;
            prevStartup = activeStartupFuture;
            activeStartupFuture = null;
            starting = false;
            managedProcess = null;
            managedByMod = false;
            serviceHealthy = false;
            voiceReady = false;
            long myGen = sessionGen.incrementAndGet();
            if (wasManaged && proc != null) {
                final Process toTerminate = proc;
                pendingStopFuture = lifecycleExecutor.submit(() -> {
                    Thread.interrupted();
                    terminateManagedProcess(toTerminate);
                });
            }
            if (cfg.enabled()) {
                CountDownLatch newLatch = new CountDownLatch(1);
                starting = true;
                startupLatch = newLatch;
                activeStartupFuture = lifecycleExecutor.submit(() -> runStartup(myGen, cfg, newLatch));
            }
        }
        if (prevStartup != null) {
            prevStartup.cancel(true);
        }
        if (oldLatch != null) {
            oldLatch.countDown();
        }
        cancelSpeakingInternal(sendRemoteCancel);
    }

    private static boolean isShutdownHookThread() {
        String name = Thread.currentThread().getName();
        return name != null && name.contains("Shutdown");
    }

    private static void awaitStopFuture(Future<?> future, long timeoutMs) {
        try {
            future.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception ignored) {
        }
    }

    public void enqueueSpeak(String text, @Nullable String emotion, @Nullable Double intensity) {
        String sanitized = sanitizeText(text);
        if (sanitized.isEmpty() || !this.config.enabled()) {
            return;
        }
        String normEmotion = null;
        if (emotion != null) {
            String trimmed = emotion.trim();
            if (!trimmed.isEmpty() && !"neutral".equalsIgnoreCase(trimmed)) {
                normEmotion = trimmed;
            }
        }
        Double normIntensity = null;
        if (normEmotion != null) {
            double raw = (intensity != null && Double.isFinite(intensity)) ? intensity : DEFAULT_INTENSITY;
            normIntensity = clampDouble(raw, 0.0, 1.0);
        }

        long gen = cancelGen.get();
        synchronized (queueLock) {
            while (queue.size() >= MAX_QUEUE_SIZE) {
                queue.pollFirst();
            }
            queue.addLast(new SpeakRequest(sanitized, normEmotion, normIntensity, gen));
            ensureWorkerStartedLocked();
            queueLock.notifyAll();
        }
    }

    public void cancelSpeaking() {
        cancelSpeakingInternal(serviceHealthy);
    }

    private void cancelSpeakingInternal(boolean sendRemoteCancel) {
        cancelGen.incrementAndGet();
        synchronized (queueLock) {
            queue.clear();
        }
        audioSink.stopActive();
        if (sendRemoteCancel) {
            sendCancelAsync(this.config.baseUrl());
        }
    }

    public StatusSnapshot status() {
        TtsConfig cfg = this.config;
        int queued;
        synchronized (queueLock) {
            queued = queue.size();
        }
        return new StatusSnapshot(
            cfg.enabled(),
            cfg.autoStart(),
            serviceHealthy,
            managedByMod,
            voiceReady,
            cfg.baseUrl(),
            cfg.voiceProfile(),
            cfg.volume(),
            queued,
            lastError
        );
    }

    private void ensureWorkerStartedLocked() {
        if (workerThread != null && workerThread.isAlive()) {
            return;
        }
        Thread t = new Thread(this::workerLoop, "GeminiOVO-TTS-Worker");
        t.setDaemon(true);
        workerThread = t;
        t.start();
    }

    private void workerLoop() {
        while (true) {
            SpeakRequest req;
            synchronized (queueLock) {
                while (queue.isEmpty()) {
                    try {
                        queueLock.wait();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                req = queue.pollFirst();
            }
            if (req != null) {
                try {
                    processSpeak(req);
                } catch (Exception e) {
                    lastError = "Speech error: " + e.getMessage();
                    logWarnRateLimited(lastError, e);
                }
            }
        }
    }

    private void processSpeak(SpeakRequest req) {
        TtsConfig cfg = this.config;
        if (!cfg.enabled() || isCancelled(req.cancelGen)) {
            return;
        }
        boolean waitedForStartup = false;
        if (!serviceHealthy) {
            CountDownLatch latch = this.startupLatch;
            if (starting && latch != null && !isCancelled(req.cancelGen)) {
                waitedForStartup = true;
                long waitMs = Math.min(cfg.startupTimeoutSec() * 1000L, 60_000L);
                long deadline = System.currentTimeMillis() + waitMs;
                while (starting && !serviceHealthy && !isCancelled(req.cancelGen) && this.config.enabled()) {
                    long remaining = deadline - System.currentTimeMillis();
                    if (remaining <= 0L) {
                        break;
                    }
                    try {
                        latch.await(Math.min(remaining, 200L), TimeUnit.MILLISECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                }
                cfg = this.config;
                if (!cfg.enabled() || isCancelled(req.cancelGen)) {
                    return;
                }
            }
            if (!serviceHealthy) {
                if (!probeHealth(cfg.baseUrl())) {
                    lastError = "AnifLive-TTS service unavailable";
                    logWarnRateLimited(lastError, null);
                    return;
                }
                serviceHealthy = true;
                lastError = "";
            }
        }
        if (waitedForStartup) {
            synchronized (queueLock) {
                if (!queue.isEmpty()) {
                    while (queue.size() > 1) {
                        queue.pollFirst();
                    }
                    return;
                }
            }
        }

        String model = cfg.model().isBlank() ? fetchFirstModel(cfg.baseUrl()) : cfg.model();
        String language = detectLanguage(req.text, cfg.language());

        boolean preparedRetried = false;
        boolean neutralRetried = false;

        while (!isCancelled(req.cancelGen)) {
            boolean includeExpression = req.emotion != null && !neutralRetried;
            JsonObject payload = buildSpeechPayload(cfg, model, req.text, language, includeExpression ? req.emotion : null, req.intensity);

            SpeechResponse resp;
            try {
                resp = postSpeech(cfg.baseUrl() + "/v1/audio/speech", payload.toString(), cfg.stream());
            } catch (Exception e) {
                serviceHealthy = false;
                lastError = "Speech request failed: " + e.getMessage();
                logWarnRateLimited(lastError, e);
                return;
            }

            try (SpeechResponse closed = resp) {
                if (isCancelled(req.cancelGen)) {
                    return;
                }
                if (closed.status == 200) {
                    lastError = "";
                    DoubleSupplier volumeSupplier = () -> clampDouble(
                        this.config.volume() * externalVolumeMultiplier.getAsDouble(),
                        TtsConfig.MIN_VOLUME,
                        TtsConfig.MAX_VOLUME
                    );
                    BooleanSupplier cancelledSupplier = () -> isCancelled(req.cancelGen);
                    try {
                        if (cfg.stream()) {
                            if (closed.stream == null) {
                                lastError = "Empty PCM stream";
                                return;
                            }
                            int sampleRate = parseHeaderInt(closed.headers, "X-TTS-Sample-Rate", DEFAULT_SAMPLE_RATE);
                            int channels = parseHeaderInt(closed.headers, "X-TTS-Channels", DEFAULT_CHANNELS);
                            audioSink.playPcmStream(closed.stream, sampleRate, channels, volumeSupplier, cancelledSupplier);
                        } else {
                            byte[] wav = closed.bytes != null ? closed.bytes : new byte[0];
                            audioSink.playWavBytes(wav, volumeSupplier, cancelledSupplier);
                        }
                    } catch (IOException e) {
                        if (!isCancelled(req.cancelGen)) {
                            lastError = "Audio playback failed: " + e.getMessage();
                            logWarnRateLimited(lastError, e);
                        }
                    }
                    return;
                }

                if (closed.status == 409 && !preparedRetried) {
                    preparedRetried = true;
                    ensureVoicePrepared(cfg.voiceProfile(), includeExpression ? req.emotion : null, true);
                    continue;
                }

                if (includeExpression && !neutralRetried && isEmotionFallbackStatus(closed.status)) {
                    neutralRetried = true;
                    logWarnRateLimited("TTS emotion '" + req.emotion + "' returned HTTP " + closed.status + "; retrying neutral", null);
                    continue;
                }

                String detail = closed.errorBody.isEmpty() ? "" : ": " + closed.errorBody;
                lastError = "Speech HTTP " + closed.status + detail;
                logWarnRateLimited(lastError, null);
                return;
            }
        }
    }

    private JsonObject buildSpeechPayload(
        TtsConfig cfg,
        String model,
        String text,
        String language,
        @Nullable String emotion,
        @Nullable Double intensity
    ) {
        JsonObject payload = new JsonObject();
        payload.addProperty("model", model);
        payload.addProperty("voice_profile", cfg.voiceProfile());
        payload.addProperty("text", text);
        payload.addProperty("language", language);
        payload.addProperty("stream", cfg.stream());
        if (emotion != null) {
            JsonObject expression = new JsonObject();
            expression.addProperty("enabled", true);
            expression.addProperty("profile", emotion);
            expression.addProperty("intensity", intensity != null ? intensity : DEFAULT_INTENSITY);
            payload.add("expression", expression);
        }
        return payload;
    }

    private SpeechResponse postSpeech(String url, String jsonBody, boolean stream) throws IOException, InterruptedException {
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
            .timeout(SPEECH_TIMEOUT)
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(jsonBody, StandardCharsets.UTF_8))
            .build();
        if (stream) {
            HttpResponse<InputStream> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofInputStream());
            if (resp.statusCode() == 200) {
                return new SpeechResponse(200, resp.headers(), resp.body(), null, "");
            }
            try (InputStream err = resp.body()) {
                return new SpeechResponse(resp.statusCode(), resp.headers(), null, null, readSnippet(err));
            }
        }
        HttpResponse<byte[]> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofByteArray());
        if (resp.statusCode() == 200) {
            return new SpeechResponse(200, resp.headers(), null, resp.body(), "");
        }
        String snippet = resp.body() != null
            ? new String(resp.body(), 0, Math.min(resp.body().length, MAX_ERROR_BODY_BYTES), StandardCharsets.UTF_8).trim()
            : "";
        return new SpeechResponse(resp.statusCode(), resp.headers(), null, null, snippet);
    }

    private boolean probeHealth(String baseUrl) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/health"))
                .timeout(HEALTH_TIMEOUT)
                .GET()
                .build();
            HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if (resp.statusCode() != 200) {
                return false;
            }
            JsonElement parsed = JsonParser.parseString(resp.body());
            if (!parsed.isJsonObject()) {
                return false;
            }
            JsonElement ready = parsed.getAsJsonObject().get("ready");
            return ready != null && ready.isJsonPrimitive() && ready.getAsJsonPrimitive().isBoolean() && ready.getAsBoolean();
        } catch (Exception e) {
            return false;
        }
    }

    private String fetchFirstModel(String baseUrl) {
        try {
            JsonObject obj = getJsonObject(baseUrl + "/v1/models", CONTROL_TIMEOUT);
            if (obj != null && obj.has("data") && obj.get("data").isJsonArray()) {
                JsonArray arr = obj.getAsJsonArray("data");
                if (!arr.isEmpty() && arr.get(0).isJsonObject()) {
                    String id = readString(arr.get(0).getAsJsonObject(), "id");
                    if (id != null && !id.isBlank()) {
                        return id;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return "shared-v2proplus";
    }

    @Nullable
    private JsonObject getJsonObject(String url, Duration timeout) throws IOException, InterruptedException {
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
            .timeout(timeout)
            .GET()
            .build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        if (resp.statusCode() != 200) {
            return null;
        }
        JsonElement parsed = JsonParser.parseString(resp.body());
        return parsed.isJsonObject() ? parsed.getAsJsonObject() : null;
    }

    private void sendCancelAsync(String baseUrl) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/v1/audio/cancel"))
                .timeout(HEALTH_TIMEOUT)
                .POST(HttpRequest.BodyPublishers.noBody())
                .build();
            httpClient.sendAsync(req, HttpResponse.BodyHandlers.discarding())
                .exceptionally(ex -> null);
        } catch (Exception ignored) {
        }
    }

    private void terminateManagedProcess(Process proc) {
        try {
            proc.descendants().forEach(ProcessHandle::destroy);
        } catch (Exception ignored) {
        }
        try {
            proc.destroy();
        } catch (Exception ignored) {
        }
        boolean exited = false;
        try {
            exited = proc.waitFor(5, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (!exited && proc.isAlive()) {
            if (isWindows()) {
                try {
                    Process killer = new ProcessBuilder("taskkill", "/PID", String.valueOf(proc.pid()), "/T", "/F")
                        .redirectErrorStream(true)
                        .start();
                    killer.waitFor(5, TimeUnit.SECONDS);
                } catch (Exception ignored) {
                }
            }
            try {
                proc.descendants().forEach(ProcessHandle::destroyForcibly);
            } catch (Exception ignored) {
            }
            proc.destroyForcibly();
            try {
                proc.waitFor(2, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private boolean isCurrentSession(long myGen) {
        return sessionActive && sessionGen.get() == myGen;
    }

    private boolean isCancelled(long requestGen) {
        return cancelGen.get() != requestGen;
    }

    private void logWarnRateLimited(String message, @Nullable Throwable error) {
        long now = System.currentTimeMillis();
        long prev = lastWarnMs.get();
        if (now - prev >= WARN_INTERVAL_MS && lastWarnMs.compareAndSet(prev, now)) {
            if (error != null) {
                LOGGER.warn("[TTS] {}", message, error);
            } else {
                LOGGER.warn("[TTS] {}", message);
            }
        }
    }

    private static boolean isEmotionFallbackStatus(int status) {
        return status == 400 || status == 404 || status == 409 || status == 422;
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
    }

    private static boolean isJapaneseKana(int cp) {
        return (cp >= 0x3040 && cp <= 0x309F)
            || (cp >= 0x30A0 && cp <= 0x30FF)
            || (cp >= 0x31F0 && cp <= 0x31FF)
            || (cp >= 0xFF65 && cp <= 0xFF9F);
    }

    private static boolean isHangul(int cp) {
        return (cp >= 0xAC00 && cp <= 0xD7AF)
            || (cp >= 0x1100 && cp <= 0x11FF)
            || (cp >= 0x3130 && cp <= 0x318F);
    }

    private static boolean isCjkIdeograph(int cp) {
        return (cp >= 0x4E00 && cp <= 0x9FFF)
            || (cp >= 0x3400 && cp <= 0x4DBF)
            || (cp >= 0xF900 && cp <= 0xFAFF)
            || (cp >= 0x20000 && cp <= 0x2EBEF);
    }

    private static String encodePathSegment(String segment) {
        return URLEncoder.encode(segment, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private record HostPort(String host, int port) {}

    private static HostPort parseHostPort(String baseUrl) {
        try {
            URI uri = URI.create(baseUrl);
            String host = uri.getHost();
            int port = uri.getPort();
            return new HostPort(
                (host == null || host.isBlank()) ? "127.0.0.1" : host,
                port > 0 ? port : DEFAULT_PORT
            );
        } catch (Exception e) {
            return new HostPort("127.0.0.1", DEFAULT_PORT);
        }
    }

    @Nullable
    private static JsonObject findRefById(JsonArray data, String id) {
        for (JsonElement el : data) {
            if (!el.isJsonObject()) continue;
            JsonObject obj = el.getAsJsonObject();
            if (id.equals(readString(obj, "id"))) {
                return obj;
            }
        }
        return null;
    }

    private static List<JsonObject> findEmotionRefs(JsonArray data, String key) {
        List<JsonObject> matches = new ArrayList<>();
        for (JsonElement el : data) {
            if (!el.isJsonObject()) continue;
            JsonObject obj = el.getAsJsonObject();
            String transcript = readString(obj, "transcript");
            if (transcript == null || transcript.isBlank()) continue;
            String id = readString(obj, "id");
            String emotionId = readString(obj, "emotion_id");
            if (key.equals(id) || key.equalsIgnoreCase(emotionId)) {
                matches.add(obj);
            }
        }
        return matches;
    }

    @Nullable
    private static String parsePrepareState(String body) {
        if (body == null || body.isBlank()) {
            return null;
        }
        try {
            JsonElement parsed = JsonParser.parseString(body);
            if (!parsed.isJsonObject()) return null;
            return readString(parsed.getAsJsonObject(), "prepare_state");
        } catch (Exception e) {
            return null;
        }
    }

    @Nullable
    private static String readString(JsonObject obj, String key) {
        JsonElement el = obj.get(key);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            return null;
        }
        return el.getAsString();
    }

    private static int parseHeaderInt(HttpHeaders headers, String name, int fallback) {
        var opt = headers.firstValue(name);
        if (opt.isEmpty()) {
            return fallback;
        }
        try {
            int val = Integer.parseInt(opt.get().trim());
            return val > 0 ? val : fallback;
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private static String readSnippet(@Nullable InputStream in) throws IOException {
        if (in == null) {
            return "";
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[1024];
        int total = 0;
        int n;
        while (total < MAX_ERROR_BODY_BYTES && (n = in.read(buf, 0, Math.min(buf.length, MAX_ERROR_BODY_BYTES - total))) != -1) {
            out.write(buf, 0, n);
            total += n;
        }
        return out.toString(StandardCharsets.UTF_8).trim();
    }

    private static double clampDouble(double value, double min, double max) {
        if (!Double.isFinite(value)) {
            return min;
        }
        return Math.max(min, Math.min(max, value));
    }

    private static final class SystemAudioSink implements AudioSink {
        private volatile SourceDataLine activeLine;
        private volatile InputStream activeStream;

        @Override
        public void playPcmStream(
            InputStream pcmStream,
            int sampleRate,
            int channels,
            DoubleSupplier volumeSupplier,
            BooleanSupplier cancelled
        ) throws IOException {
            if (cancelled.getAsBoolean()) {
                return;
            }
            int safeChannels = Math.max(1, channels);
            int safeRate = Math.max(8000, sampleRate);
            int frameSize = safeChannels * 2;
            int chunkSize = Math.max(frameSize, (PCM_CHUNK_BYTES / frameSize) * frameSize);
            AudioFormat format = new AudioFormat(safeRate, 16, safeChannels, true, false);

            SourceDataLine line;
            try {
                line = AudioSystem.getSourceDataLine(format);
                line.open(format, Math.max(chunkSize * 4, frameSize * 64));
            } catch (LineUnavailableException | IllegalArgumentException e) {
                throw new IOException("Unable to open audio output line: " + e.getMessage(), e);
            }

            activeLine = line;
            activeStream = pcmStream;
            try {
                applyVolume(line, volumeSupplier.getAsDouble());
                line.start();
                byte[] buf = new byte[chunkSize];
                int carry = 0;
                while (!cancelled.getAsBoolean()) {
                    int n = pcmStream.read(buf, carry, buf.length - carry);
                    if (n == -1) {
                        break;
                    }
                    int total = carry + n;
                    int aligned = (total / frameSize) * frameSize;
                    if (aligned > 0) {
                        double vol = clampDouble(volumeSupplier.getAsDouble(), TtsConfig.MIN_VOLUME, TtsConfig.MAX_VOLUME);
                        applyVolume(line, vol);
                        if (vol > 0.001) {
                            line.write(buf, 0, aligned);
                        }
                    }
                    carry = total - aligned;
                    if (carry > 0) {
                        System.arraycopy(buf, aligned, buf, 0, carry);
                    }
                }
                if (cancelled.getAsBoolean()) {
                    line.stop();
                    line.flush();
                } else {
                    line.drain();
                }
            } finally {
                if (activeStream == pcmStream) {
                    activeStream = null;
                }
                if (activeLine == line) {
                    activeLine = null;
                }
                try {
                    line.stop();
                } catch (Exception ignored) {
                }
                try {
                    line.close();
                } catch (Exception ignored) {
                }
            }
        }

        @Override
        public void playWavBytes(
            byte[] wavBytes,
            DoubleSupplier volumeSupplier,
            BooleanSupplier cancelled
        ) throws IOException {
            if (wavBytes == null || wavBytes.length == 0 || cancelled.getAsBoolean()) {
                return;
            }
            try (AudioInputStream rawStream = AudioSystem.getAudioInputStream(new ByteArrayInputStream(wavBytes))) {
                AudioFormat src = rawStream.getFormat();
                AudioFormat target = new AudioFormat(
                    AudioFormat.Encoding.PCM_SIGNED,
                    src.getSampleRate(),
                    16,
                    Math.max(1, src.getChannels()),
                    Math.max(1, src.getChannels()) * 2,
                    src.getSampleRate(),
                    false
                );
                boolean needsConvert = src.getEncoding() != AudioFormat.Encoding.PCM_SIGNED
                    || src.getSampleSizeInBits() != 16
                    || src.isBigEndian();
                if (needsConvert) {
                    try (AudioInputStream pcmStream = AudioSystem.getAudioInputStream(target, rawStream)) {
                        playPcmStream(pcmStream, Math.round(target.getSampleRate()), target.getChannels(), volumeSupplier, cancelled);
                    }
                } else {
                    playPcmStream(rawStream, Math.round(src.getSampleRate()), src.getChannels(), volumeSupplier, cancelled);
                }
            } catch (UnsupportedAudioFileException | IllegalArgumentException e) {
                throw new IOException("Unsupported WAV audio: " + e.getMessage(), e);
            }
        }

        @Override
        public void stopActive() {
            InputStream stream = activeStream;
            activeStream = null;
            if (stream != null) {
                try {
                    stream.close();
                } catch (Exception ignored) {
                }
            }
            SourceDataLine line = activeLine;
            if (line != null) {
                try {
                    line.stop();
                    line.flush();
                } catch (Exception ignored) {
                }
            }
        }

        private static void applyVolume(SourceDataLine line, double rawVolume) {
            if (!line.isControlSupported(FloatControl.Type.MASTER_GAIN)) {
                return;
            }
            try {
                FloatControl gain = (FloatControl) line.getControl(FloatControl.Type.MASTER_GAIN);
                double clamped = clampDouble(rawVolume, TtsConfig.MIN_VOLUME, TtsConfig.MAX_VOLUME);
                float db = clamped <= 0.001 ? gain.getMinimum() : (float) (20.0 * Math.log10(clamped));
                gain.setValue(Math.max(gain.getMinimum(), Math.min(gain.getMaximum(), db)));
            } catch (IllegalArgumentException ignored) {
            }
        }
    }
}
