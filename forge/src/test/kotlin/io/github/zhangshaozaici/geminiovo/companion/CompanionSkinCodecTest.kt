package io.github.zhangshaozaici.geminiovo.companion

import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.nio.file.Files
import java.nio.file.Path
import javax.imageio.ImageIO

class CompanionSkinCodecTest {
    @Test
    fun `bundled default skin loads and detects slim`(@TempDir tempDir: Path) {
        val homePaths = HomePaths(tempDir)
        val payload = CompanionSkinCodec.loadConfiguredSkin(homePaths)

        assertFalse(payload.custom())
        assertTrue(payload.pngBytes().isNotEmpty())
        assertEquals("slim", payload.modelName())
        assertEquals("slim", CompanionSkinCodec.detectModelFromPng(payload.pngBytes()))
        assertEquals("builtin:${CompanionSkinCodec.DEFAULT_SKIN_RESOURCE}", payload.sourceLabel())
    }

    @Test
    fun `synthetic 64x64 classic and slim arm regions detect expected model`() {
        val slim64 = encodePng(64, 64)
        assertEquals("slim", CompanionSkinCodec.detectModelFromPng(slim64))

        val classicArm = encodePng(64, 64) { setRGB(54, 20, 0xFF112233.toInt()) }
        assertEquals("default", CompanionSkinCodec.detectModelFromPng(classicArm))

        val classicTop = encodePng(64, 64) { setRGB(51, 19, 0x80FFFFFF.toInt()) }
        assertEquals("default", CompanionSkinCodec.detectModelFromPng(classicTop))

        val hdSlim = encodePng(128, 128)
        assertEquals("slim", CompanionSkinCodec.detectModelFromPng(hdSlim))

        val hdClassic = encodePng(128, 128) { setRGB(111, 63, 0xFF00FF00.toInt()) }
        assertEquals("default", CompanionSkinCodec.detectModelFromPng(hdClassic))
    }

    @Test
    fun `legacy 64x32 and 128x64 skins always detect default`() {
        assertEquals("default", CompanionSkinCodec.detectModelFromPng(encodePng(64, 32)))
        assertEquals("default", CompanionSkinCodec.detectModelFromPng(encodePng(128, 64)))
    }

    @Test
    fun `validatePngBytes rejects empty corrupt non-png oversized and unsupported dimensions`() {
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes(ByteArray(0))
        }
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes("not a png".toByteArray())
        }
        assertThrows(IllegalArgumentException::class.java) {
            val jpegOut = ByteArrayOutputStream()
            ImageIO.write(BufferedImage(64, 64, BufferedImage.TYPE_INT_RGB), "jpg", jpegOut)
            CompanionSkinCodec.validatePngBytes(jpegOut.toByteArray())
        }
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes(ByteArray(CompanionSkinCodec.MAX_SKIN_BYTES + 1))
        }
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes(encodePng(32, 32))
        }
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes(encodePng(64, 48))
        }
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.validatePngBytes(encodePng(256, 256))
        }
    }

    @Test
    fun `normalizeModel maps aliases and rejects unknown names`() {
        assertEquals("auto", CompanionSkinCodec.normalizeModel(null))
        assertEquals("auto", CompanionSkinCodec.normalizeModel(""))
        assertEquals("auto", CompanionSkinCodec.normalizeModel("   "))
        assertEquals("auto", CompanionSkinCodec.normalizeModel("AUTO"))
        assertEquals("slim", CompanionSkinCodec.normalizeModel("slim"))
        assertEquals("slim", CompanionSkinCodec.normalizeModel(" Alex "))
        assertEquals("default", CompanionSkinCodec.normalizeModel("default"))
        assertEquals("default", CompanionSkinCodec.normalizeModel("Steve"))
        assertEquals("default", CompanionSkinCodec.normalizeModel("CLASSIC"))

        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.normalizeModel("wide")
        }
    }

    @Test
    fun `installSkinFile and resetSkinFile persist override and fall back cleanly`(@TempDir tempDir: Path) {
        val homeDir = tempDir.resolve("home")
        val homePaths = HomePaths(homeDir)
        val sourceClassic = tempDir.resolve("classic.png")
        val classicBytes = encodePng(64, 64) { setRGB(55, 31, 0xFFAA5500.toInt()) }
        Files.write(sourceClassic, classicBytes)

        // Install with auto model detection
        val installedAuto = CompanionSkinCodec.installSkinFile(homePaths, sourceClassic, null)
        assertTrue(installedAuto.custom())
        assertEquals("default", installedAuto.modelName())
        assertArrayEquals(classicBytes, installedAuto.pngBytes())
        assertTrue(Files.isRegularFile(homePaths.skinFile()))
        assertFalse(Files.exists(homePaths.skinModelFile()))

        // Override model to slim using alias
        val installedOverride = CompanionSkinCodec.installSkinFile(homePaths, sourceClassic, "alex")
        assertTrue(installedOverride.custom())
        assertEquals("slim", installedOverride.modelName())
        assertEquals("slim", Files.readString(homePaths.skinModelFile()))

        // Invalid model override or source leaves existing installation untouched
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.installSkinFile(homePaths, sourceClassic, "invalid")
        }
        val badSource = tempDir.resolve("bad.png")
        Files.write(badSource, byteArrayOf(1, 2, 3))
        assertThrows(IllegalArgumentException::class.java) {
            CompanionSkinCodec.installSkinFile(homePaths, badSource, "default")
        }
        assertEquals("slim", CompanionSkinCodec.loadConfiguredSkin(homePaths).modelName())

        // Reset back to auto deletes skin.model
        val backToAuto = CompanionSkinCodec.installSkinFile(homePaths, sourceClassic, "auto")
        assertEquals("default", backToAuto.modelName())
        assertFalse(Files.exists(homePaths.skinModelFile()))

        // Corrupt skin.png on disk falls back to built-in default
        Files.write(homePaths.skinFile(), byteArrayOf(1, 2, 3, 4))
        val fallback = CompanionSkinCodec.loadConfiguredSkin(homePaths)
        assertFalse(fallback.custom())
        assertEquals("slim", fallback.modelName())
        assertTrue(fallback.pngBytes().isNotEmpty())

        // Reset removes both files and restores bundled skin
        Files.writeString(homePaths.skinModelFile(), "default")
        val reset = CompanionSkinCodec.resetSkinFile(homePaths)
        assertFalse(Files.exists(homePaths.skinFile()))
        assertFalse(Files.exists(homePaths.skinModelFile()))
        assertFalse(reset.custom())
        assertEquals("slim", reset.modelName())
    }

    private fun encodePng(width: Int, height: Int, draw: BufferedImage.() -> Unit = {}): ByteArray {
        val image = BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB)
        image.draw()
        val out = ByteArrayOutputStream()
        assertTrue(ImageIO.write(image, "png", out))
        return out.toByteArray()
    }
}
