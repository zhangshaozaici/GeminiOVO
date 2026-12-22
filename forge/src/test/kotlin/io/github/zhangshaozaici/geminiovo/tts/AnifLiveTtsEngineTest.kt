package io.github.zhangshaozaici.geminiovo.tts

import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.function.BooleanSupplier
import java.util.function.DoubleSupplier

class AnifLiveTtsEngineTest {
    private data class RecordedPcm(
        val bytes: ByteArray,
        val sampleRate: Int,
        val channels: Int
    )

    private class FakeAudioSink(
        private val onStartStream: (() -> Unit)? = null,
        private val awaitCancel: Boolean = false
    ) : AnifLiveTtsEngine.AudioSink {
        val pcmCalls = CopyOnWriteArrayList<RecordedPcm>()
        val wavCalls = CopyOnWriteArrayList<ByteArray>()
        val stopCalls = AtomicInteger(0)
        val latch = CountDownLatch(1)

        override fun playPcmStream(
            pcmStream: InputStream,
            sampleRate: Int,
            channels: Int,
            volumeSupplier: DoubleSupplier,
            cancelled: BooleanSupplier
        ) {
            onStartStream?.invoke()
            if (awaitCancel) {
                val deadline = System.currentTimeMillis() + 3000L
                while (!cancelled.asBoolean && System.currentTimeMillis() < deadline) {
                    Thread.sleep(15L)
                }
                latch.countDown()
                return
            }
            val data = pcmStream.readAllBytes()
            pcmCalls.add(RecordedPcm(data, sampleRate, channels))
            latch.countDown()
        }

        override fun playWavBytes(
            wavBytes: ByteArray,
            volumeSupplier: DoubleSupplier,
            cancelled: BooleanSupplier
        ) {
            wavCalls.add(wavBytes)
            latch.countDown()
        }

        override fun stopActive() {
            stopCalls.incrementAndGet()
        }
    }

    private fun writeJson(ex: HttpExchange, status: Int, body: String) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.add("Content-Type", "application/json")
        ex.sendResponseHeaders(status, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun startServer(setup: (HttpServer) -> Unit): HttpServer {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        setup(server)
        server.start()
        return server
    }

    private fun baseUrl(server: HttpServer): String = "http://127.0.0.1:${server.address.port}"

    private fun writeConfig(home: HomePaths, config: TtsConfig) {
        TtsConfig.save(home.ttsConfigFile(), config)
    }

    @Test
    fun `tts config defaults merge clamp save and load`(@TempDir tempDir: Path) {
        val cfgFile = tempDir.resolve("nested").resolve("tts.json")
        val created = TtsConfig.loadOrCreate(cfgFile)
        assertTrue(Files.exists(cfgFile))
        assertEquals(TtsConfig.defaults(), created)
        assertEquals("http://127.0.0.1:9880", created.baseUrl())
        assertEquals(1.0f, created.volume())

        // Merge partial JSON with clamping & trailing slash trim
        Files.writeString(
            cfgFile,
            """{"baseUrl":"http://127.0.0.1:19880///","volume":9.0,"startupTimeoutSec":2,"autoStart":false}""",
            StandardCharsets.UTF_8
        )
        val merged = TtsConfig.loadOrCreate(cfgFile)
        assertEquals("http://127.0.0.1:19880", merged.baseUrl())
        assertEquals(1.5f, merged.volume())
        assertEquals(5, merged.startupTimeoutSec())
        assertFalse(merged.autoStart())
        assertTrue(merged.enabled())
        assertEquals("", merged.voiceProfile())
        assertEquals("shared-v2proplus", merged.model())

        val updated = merged.withEnabled(false).withVoiceProfile("custom").withVolume(-1.0f).withBaseUrl("http://127.0.0.1:9999/")
        TtsConfig.save(cfgFile, updated)
        val reloaded = TtsConfig.loadOrCreate(cfgFile)
        assertFalse(reloaded.enabled())
        assertEquals("custom", reloaded.voiceProfile())
        assertEquals(0.0f, reloaded.volume())
        assertEquals("http://127.0.0.1:9999", reloaded.baseUrl())
    }

    @Test
    fun `detectLanguage and sanitizeText handle minecraft codes and scripts`() {
        assertEquals("你好 世界", AnifLiveTtsEngine.sanitizeText("§a你好  §l世界\t\n "))
        assertEquals("", AnifLiveTtsEngine.sanitizeText("§c§r   "))
        assertEquals("yue", AnifLiveTtsEngine.detectLanguage("hello world", "yue"))
        assertEquals("en", AnifLiveTtsEngine.detectLanguage("你好", "EN"))
        assertEquals("ja", AnifLiveTtsEngine.detectLanguage("こんにちは世界", "auto"))
        assertEquals("ko", AnifLiveTtsEngine.detectLanguage("안녕하세요", "auto"))
        assertEquals("zh", AnifLiveTtsEngine.detectLanguage("早上好", "auto"))
        assertEquals("en", AnifLiveTtsEngine.detectLanguage("good morning", "auto"))
    }

    @Test
    fun `streaming pcm16 playback uses headers and canonical language`(@TempDir tempDir: Path) {
        val pcmBytes = byteArrayOf(1, 0, 2, 0, 3, 0, 4, 0)
        val capturedBody = CopyOnWriteArrayList<String>()
        val server = startServer { s ->
            s.createContext("/health") { ex -> writeJson(ex, 200, """{"ready":true}""") }
            s.createContext("/v1/audio/speech") { ex ->
                capturedBody.add(ex.requestBody.readAllBytes().toString(StandardCharsets.UTF_8))
                ex.responseHeaders.add("X-TTS-Sample-Rate", "24000")
                ex.responseHeaders.add("X-TTS-Channels", "2")
                ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                ex.responseBody.use { it.write(pcmBytes) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig.defaults().withAutoStart(false).withBaseUrl(baseUrl(server)).withVoiceProfile("sunny-girl"))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.enqueueSpeak("§e早上好！", "cheerful", 0.8)
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertEquals(1, sink.pcmCalls.size)
            assertArrayEquals(pcmBytes, sink.pcmCalls[0].bytes)
            assertEquals(24000, sink.pcmCalls[0].sampleRate)
            assertEquals(2, sink.pcmCalls[0].channels)

            val json = JsonParser.parseString(capturedBody[0]).asJsonObject
            assertEquals("zh", json.get("language").asString)
            assertTrue(json.get("stream").asBoolean)
            val expr = json.getAsJsonObject("expression")
            assertNotNull(expr)
            assertTrue(expr.get("enabled").asBoolean)
            assertEquals("cheerful", expr.get("profile").asString)
            assertEquals(0.8, expr.get("intensity").asDouble, 0.001)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `409 reference_not_ready triggers force prepare and retries once`(@TempDir tempDir: Path) {
        val speechCount = AtomicInteger(0)
        val prepareCount = AtomicInteger(0)
        val prepared = AtomicBoolean(false)
        val pcmBytes = byteArrayOf(5, 0, 6, 0)
        val server = startServer { s ->
            s.createContext("/health") { ex -> writeJson(ex, 200, """{"ready":true}""") }
            s.createContext("/v1/voices/sunny-girl") { ex ->
                writeJson(ex, 200, """{"default_reference_id":"ref-default"}""")
            }
            s.createContext("/v1/voices/sunny-girl/references") { ex ->
                val path = ex.requestURI.path
                when {
                    path.endsWith("/prepare") -> {
                        prepareCount.incrementAndGet()
                        prepared.set(true)
                        writeJson(ex, 200, """{"prepare_state":"ready"}""")
                    }
                    path.endsWith("/ref-default") -> {
                        val st = if (prepared.get()) "ready" else "pending"
                        writeJson(ex, 200, """{"id":"ref-default","prepare_state":"$st"}""")
                    }
                    else -> {
                        writeJson(ex, 200, """{"data":[{"id":"ref-default","prepare_state":"ready","transcript":"hi"}]}""")
                    }
                }
            }
            s.createContext("/v1/audio/speech") { ex ->
                ex.requestBody.readAllBytes()
                if (speechCount.incrementAndGet() == 1) {
                    writeJson(ex, 409, """{"error":"reference_not_ready"}""")
                } else {
                    ex.responseHeaders.add("X-TTS-Sample-Rate", "32000")
                    ex.responseHeaders.add("X-TTS-Channels", "1")
                    ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                    ex.responseBody.use { it.write(pcmBytes) }
                }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig.defaults().withAutoStart(false).withBaseUrl(baseUrl(server)).withVoiceProfile("sunny-girl"))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.enqueueSpeak("hello", null, null)
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertEquals(1, prepareCount.get())
            assertEquals(2, speechCount.get())
            assertEquals(1, sink.pcmCalls.size)
            assertArrayEquals(pcmBytes, sink.pcmCalls[0].bytes)
            assertTrue(engine.status().voiceReady())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `emotion 400 falls back to neutral speech request`(@TempDir tempDir: Path) {
        val bodies = CopyOnWriteArrayList<String>()
        val pcmBytes = byteArrayOf(7, 0, 8, 0)
        val server = startServer { s ->
            s.createContext("/health") { ex -> writeJson(ex, 200, """{"ready":true}""") }
            s.createContext("/v1/audio/speech") { ex ->
                val body = ex.requestBody.readAllBytes().toString(StandardCharsets.UTF_8)
                bodies.add(body)
                if (bodies.size == 1) {
                    writeJson(ex, 400, """{"error":"unknown expression"}""")
                } else {
                    ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                    ex.responseBody.use { it.write(pcmBytes) }
                }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig.defaults().withAutoStart(false).withBaseUrl(baseUrl(server)).withVoiceProfile("sunny-girl"))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.enqueueSpeak("hello there", "nonexistent_emotion", 0.9)
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertEquals(2, bodies.size)
            assertTrue(JsonParser.parseString(bodies[0]).asJsonObject.has("expression"))
            assertFalse(JsonParser.parseString(bodies[1]).asJsonObject.has("expression"))
            assertArrayEquals(pcmBytes, sink.pcmCalls[0].bytes)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `unreachable server degrades silently without launching process when autoStart false`(@TempDir tempDir: Path) {
        val closedPort = ServerSocket(0).use { it.localPort }
        val home = HomePaths(tempDir)
        writeConfig(home, TtsConfig.defaults().withAutoStart(false).withBaseUrl("http://127.0.0.1:$closedPort"))
        val sink = FakeAudioSink()
        val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
        engine.startSession()
        engine.enqueueSpeak("should skip", null, null)
        Thread.sleep(400L)
        val snap = engine.status()
        assertFalse(snap.serviceHealthy())
        assertFalse(snap.managedByMod())
        assertEquals(0, sink.pcmCalls.size)
        assertEquals(0, sink.wavCalls.size)
        engine.stopSession()
    }

    @Test
    fun `cancelSpeaking clears queue stops active audio and hits cancel endpoint`(@TempDir tempDir: Path) {
        val cancelHit = CountDownLatch(1)
        val streamStarted = CountDownLatch(1)
        val speechCalls = AtomicInteger(0)
        val server = startServer { s ->
            s.createContext("/health") { ex -> writeJson(ex, 200, """{"ready":true}""") }
            s.createContext("/v1/audio/cancel") { ex ->
                cancelHit.countDown()
                writeJson(ex, 200, """{"ok":true}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                ex.requestBody.readAllBytes()
                speechCalls.incrementAndGet()
                val data = ByteArray(16)
                ex.sendResponseHeaders(200, data.size.toLong())
                ex.responseBody.use { it.write(data) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig.defaults().withAutoStart(false).withBaseUrl(baseUrl(server)))
            val sink = FakeAudioSink(onStartStream = { streamStarted.countDown() }, awaitCancel = true)
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.enqueueSpeak("first line", null, null)
            assertTrue(streamStarted.await(5, TimeUnit.SECONDS))
            engine.enqueueSpeak("second line", null, null)
            engine.enqueueSpeak("third line", null, null)

            engine.cancelSpeaking()
            assertTrue(cancelHit.await(5, TimeUnit.SECONDS))
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertTrue(sink.stopCalls.get() >= 1)
            assertEquals(0, engine.status().queuedCount())
            Thread.sleep(200L)
            assertEquals(1, speechCalls.get())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `portable defaults avoid machine hardcodes and derive autoStart from env dir`() {
        val noDir = TtsConfig.defaultsForDir(null)
        assertEquals("", noDir.anifliveDir())
        assertEquals("", noDir.voiceProfile())
        assertFalse(noDir.autoStart())

        val blankDir = TtsConfig.defaultsForDir("   ")
        assertEquals("", blankDir.anifliveDir())
        assertFalse(blankDir.autoStart())

        val customDir = TtsConfig.defaultsForDir("/opt/aniflive-tts")
        assertEquals("/opt/aniflive-tts", customDir.anifliveDir())
        assertTrue(customDir.autoStart())
        assertEquals("", customDir.voiceProfile())
    }

    @Test
    fun `reloadConfig cancels on disable and starts session on enable when active and unhealthy`(@TempDir tempDir: Path) {
        val healthChecks = AtomicInteger(0)
        val cancelHit = CountDownLatch(1)
        val streamStarted = CountDownLatch(1)
        val server = startServer { s ->
            s.createContext("/health") { ex ->
                healthChecks.incrementAndGet()
                writeJson(ex, 200, """{"ready":true}""")
            }
            s.createContext("/v1/audio/cancel") { ex ->
                cancelHit.countDown()
                writeJson(ex, 200, """{"ok":true}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                ex.requestBody.readAllBytes()
                val data = ByteArray(16)
                ex.sendResponseHeaders(200, data.size.toLong())
                ex.responseBody.use { it.write(data) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            val base = baseUrl(server)
            val disabledCfg = TtsConfig(false, false, "", base, "custom-model", "v1", "auto", true, 1.0f, 10, false)
            writeConfig(home, disabledCfg)
            val sink = FakeAudioSink(onStartStream = { streamStarted.countDown() }, awaitCancel = true)
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)

            // Logging in while disabled keeps session active without probing yet
            engine.startSession()
            Thread.sleep(150L)
            assertFalse(engine.status().serviceHealthy())
            assertEquals(0, healthChecks.get())

            // Toggle on -> triggers startSession() and becomes healthy
            writeConfig(home, disabledCfg.withEnabled(true))
            engine.reloadConfig()
            val deadline = System.currentTimeMillis() + 3000L
            while (!engine.status().serviceHealthy() && System.currentTimeMillis() < deadline) {
                Thread.sleep(20L)
            }
            assertTrue(engine.status().serviceHealthy())
            assertTrue(healthChecks.get() >= 1)

            // Start speaking, then toggle off -> calls cancelSpeaking()
            engine.enqueueSpeak("hello while active", null, null)
            assertTrue(streamStarted.await(5, TimeUnit.SECONDS))
            writeConfig(home, disabledCfg.withEnabled(false))
            engine.reloadConfig()
            assertTrue(cancelHit.await(5, TimeUnit.SECONDS))
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertTrue(sink.stopCalls.get() >= 1)
            engine.stopSession()
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `early utterance waits boundedly for startup health and plays once ready`(@TempDir tempDir: Path) {
        val pcmBytes = byteArrayOf(9, 0, 10, 0)
        val slowReady = AtomicBoolean(false)
        val slowServer = startServer { s ->
            s.createContext("/health") { ex ->
                if (!slowReady.get()) {
                    Thread.sleep(350L)
                    slowReady.set(true)
                }
                writeJson(ex, 200, """{"ready":true}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                val reqJson = JsonParser.parseString(ex.requestBody.readAllBytes().toString(StandardCharsets.UTF_8)).asJsonObject
                assertEquals("my-model", reqJson.get("model").asString)
                ex.responseHeaders.add("X-TTS-Sample-Rate", "32000")
                ex.responseHeaders.add("X-TTS-Channels", "1")
                ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                ex.responseBody.use { it.write(pcmBytes) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            val sink = FakeAudioSink()
            val cfg = TtsConfig(true, false, "", baseUrl(slowServer), "my-model", "v1", "auto", true, 1.0f, 10, false)
            writeConfig(home, cfg)
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.startSession()
            // Enqueue immediately while startup /health is still pending
            engine.enqueueSpeak("greeting during startup", null, null)
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertEquals(1, sink.pcmCalls.size)
            assertArrayEquals(pcmBytes, sink.pcmCalls[0].bytes)
            engine.stopSession()
        } finally {
            slowServer.stop(0)
        }
    }

    @Test
    fun `cancelSpeaking during startup wait aborts utterance cleanly`(@TempDir tempDir: Path) {
        val healthEntered = CountDownLatch(1)
        val releaseHealth = CountDownLatch(1)
        val speechCalls = AtomicInteger(0)
        val server = startServer { s ->
            s.createContext("/health") { ex ->
                healthEntered.countDown()
                releaseHealth.await(3, TimeUnit.SECONDS)
                writeJson(ex, 200, """{"ready":true}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                ex.requestBody.readAllBytes()
                speechCalls.incrementAndGet()
                val data = byteArrayOf(1, 0, 2, 0)
                ex.sendResponseHeaders(200, data.size.toLong())
                ex.responseBody.use { it.write(data) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig(true, false, "", baseUrl(server), "my-model", "v1", "auto", true, 1.0f, 10, false))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.startSession()
            assertTrue(healthEntered.await(5, TimeUnit.SECONDS))
            engine.enqueueSpeak("cancelled before ready", null, null)
            Thread.sleep(100L)
            engine.cancelSpeaking()
            releaseHealth.countDown()
            Thread.sleep(300L)
            assertEquals(0, speechCalls.get())
            assertEquals(0, sink.pcmCalls.size)
            engine.stopSession()
        } finally {
            releaseHealth.countDown()
            server.stop(0)
        }
    }

    @Test
    fun `ensureVoicePrepared skips ready default ref and prepares matching emotion refs`(@TempDir tempDir: Path) {
        val preparedIds = CopyOnWriteArrayList<String>()
        val server = startServer { s ->
            s.createContext("/v1/voices/v1") { ex ->
                writeJson(ex, 200, """{"default_reference_id":"ref-default"}""")
            }
            s.createContext("/v1/voices/v1/references") { ex ->
                val path = ex.requestURI.path
                if (path.endsWith("/prepare")) {
                    val id = path.removeSuffix("/prepare").substringAfterLast("/")
                    preparedIds.add(id)
                    writeJson(ex, 200, """{"prepare_state":"ready"}""")
                } else {
                    writeJson(
                        ex,
                        200,
                        """{"data":[
                            {"id":"ref-default","prepare_state":"ready","transcript":"default"},
                            {"id":"ref-joy-1","emotion_id":"cheerful","prepare_state":"pending","transcript":"yay"},
                            {"id":"ref-joy-2","emotion_id":"cheerful","prepare_state":"pending","transcript":"hooray"}
                        ]}"""
                    )
                }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig(true, false, "", baseUrl(server), "my-model", "v1", "auto", true, 1.0f, 10, true))
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, FakeAudioSink())
            assertTrue(engine.ensureVoicePrepared("v1", "cheerful", true))
            assertEquals(listOf("ref-joy-1", "ref-joy-2"), preparedIds)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `cold start wait supersedes stale queued lines and plays only latest`(@TempDir tempDir: Path) {
        val healthEntered = CountDownLatch(1)
        val releaseHealth = CountDownLatch(1)
        val spokenTexts = CopyOnWriteArrayList<String>()
        val pcmBytes = byteArrayOf(3, 0, 4, 0)
        val server = startServer { s ->
            s.createContext("/health") { ex ->
                healthEntered.countDown()
                releaseHealth.await(3, TimeUnit.SECONDS)
                writeJson(ex, 200, """{"ready":true}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                val reqJson = JsonParser.parseString(ex.requestBody.readAllBytes().toString(StandardCharsets.UTF_8)).asJsonObject
                spokenTexts.add(reqJson.get("text").asString)
                ex.responseHeaders.add("X-TTS-Sample-Rate", "32000")
                ex.responseHeaders.add("X-TTS-Channels", "1")
                ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                ex.responseBody.use { it.write(pcmBytes) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig(true, false, "", baseUrl(server), "my-model", "v1", "auto", true, 1.0f, 10, false))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)
            engine.startSession()
            assertTrue(healthEntered.await(5, TimeUnit.SECONDS))
            engine.enqueueSpeak("stale-1", null, null)
            Thread.sleep(100L)
            engine.enqueueSpeak("stale-2", null, null)
            engine.enqueueSpeak("latest-3", null, null)
            releaseHealth.countDown()
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            Thread.sleep(150L)
            assertEquals(listOf("latest-3"), spokenTexts)
            assertEquals(1, sink.pcmCalls.size)
            engine.stopSession()
        } finally {
            releaseHealth.countDown()
            server.stop(0)
        }
    }

    @Test
    fun `stopSession offloads slow process termination and serializes subsequent startSession`(@TempDir tempDir: Path) {
        val terminateStarted = CountDownLatch(1)
        val allowExit = CountDownLatch(1)
        val healthRequested = CountDownLatch(1)
        val terminatedBeforeHealth = AtomicBoolean(false)
        val server = startServer { s ->
            s.createContext("/health") { ex ->
                terminatedBeforeHealth.set(allowExit.count == 0L)
                healthRequested.countDown()
                writeJson(ex, 200, """{"ready":true}""")
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig(true, false, "", baseUrl(server), "my-model", "v1", "auto", true, 1.0f, 10, false))
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, FakeAudioSink())
            val alive = AtomicBoolean(true)
            val fakeProc = object : Process() {
                override fun getOutputStream() = java.io.OutputStream.nullOutputStream()
                override fun getInputStream() = java.io.InputStream.nullInputStream()
                override fun getErrorStream() = java.io.InputStream.nullInputStream()
                override fun waitFor(): Int {
                    allowExit.await(5, TimeUnit.SECONDS)
                    return 0
                }
                override fun waitFor(timeout: Long, unit: TimeUnit): Boolean {
                    terminateStarted.countDown()
                    val done = allowExit.await(timeout, unit)
                    if (done) alive.set(false)
                    return done
                }
                override fun exitValue(): Int = 0
                override fun isAlive(): Boolean = alive.get()
                override fun destroy() {
                    terminateStarted.countDown()
                }
            }
            AnifLiveTtsEngine::class.java.getDeclaredField("managedProcess").apply {
                isAccessible = true
                set(engine, fakeProc)
            }
            AnifLiveTtsEngine::class.java.getDeclaredField("managedByMod").apply {
                isAccessible = true
                setBoolean(engine, true)
            }

            val startNs = System.nanoTime()
            engine.stopSession()
            val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
            assertTrue(elapsedMs < 400L, "stopSession blocked caller thread for ${elapsedMs}ms")
            assertTrue(terminateStarted.await(3, TimeUnit.SECONDS))

            // Queuing startSession immediately must wait until termination completes before probing /health
            engine.startSession()
            assertFalse(healthRequested.await(150, TimeUnit.MILLISECONDS))
            allowExit.countDown()
            assertTrue(healthRequested.await(3, TimeUnit.SECONDS))
            assertTrue(terminatedBeforeHealth.get())
            engine.stopSession()
        } finally {
            allowExit.countDown()
            server.stop(0)
        }
    }

    @Test
    fun `restartManagedServer is ignored when session inactive and startup waits for reference prepare before healthy`(@TempDir tempDir: Path) {
        val healthCalls = AtomicInteger(0)
        val prepareEntered = CountDownLatch(1)
        val releasePrepare = CountDownLatch(1)
        val speechSawPrepared = AtomicBoolean(false)
        val prepareDone = AtomicBoolean(false)
        val pcmBytes = byteArrayOf(1, 0, 2, 0)
        val server = startServer { s ->
            s.createContext("/health") { ex ->
                healthCalls.incrementAndGet()
                writeJson(ex, 200, """{"ready":true}""")
            }
            s.createContext("/v1/voices/v1") { ex ->
                prepareEntered.countDown()
                releasePrepare.await(3, TimeUnit.SECONDS)
                writeJson(ex, 200, """{"default_reference_id":"ref-default"}""")
            }
            s.createContext("/v1/voices/v1/references") { ex ->
                prepareDone.set(true)
                writeJson(ex, 200, """{"data":[{"id":"ref-default","prepare_state":"ready","transcript":"hi"}]}""")
            }
            s.createContext("/v1/audio/speech") { ex ->
                ex.requestBody.readAllBytes()
                speechSawPrepared.set(prepareDone.get())
                ex.responseHeaders.add("X-TTS-Sample-Rate", "32000")
                ex.responseHeaders.add("X-TTS-Channels", "1")
                ex.sendResponseHeaders(200, pcmBytes.size.toLong())
                ex.responseBody.use { it.write(pcmBytes) }
            }
        }
        try {
            val home = HomePaths(tempDir)
            writeConfig(home, TtsConfig(true, false, "", baseUrl(server), "my-model", "v1", "auto", true, 1.0f, 10, true))
            val sink = FakeAudioSink()
            val engine = AnifLiveTtsEngine(home, DoubleSupplier { 1.0 }, sink)

            // Before startSession, restartManagedServer must not start a session
            engine.restartManagedServer()
            Thread.sleep(150L)
            assertEquals(0, healthCalls.get())
            assertFalse(engine.status().serviceHealthy())

            // Start session -> serviceHealthy must stay false until ensureVoicePrepared completes
            engine.startSession()
            assertTrue(prepareEntered.await(3, TimeUnit.SECONDS))
            assertFalse(engine.status().serviceHealthy())
            engine.enqueueSpeak("after prepare", null, null)
            Thread.sleep(150L)
            assertFalse(prepareDone.get())
            releasePrepare.countDown()
            assertTrue(sink.latch.await(5, TimeUnit.SECONDS))
            assertTrue(speechSawPrepared.get(), "Speech fired before autoPrepareReferences completed")
            assertTrue(engine.status().serviceHealthy())

            // Stop session -> restartManagedServer must remain a no-op once logged out
            engine.stopSession()
            val callsAfterStop = healthCalls.get()
            engine.restartManagedServer()
            Thread.sleep(150L)
            assertEquals(callsAfterStop, healthCalls.get())
            assertFalse(engine.status().serviceHealthy())
        } finally {
            releasePrepare.countDown()
            server.stop(0)
        }
    }
}
