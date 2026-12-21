package io.github.zhangshaozaici.geminiovo.memory

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import java.util.Locale

enum class MemorySource(val wire: String) {
    SHARED_EXPERIENCE("shared_experience"),
    OWNER_TOLD("owner_told");

    companion object {
        @JvmStatic
        fun fromWire(raw: String?): MemorySource {
            val normalized = raw?.trim()?.lowercase(Locale.ROOT)
                ?: throw IllegalArgumentException("Memory source must not be null")
            return entries.firstOrNull { it.wire == normalized }
                ?: throw IllegalArgumentException("Unsupported memory source '$raw'; expected 'shared_experience' or 'owner_told'")
        }
    }
}

data class MemoryScope(
    val worldId: String,
    val ownerUuid: String
) {
    init {
        require(worldId.isNotBlank()) { "worldId must not be blank" }
        require(ownerUuid.isNotBlank()) { "ownerUuid must not be blank" }
    }

    companion object {
        @JvmStatic
        fun of(worldId: String, ownerUuid: String): MemoryScope =
            MemoryScope(worldId.trim(), ownerUuid.trim())
    }
}

data class SharedMemoryEntry(
    val id: String,
    val worldId: String,
    val ownerUuid: String,
    val source: MemorySource,
    val pinned: Boolean = false,
    val createdTick: Long,
    val lastRecalledTick: Long = SharedMemories.NEVER_RECALLED_TICK,
    val dimensionId: String = AccessPolicy.DEFAULT_DIMENSION,
    val pos: BlockPosDto? = null,
    val summary: String,
    val tags: List<String> = emptyList()
) {
    fun formatForOwner(): String = when (source) {
        MemorySource.SHARED_EXPERIENCE -> summary
        MemorySource.OWNER_TOLD -> if (summary.startsWith("你说过")) summary else "你说过：$summary"
    }

    fun toRecord(): CompanionStore.SharedMemoryRecord =
        CompanionStore.SharedMemoryRecord(
            id,
            worldId,
            ownerUuid,
            source.wire,
            pinned,
            createdTick,
            lastRecalledTick,
            AccessPolicy.normalizeDimension(dimensionId),
            pos,
            summary,
            tags
        )

    companion object {
        @JvmStatic
        fun fromRecord(record: CompanionStore.SharedMemoryRecord): SharedMemoryEntry =
            SharedMemoryEntry(
                id = record.id().trim(),
                worldId = record.worldId().trim(),
                ownerUuid = record.ownerUuid().trim(),
                source = MemorySource.fromWire(record.source()),
                pinned = record.pinned(),
                createdTick = record.createdTick(),
                lastRecalledTick = record.lastRecalledTick(),
                dimensionId = AccessPolicy.normalizeDimension(record.dimensionId()),
                pos = record.pos(),
                summary = record.summary().trim(),
                tags = record.tags().map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            )
    }
}

sealed interface ForgetResult {
    data class Deleted(val entry: SharedMemoryEntry) : ForgetResult
    data class Ambiguous(val candidates: List<SharedMemoryEntry>) : ForgetResult
    data object NotFound : ForgetResult
}

/**
 * Pure Kotlin, world- and owner-scoped shared memory store with zero live Minecraft references.
 *
 * Guarantees:
 * - Strict `(worldId, ownerUuid)` isolation across reads, active recalls, forgets, and public-chat filtering.
 * - Distinguishes verified `SHARED_EXPERIENCE` entries from `OWNER_TOLD` statements.
 * - Enforces at most [MAX_AUTO_ENTRIES_PER_SCOPE] unpinned entries per `(worldId, ownerUuid)`; pinned entries
 *   are exempt from auto-eviction.
 * - Active recall requires at least [RECALL_COOLDOWN_TICKS] ticks since the previous recall and at most one
 *   recall per online session per event ID within the scope.
 * - `forget(...)` deletes from both entry storage and the active-recall session index, returning candidate
 *   matches instead of deleting when a query is ambiguous.
 */
class SharedMemories {

    private val entriesByScope = LinkedHashMap<MemoryScope, LinkedHashMap<String, SharedMemoryEntry>>()
    private val recalledThisSession = HashMap<MemoryScope, MutableSet<String>>()

    @Synchronized
    fun save(entry: SharedMemoryEntry): SharedMemoryEntry {
        val normalized = normalizeEntry(entry)
        val scope = MemoryScope.of(normalized.worldId, normalized.ownerUuid)
        val bucket = entriesByScope.getOrPut(scope) { LinkedHashMap() }
        bucket[normalized.id] = normalized
        evictOverflowLocked(scope, bucket, protectedId = normalized.id)
        return normalized
    }

    @Synchronized
    fun get(worldId: String, ownerUuid: String, id: String): SharedMemoryEntry? {
        val scope = tryScope(worldId, ownerUuid) ?: return null
        val key = id.trim()
        if (key.isEmpty()) return null
        return entriesByScope[scope]?.get(key)
    }

    @Synchronized
    fun list(worldId: String, ownerUuid: String): List<SharedMemoryEntry> {
        val scope = tryScope(worldId, ownerUuid) ?: return emptyList()
        return entriesByScope[scope]?.values?.toList() ?: emptyList()
    }

    @Synchronized
    fun forget(worldId: String, ownerUuid: String, query: String): ForgetResult {
        val scope = tryScope(worldId, ownerUuid) ?: return ForgetResult.NotFound
        val trimmedQuery = query.trim()
        if (trimmedQuery.isEmpty()) return ForgetResult.NotFound

        val bucket = entriesByScope[scope] ?: return ForgetResult.NotFound
        val exact = bucket[trimmedQuery]
        if (exact != null) {
            deleteLocked(scope, bucket, exact.id)
            return ForgetResult.Deleted(exact)
        }

        val needle = trimmedQuery.lowercase(Locale.ROOT)
        val matches = bucket.values
            .filter { entry ->
                entry.id.lowercase(Locale.ROOT).contains(needle) ||
                    entry.summary.lowercase(Locale.ROOT).contains(needle) ||
                    entry.tags.any { it.lowercase(Locale.ROOT).contains(needle) }
            }
            .sortedBy { it.id }

        return when (matches.size) {
            0 -> ForgetResult.NotFound
            1 -> {
                val target = matches.single()
                deleteLocked(scope, bucket, target.id)
                ForgetResult.Deleted(target)
            }
            else -> ForgetResult.Ambiguous(matches)
        }
    }

    @Synchronized
    fun canActivelyRecall(worldId: String, ownerUuid: String, id: String, currentTick: Long): Boolean {
        val scope = tryScope(worldId, ownerUuid) ?: return false
        val key = id.trim()
        if (key.isEmpty()) return false
        val entry = entriesByScope[scope]?.get(key) ?: return false
        return isRecallEligibleLocked(scope, entry, currentTick)
    }

    @Synchronized
    fun tryActiveRecall(worldId: String, ownerUuid: String, id: String, currentTick: Long): SharedMemoryEntry? {
        val scope = tryScope(worldId, ownerUuid) ?: return null
        val key = id.trim()
        if (key.isEmpty()) return null
        val bucket = entriesByScope[scope] ?: return null
        val entry = bucket[key] ?: return null
        if (!isRecallEligibleLocked(scope, entry, currentTick)) {
            return null
        }
        val updated = entry.copy(lastRecalledTick = currentTick)
        bucket[key] = updated
        recalledThisSession.getOrPut(scope) { HashSet() }.add(key)
        return updated
    }

    @Synchronized
    fun isRecalledInCurrentSession(worldId: String, ownerUuid: String, id: String): Boolean {
        val scope = tryScope(worldId, ownerUuid) ?: return false
        val key = id.trim()
        if (key.isEmpty()) return false
        return recalledThisSession[scope]?.contains(key) == true
    }

    @Synchronized
    fun markOnlineSessionReset() {
        recalledThisSession.clear()
    }

    @Synchronized
    fun markOnlineSessionReset(worldId: String, ownerUuid: String) {
        val scope = tryScope(worldId, ownerUuid) ?: return
        recalledThisSession.remove(scope)
    }

    @Synchronized
    fun formatForPublicChat(
        worldId: String,
        speakerOwnerUuid: String,
        id: String,
        knownOtherOwnerUuids: Set<String> = emptySet(),
        knownOtherOwnerNames: Set<String> = emptySet(),
        knownOtherOwnerEvents: Set<String> = emptySet()
    ): String? {
        val entry = get(worldId, speakerOwnerUuid, id) ?: return null
        return sanitizeForPublicChat(
            text = entry.summary,
            worldId = worldId,
            speakerOwnerUuid = speakerOwnerUuid,
            knownOtherOwnerUuids = knownOtherOwnerUuids,
            knownOtherOwnerNames = knownOtherOwnerNames,
            knownOtherOwnerEvents = knownOtherOwnerEvents
        )
    }

    @Synchronized
    fun sanitizeForPublicChat(
        text: String,
        worldId: String,
        speakerOwnerUuid: String,
        knownOtherOwnerUuids: Set<String> = emptySet(),
        knownOtherOwnerNames: Set<String> = emptySet(),
        knownOtherOwnerEvents: Set<String> = emptySet()
    ): String {
        if (text.isBlank()) return ""
        val normalizedWorld = worldId.trim()
        val normalizedSpeaker = speakerOwnerUuid.trim()
        val speakerScope = tryScope(normalizedWorld, normalizedSpeaker)

        val otherUuids = LinkedHashSet<String>()
        val otherEvents = LinkedHashSet<String>()
        for ((scope, bucket) in entriesByScope) {
            if (!scope.ownerUuid.equals(normalizedSpeaker, ignoreCase = true)) {
                otherUuids.add(scope.ownerUuid)
            }
            if (scope != speakerScope) {
                for (entry in bucket.values) {
                    if (entry.summary.length >= MIN_REDACTED_EVENT_LENGTH) {
                        otherEvents.add(entry.summary)
                    }
                }
            }
        }
        for (uuid in knownOtherOwnerUuids) {
            val trimmed = uuid.trim()
            if (trimmed.isNotEmpty() && !trimmed.equals(normalizedSpeaker, ignoreCase = true)) {
                otherUuids.add(trimmed)
            }
        }
        for (event in knownOtherOwnerEvents) {
            val trimmed = event.trim()
            if (trimmed.isNotEmpty()) {
                otherEvents.add(trimmed)
            }
        }

        var result = text
        for (event in otherEvents.sortedByDescending { it.length }) {
            result = replaceLiteralIgnoreCase(result, event, REDACTED)
        }
        for (uuid in otherUuids.sortedByDescending { it.length }) {
            result = replaceTokenIgnoreCase(result, uuid, REDACTED)
        }
        for (name in knownOtherOwnerNames.map { it.trim() }.filter { it.isNotEmpty() }.sortedByDescending { it.length }) {
            result = replaceTokenIgnoreCase(result, name, REDACTED)
        }

        result = UUID_REGEX.replace(result) { match ->
            if (match.value.equals(normalizedSpeaker, ignoreCase = true)) match.value else REDACTED
        }

        for (pattern in COORDINATE_PATTERNS) {
            result = pattern.replace(result, REDACTED)
        }
        for (pattern in CONTAINER_AND_STOCK_PATTERNS) {
            result = pattern.replace(result, REDACTED)
        }

        result = REPEATED_REDACTED_REGEX.replace(result, REDACTED)
        result = MULTI_SPACE_REGEX.replace(result, " ").trim()
        return result
    }

    @Synchronized
    fun exportRecords(): List<CompanionStore.SharedMemoryRecord> {
        val out = ArrayList<CompanionStore.SharedMemoryRecord>()
        for (bucket in entriesByScope.values) {
            for (entry in bucket.values) {
                out.add(entry.toRecord())
            }
        }
        return out
    }

    @Synchronized
    fun loadRecords(records: List<CompanionStore.SharedMemoryRecord>) {
        entriesByScope.clear()
        recalledThisSession.clear()
        for (record in records) {
            val normalized = normalizeEntry(SharedMemoryEntry.fromRecord(record))
            val scope = MemoryScope.of(normalized.worldId, normalized.ownerUuid)
            entriesByScope.getOrPut(scope) { LinkedHashMap() }[normalized.id] = normalized
        }
        for ((scope, bucket) in entriesByScope) {
            evictOverflowLocked(scope, bucket, protectedId = null)
        }
    }

    private fun normalizeEntry(entry: SharedMemoryEntry): SharedMemoryEntry {
        val id = entry.id.trim()
        val worldId = entry.worldId.trim()
        val ownerUuid = entry.ownerUuid.trim()
        val summary = entry.summary.trim()
        require(id.isNotEmpty()) { "SharedMemory id must not be blank" }
        require(worldId.isNotEmpty()) { "SharedMemory worldId must not be blank" }
        require(ownerUuid.isNotEmpty()) { "SharedMemory ownerUuid must not be blank" }
        require(summary.isNotEmpty()) { "SharedMemory summary must not be blank" }
        return entry.copy(
            id = id,
            worldId = worldId,
            ownerUuid = ownerUuid,
            dimensionId = AccessPolicy.normalizeDimension(entry.dimensionId),
            summary = summary,
            tags = entry.tags.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        )
    }

    private fun isRecallEligibleLocked(scope: MemoryScope, entry: SharedMemoryEntry, currentTick: Long): Boolean {
        if (recalledThisSession[scope]?.contains(entry.id) == true) {
            return false
        }
        if (entry.lastRecalledTick >= 0L) {
            if (currentTick < entry.lastRecalledTick) return false
            if (currentTick - entry.lastRecalledTick < RECALL_COOLDOWN_TICKS) return false
        }
        return true
    }

    private fun deleteLocked(
        scope: MemoryScope,
        bucket: LinkedHashMap<String, SharedMemoryEntry>,
        id: String
    ) {
        bucket.remove(id)
        if (bucket.isEmpty()) {
            entriesByScope.remove(scope)
        }
        val sessionSet = recalledThisSession[scope]
        if (sessionSet != null) {
            sessionSet.remove(id)
            if (sessionSet.isEmpty()) {
                recalledThisSession.remove(scope)
            }
        }
    }

    private fun evictOverflowLocked(
        scope: MemoryScope,
        bucket: LinkedHashMap<String, SharedMemoryEntry>,
        protectedId: String?
    ) {
        while (bucket.values.count { !it.pinned } > MAX_AUTO_ENTRIES_PER_SCOPE) {
            val victim = bucket.values
                .filter { !it.pinned && it.id != protectedId }
                .minByOrNull { it.createdTick }
                ?: bucket.values.filter { !it.pinned }.minByOrNull { it.createdTick }
                ?: break
            bucket.remove(victim.id)
            recalledThisSession[scope]?.remove(victim.id)
        }
    }

    private fun tryScope(worldId: String, ownerUuid: String): MemoryScope? {
        val w = worldId.trim()
        val o = ownerUuid.trim()
        if (w.isEmpty() || o.isEmpty()) return null
        return MemoryScope(w, o)
    }

    companion object {
        const val MAX_AUTO_ENTRIES_PER_SCOPE = 50
        const val RECALL_COOLDOWN_TICKS = 36_000L
        const val NEVER_RECALLED_TICK = -1L

        private const val REDACTED = "[redacted]"
        private const val MIN_REDACTED_EVENT_LENGTH = 3

        private val UUID_REGEX = Regex(
            """\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"""
        )

        private val COORDINATE_PATTERNS = listOf(
            Regex("""(?i)坐标\s*[:：]?\s*(?:[xyz]\s*[:=：]?\s*-?\d+(?:\.\d+)?[\s,，;；]*){1,3}"""),
            Regex("""(?i)(?:\bat\b|\bpos\b|位于|坐标|在)\s*[:：]?\s*-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?"""),
            Regex("""[（(\[]\s*-?\d+(?:\.\d+)?\s*[,，\s]\s*-?\d+(?:\.\d+)?\s*[,，\s]\s*-?\d+(?:\.\d+)?\s*[）)\]]"""),
            Regex("""(?<!\d)-?\d{1,7}(?:\.\d+)?\s*[,，]\s*-?\d{1,4}(?:\.\d+)?\s*[,，]\s*-?\d{1,7}(?:\.\d+)?(?!\d)"""),
            Regex("""(?i)(?<![A-Za-z0-9_])x\s*[:=：]\s*-?\d+(?:\.\d+)?(?:\s*[,，;；\s]+\s*y\s*[:=：]\s*-?\d+(?:\.\d+)?)?(?:\s*[,，;；\s]+\s*z\s*[:=：]\s*-?\d+(?:\.\d+)?)?"""),
            Regex("""(?i)(?<![A-Za-z0-9_])[yz]\s*[:=：]\s*-?\d+(?:\.\d+)?""")
        )

        private val CONTAINER_AND_STOCK_PATTERNS = listOf(
            Regex("""(?i)\b(?:chest|barrel|shulker(?:\s+box|_box)?|hopper|furnace|container|storage)\s+(?:contains?|has|holds?|contents?|stock|inventory)\b[^.!?\n。！？；;]*"""),
            Regex("""(?i)\b(?:contains?|holds?|storing)\s+\d+[^.!?\n。！？；;]*"""),
            Regex("""(?:箱子|木桶|桶|潜影盒|熔炉|漏斗|容器)(?:里|中|内)?(?:有|放着|装着|存着|存有|还有)[^。！？；;\n]*"""),
            Regex("""(?i)\bslot\s*#?\s*\d+\s*(?:[:=：]|\bhas\b|\bholds\b)?\s*[^\s,;，；。]+(?:\s*[x×*:=]\s*\d+)?"""),
            Regex("""槽位?\s*#?\s*\d+\s*(?:有|存放|是|[:=：])?\s*[^,，;；。\n]+"""),
            Regex("""(?i)\b(?:stock|inventory|count|qty|quantity|amount)\s*[:=]\s*\d+(?:\s*(?:stacks?|items?))?(?:\s+[a-z0-9_:/-]+)?"""),
            Regex("""(?:库存|存量|数量|储量)\s*(?:为|有|是|[:=：])?\s*\d+(?:\s*(?:组|个|块|颗|把|枚|瓶|本|件|stacks?|items?))?(?:\s*[A-Za-z0-9_:\u4e00-\u9fff-]+)?"""),
            Regex("""(?i)\d+\s*(?:[x×]\s*)?[a-z0-9_.-]+:[a-z0-9_./-]+"""),
            Regex("""(?i)[a-z0-9_.-]+:[a-z0-9_./-]+\s*(?:[x×*:=]\s*\d+|\(\d+\)|\s+\d+\b)"""),
            Regex("""(?i)\b\d+\s*[x×]\s*[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_:\u4e00-\u9fff-]*"""),
            Regex("""(?i)[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_:\u4e00-\u9fff-]*\s*[x×]\s*\d+\b"""),
            Regex("""(?i)\b\d+\s+(?:stacks?\s+of\s+)[A-Za-z_][A-Za-z0-9_:-]*"""),
            Regex("""\d+\s*(?:组|个|块|颗|把|枚|瓶|本)(?!小时|分钟|秒|天|周|月|年|人|朋友|玩家)\s*[A-Za-z\u4e00-\u9fff][A-Za-z0-9_:\u4e00-\u9fff-]{0,31}""")
        )

        private val REPEATED_REDACTED_REGEX = Regex("""(?:\[redacted\][\s,，;；/]*){2,}""")
        private val MULTI_SPACE_REGEX = Regex("""\s{2,}""")

        private fun replaceLiteralIgnoreCase(source: String, target: String, replacement: String): String {
            val regex = Regex(Regex.escape(target), setOf(RegexOption.IGNORE_CASE))
            return regex.replace(source, replacement)
        }

        private fun replaceTokenIgnoreCase(source: String, token: String, replacement: String): String {
            val isAsciiWord = token.all { it.isLetterOrDigit() || it == '_' || it == '-' }
            val pattern = if (isAsciiWord) {
                """(?<![A-Za-z0-9_])${Regex.escape(token)}(?![A-Za-z0-9_])"""
            } else {
                Regex.escape(token)
            }
            return Regex(pattern, setOf(RegexOption.IGNORE_CASE)).replace(source, replacement)
        }
    }
}
