package io.github.zhangshaozaici.geminiovo.planning

/**
 * Deterministic allocation of a concrete item ID and positive count from available inventory.
 */
data class ItemAllocation(
    val itemId: String,
    val count: Int
)

/**
 * Pure item matching for exact resource IDs and generic tags.
 *
 * Contract:
 * - Exact item IDs (e.g. `minecraft:oak_planks`) match strictly that ID and never substitute variants.
 * - Generic tags (`#minecraft:planks` or `tag:minecraft:planks`) match items carrying that normalized tag.
 * - Named, enchanted, or rare items are never excluded or downgraded (design doc 12 L38).
 */
object ItemMatcher {

    @JvmStatic
    fun isTagSpec(spec: String?): Boolean {
        if (spec.isNullOrBlank()) return false
        val trimmed = spec.trim()
        return trimmed.startsWith("#") || trimmed.startsWith("tag:", ignoreCase = true)
    }

    @JvmStatic
    fun asTagSpec(spec: String): String {
        val trimmed = spec.trim()
        return if (isTagSpec(trimmed)) trimmed else "#$trimmed"
    }

    @JvmStatic
    fun normalizeTag(spec: String): String {
        val trimmed = spec.trim()
        val withoutTagPrefix = if (trimmed.startsWith("tag:", ignoreCase = true)) {
            trimmed.substring(4)
        } else {
            trimmed
        }
        return withoutTagPrefix.removePrefix("#").trim().lowercase()
    }

    @JvmStatic
    @JvmOverloads
    fun matches(
        targetSpec: String?,
        candidateItemId: String?,
        itemTags: Map<String, Set<String>> = emptyMap()
    ): Boolean {
        if (targetSpec.isNullOrBlank() || candidateItemId.isNullOrBlank()) return false
        val target = targetSpec.trim()
        val candidate = candidateItemId.trim()
        return if (isTagSpec(target)) {
            val normalizedTarget = normalizeTag(target)
            if (normalizedTarget.isEmpty()) return false
            val tags = itemTags[candidate] ?: return false
            tags.any { normalizeTag(it) == normalizedTarget }
        } else {
            candidate == target
        }
    }

    @JvmStatic
    @JvmOverloads
    fun countMatching(
        targetSpec: String?,
        counts: Map<String, Int>,
        itemTags: Map<String, Set<String>> = emptyMap()
    ): Int {
        if (targetSpec.isNullOrBlank() || counts.isEmpty()) return 0
        var total = 0
        for ((itemId, count) in counts) {
            if (count > 0 && matches(targetSpec, itemId, itemTags)) {
                total += count
            }
        }
        return total
    }

    /**
     * Resolves an exact `itemId` or generic `itemTag` against `counts` into deterministic concrete allocations.
     * Exact `itemId` never substitutes variants even when `itemTag` is also provided.
     * Generic `itemTag` accepts bare (`minecraft:logs`), `#minecraft:logs`, and `tag:minecraft:logs`,
     * allocating matching items in sorted ID order without excluding named or enchanted items.
     */
    @JvmStatic
    @JvmOverloads
    fun resolveConcreteAllocations(
        itemId: String?,
        itemTag: String?,
        counts: Map<String, Int>,
        itemTags: Map<String, Set<String>> = emptyMap(),
        requestedCount: Int
    ): List<ItemAllocation> {
        if (requestedCount <= 0 || counts.isEmpty()) return emptyList()
        if (!itemId.isNullOrBlank()) {
            val trimmedId = itemId.trim()
            if (isTagSpec(trimmedId)) {
                return allocateByTag(trimmedId, counts, itemTags, requestedCount)
            }
            val avail = (counts[trimmedId] ?: 0).coerceAtLeast(0)
            return if (avail > 0) listOf(ItemAllocation(trimmedId, minOf(requestedCount, avail))) else emptyList()
        }
        if (!itemTag.isNullOrBlank()) {
            return allocateByTag(asTagSpec(itemTag), counts, itemTags, requestedCount)
        }
        return emptyList()
    }

    private fun allocateByTag(
        tagSpec: String,
        counts: Map<String, Int>,
        itemTags: Map<String, Set<String>>,
        requestedCount: Int
    ): List<ItemAllocation> {
        if (normalizeTag(tagSpec).isEmpty()) return emptyList()
        var remaining = requestedCount
        val out = ArrayList<ItemAllocation>()
        for ((candidateId, rawCount) in counts.entries.sortedBy { it.key }) {
            if (remaining <= 0) break
            if (rawCount <= 0) continue
            if (!matches(tagSpec, candidateId, itemTags)) continue
            val take = minOf(remaining, rawCount)
            if (take > 0) {
                out.add(ItemAllocation(candidateId, take))
                remaining -= take
            }
        }
        return out
    }
}
