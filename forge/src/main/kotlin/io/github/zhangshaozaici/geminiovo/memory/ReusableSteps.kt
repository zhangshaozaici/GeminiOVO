package io.github.zhangshaozaici.geminiovo.memory

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonParseException
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import java.util.Locale

enum class TemplateStatus {
    VALID,
    STALE,
    INVALID
}

data class ReusableStepTemplate(
    val name: String,
    val description: String = "",
    val worldId: String,
    val stepsJson: String,
    val parameters: List<String> = emptyList(),
    val preconditions: List<String> = emptyList(),
    val requiredRecipeIds: List<String> = emptyList(),
    val requiredModIds: List<String> = emptyList(),
    val expectedReceiptKind: String = "",
    val validatedAtTick: Long = 0L,
    val status: TemplateStatus = TemplateStatus.VALID,
    val invalidReason: String? = null
) {
    fun toRecord(): CompanionStore.ReusableStepRecord {
        val stepsElement = ReusableSteps.parseStepsArray(stepsJson)
        val envelope = JsonObject().apply {
            add("steps", stepsElement)
            if (parameters.isNotEmpty()) {
                add("parameters", ReusableSteps.toJsonStringArray(parameters))
            }
            if (preconditions.isNotEmpty()) {
                add("preconditions", ReusableSteps.toJsonStringArray(preconditions))
            }
            if (expectedReceiptKind.isNotBlank()) {
                addProperty("expected_receipt_kind", expectedReceiptKind.trim())
            }
            if (status != TemplateStatus.VALID) {
                addProperty("status", status.name)
            }
            if (!invalidReason.isNullOrBlank()) {
                addProperty("invalid_reason", invalidReason.trim())
            }
        }
        return CompanionStore.ReusableStepRecord(
            name,
            description,
            worldId,
            envelope.toString(),
            requiredRecipeIds,
            requiredModIds,
            validatedAtTick
        )
    }

    companion object {
        @JvmStatic
        fun fromRecord(record: CompanionStore.ReusableStepRecord): ReusableStepTemplate {
            val raw = record.stepsJson().trim()
            val parsed = try {
                JsonParser.parseString(raw)
            } catch (e: JsonParseException) {
                throw IllegalArgumentException("Reusable step '${record.name()}' has invalid stepsJson", e)
            }

            val stepsArray: JsonArray
            val parameters: List<String>
            val preconditions: List<String>
            val expectedReceiptKind: String
            val status: TemplateStatus
            val invalidReason: String?

            when {
                parsed.isJsonArray -> {
                    stepsArray = parsed.asJsonArray
                    parameters = emptyList()
                    preconditions = emptyList()
                    expectedReceiptKind = ""
                    status = TemplateStatus.VALID
                    invalidReason = null
                }
                parsed.isJsonObject -> {
                    val obj = parsed.asJsonObject
                    val stepsEl = obj.get("steps")
                    require(stepsEl != null && stepsEl.isJsonArray) {
                        "Reusable step '${record.name()}' envelope must contain a 'steps' array"
                    }
                    stepsArray = stepsEl.asJsonArray
                    parameters = ReusableSteps.readStringArray(obj, "parameters")
                    preconditions = ReusableSteps.readStringArray(obj, "preconditions")
                    expectedReceiptKind = ReusableSteps.readOptionalString(obj, "expected_receipt_kind") ?: ""
                    val rawStatus = ReusableSteps.readOptionalString(obj, "status")
                    status = if (rawStatus == null) {
                        TemplateStatus.VALID
                    } else {
                        TemplateStatus.entries.firstOrNull { it.name.equals(rawStatus, ignoreCase = true) }
                            ?: TemplateStatus.INVALID
                    }
                    invalidReason = ReusableSteps.readOptionalString(obj, "invalid_reason")
                }
                else -> throw IllegalArgumentException(
                    "Reusable step '${record.name()}' stepsJson must be a JSON array or envelope object"
                )
            }

            val sanitized = ReusableSteps.sanitizeStepsArray(stepsArray)
            val combinedRecipes = (record.requiredRecipeIds() + ReusableSteps.extractRecipeIds(sanitized))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct()

            return ReusableStepTemplate(
                name = record.name().trim(),
                description = record.description().trim(),
                worldId = record.worldId().trim(),
                stepsJson = sanitized.toString(),
                parameters = parameters,
                preconditions = preconditions,
                requiredRecipeIds = combinedRecipes,
                requiredModIds = record.requiredModIds().map { it.trim() }.filter { it.isNotEmpty() }.distinct(),
                expectedReceiptKind = expectedReceiptKind,
                validatedAtTick = record.validatedAtTick(),
                status = status,
                invalidReason = invalidReason
            )
        }
    }
}

data class TemplateValidationResult(
    val status: TemplateStatus,
    val usable: Boolean,
    val template: ReusableStepTemplate,
    val missingRecipeIds: List<String> = emptyList(),
    val missingModIds: List<String> = emptyList(),
    val permissionDeniedReason: String? = null,
    val detail: String = ""
)

/**
 * Pure Kotlin store for verified, parameterized reusable step templates.
 *
 * Guarantees:
 * - Recursively strips persisted authorizations, temporary entity UUIDs, container IDs, and hardcoded
 *   menu slot indices/generations on save and on load from `CompanionStore.ReusableStepRecord`.
 * - Rejects `menu_click` steps and entity-targeting steps lacking a parameterized `entity_type`.
 * - Re-validates required recipes, required mods, and live permission callbacks on lookup/use, marking
 *   stored templates `STALE` or `INVALID` when modpack recipes or loaded mods change.
 */
class ReusableSteps {

    private data class TemplateKey(val worldId: String, val name: String)

    private val templates = LinkedHashMap<TemplateKey, ReusableStepTemplate>()

    @Synchronized
    fun save(template: ReusableStepTemplate): ReusableStepTemplate {
        val normalized = normalizeAndSanitize(template)
        templates[TemplateKey(normalized.worldId, normalized.name)] = normalized
        return normalized
    }

    @Synchronized
    fun get(worldId: String, name: String): ReusableStepTemplate? {
        val key = tryKey(worldId, name) ?: return null
        return templates[key]
    }

    @Synchronized
    fun list(worldId: String): List<ReusableStepTemplate> {
        val w = worldId.trim()
        if (w.isEmpty()) return emptyList()
        return templates.values.filter { it.worldId == w }
    }

    @Synchronized
    fun remove(worldId: String, name: String): ReusableStepTemplate? {
        val key = tryKey(worldId, name) ?: return null
        return templates.remove(key)
    }

    @Synchronized
    fun lookupAndValidate(
        worldId: String,
        name: String,
        availableRecipeIds: Set<String>,
        loadedModIds: Set<String>,
        currentTick: Long,
        permissionCheck: (ReusableStepTemplate) -> Boolean = { true }
    ): TemplateValidationResult? {
        val key = tryKey(worldId, name) ?: return null
        val existing = templates[key] ?: return null
        val updated = revalidateLocked(key, existing, availableRecipeIds, loadedModIds, currentTick)
        if (updated.status != TemplateStatus.VALID) {
            return TemplateValidationResult(
                status = updated.status,
                usable = false,
                template = updated,
                missingRecipeIds = updated.requiredRecipeIds.filter { it !in availableRecipeIds },
                missingModIds = updated.requiredModIds.filter { it !in loadedModIds },
                detail = updated.invalidReason ?: "Template is not valid"
            )
        }
        val permitted = permissionCheck(updated)
        if (!permitted) {
            return TemplateValidationResult(
                status = TemplateStatus.INVALID,
                usable = false,
                template = updated,
                permissionDeniedReason = "Permission denied for reusable template '${updated.name}'",
                detail = "Permission denied"
            )
        }
        return TemplateValidationResult(
            status = TemplateStatus.VALID,
            usable = true,
            template = updated,
            detail = "valid"
        )
    }

    @Synchronized
    fun revalidateAll(
        worldId: String,
        availableRecipeIds: Set<String>,
        loadedModIds: Set<String>,
        currentTick: Long
    ): List<ReusableStepTemplate> {
        val w = worldId.trim()
        if (w.isEmpty()) return emptyList()
        val updatedList = ArrayList<ReusableStepTemplate>()
        for ((key, template) in templates.entries.toList()) {
            if (key.worldId != w) continue
            updatedList.add(revalidateLocked(key, template, availableRecipeIds, loadedModIds, currentTick))
        }
        return updatedList
    }

    @Synchronized
    fun exportRecords(): List<CompanionStore.ReusableStepRecord> =
        templates.values.map { it.toRecord() }

    @Synchronized
    fun loadRecords(records: List<CompanionStore.ReusableStepRecord>) {
        templates.clear()
        for (record in records) {
            val normalized = normalizeAndSanitize(ReusableStepTemplate.fromRecord(record))
            templates[TemplateKey(normalized.worldId, normalized.name)] = normalized
        }
    }

    private fun revalidateLocked(
        key: TemplateKey,
        template: ReusableStepTemplate,
        availableRecipeIds: Set<String>,
        loadedModIds: Set<String>,
        currentTick: Long
    ): ReusableStepTemplate {
        val missingMods = template.requiredModIds.filter { it !in loadedModIds }
        val missingRecipes = template.requiredRecipeIds.filter { it !in availableRecipeIds }

        val updated = when {
            missingMods.isNotEmpty() -> {
                val reason = buildString {
                    append("Missing loaded mods: ")
                    append(missingMods.joinToString(","))
                    if (missingRecipes.isNotEmpty()) {
                        append("; missing recipes: ")
                        append(missingRecipes.joinToString(","))
                    }
                }
                template.copy(status = TemplateStatus.INVALID, invalidReason = reason)
            }
            missingRecipes.isNotEmpty() -> {
                template.copy(
                    status = TemplateStatus.STALE,
                    invalidReason = "Missing recipes: ${missingRecipes.joinToString(",")}"
                )
            }
            else -> {
                template.copy(
                    status = TemplateStatus.VALID,
                    invalidReason = null,
                    validatedAtTick = maxOf(template.validatedAtTick, currentTick)
                )
            }
        }
        templates[key] = updated
        return updated
    }

    private fun normalizeAndSanitize(template: ReusableStepTemplate): ReusableStepTemplate {
        val name = template.name.trim()
        val worldId = template.worldId.trim()
        require(name.isNotEmpty()) { "ReusableStepTemplate name must not be blank" }
        require(worldId.isNotEmpty()) { "ReusableStepTemplate worldId must not be blank" }
        require(template.validatedAtTick >= 0L) { "ReusableStepTemplate validatedAtTick must be non-negative" }

        val sanitizedArray = sanitizeStepsArray(parseStepsArray(template.stepsJson))
        val requiredRecipes = (template.requiredRecipeIds + extractRecipeIds(sanitizedArray))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()

        return template.copy(
            name = name,
            description = template.description.trim(),
            worldId = worldId,
            stepsJson = sanitizedArray.toString(),
            parameters = cleanStrings(template.parameters),
            preconditions = cleanStrings(template.preconditions),
            requiredRecipeIds = requiredRecipes,
            requiredModIds = cleanStrings(template.requiredModIds),
            expectedReceiptKind = template.expectedReceiptKind.trim(),
            invalidReason = template.invalidReason?.trim()?.takeIf { it.isNotEmpty() }
        )
    }

    private fun tryKey(worldId: String, name: String): TemplateKey? {
        val w = worldId.trim()
        val n = name.trim()
        if (w.isEmpty() || n.isEmpty()) return null
        return TemplateKey(w, n)
    }

    companion object {
        private val FORBIDDEN_CANONICAL_KEYS = setOf(
            // Persisted authorizations & approvals
            "authorization", "authorizations", "auth", "authtoken",
            "approval", "approved", "approvedby", "approvaltoken",
            "permission", "permissions", "proposalid", "token", "secret",
            "bindingtoken", "confirmambiguous",
            // Temporary entity / player UUIDs
            "entityuuid", "targetentityuuid", "vehicleuuid", "owneruuid", "playeruuid",
            // Ephemeral container / menu IDs
            "containerid", "windowid", "menuid", "containersyncid", "syncid",
            // Hardcoded menu slot indices & generations
            "slot", "slots", "slotindex", "slotid", "expectedmenugen", "menugen"
        )

        private val ENTITY_TARGET_TYPES = setOf("attack_entity", "use_entity", "mount_entity")

        @JvmStatic
        fun sanitizeStepsJson(rawStepsJson: String): String =
            sanitizeStepsArray(parseStepsArray(rawStepsJson)).toString()

        internal fun parseStepsArray(rawStepsJson: String): JsonArray {
            val trimmed = rawStepsJson.trim()
            val parsed = try {
                JsonParser.parseString(trimmed)
            } catch (e: JsonParseException) {
                throw IllegalArgumentException("stepsJson is not valid JSON", e)
            }
            require(parsed.isJsonArray) { "stepsJson must be a JSON array" }
            val array = parsed.asJsonArray
            require(array.size() > 0) { "Reusable step template must contain at least one step" }
            return array
        }

        internal fun sanitizeStepsArray(array: JsonArray): JsonArray {
            require(array.size() > 0) { "Reusable step template must contain at least one step" }
            val out = JsonArray()
            for (element in array) {
                require(element.isJsonObject) { "Each step in reusable template must be a JSON object" }
                val step = sanitizeObject(element.asJsonObject)
                validateSanitizedStep(step)
                out.add(step)
            }
            return out
        }

        private fun sanitizeObject(obj: JsonObject): JsonObject {
            val clean = JsonObject()
            for ((key, value) in obj.entrySet()) {
                val canonical = key.lowercase(Locale.ROOT).replace("_", "")
                if (canonical in FORBIDDEN_CANONICAL_KEYS) {
                    continue
                }
                val sanitizedValue = sanitizeElement(value)
                // Drop empty raw_extras / rawExtras after stripping forbidden entries
                if ((canonical == "rawextras") && sanitizedValue.isJsonObject && sanitizedValue.asJsonObject.size() == 0) {
                    continue
                }
                clean.add(key, sanitizedValue)
            }
            return clean
        }

        private fun sanitizeElement(element: JsonElement): JsonElement = when {
            element.isJsonObject -> sanitizeObject(element.asJsonObject)
            element.isJsonArray -> JsonArray().also { arr ->
                for (child in element.asJsonArray) {
                    if (child.isJsonObject) {
                        val cleanedChild = sanitizeObject(child.asJsonObject)
                        if (cleanedChild.has("type")) {
                            validateSanitizedStep(cleanedChild)
                        }
                        arr.add(cleanedChild)
                    } else {
                        arr.add(sanitizeElement(child))
                    }
                }
            }
            else -> element.deepCopy()
        }

        private fun validateSanitizedStep(step: JsonObject) {
            val type = readOptionalString(step, "type")?.lowercase(Locale.ROOT) ?: return
            require(type != "menu_click") {
                "Reusable step template forbids 'menu_click' steps because hardcoded menu slot indices are not reusable"
            }
            if (type in ENTITY_TARGET_TYPES) {
                val entityType = readOptionalString(step, "entity_type") ?: readOptionalString(step, "entityType")
                require(!entityType.isNullOrBlank()) {
                    "Reusable '$type' step requires parameterized 'entity_type' after stripping temporary 'entity_uuid'"
                }
            }
        }

        internal fun extractRecipeIds(array: JsonArray): List<String> {
            val found = LinkedHashSet<String>()
            fun walk(el: JsonElement) {
                when {
                    el.isJsonObject -> {
                        for ((key, value) in el.asJsonObject.entrySet()) {
                            val canonical = key.lowercase(Locale.ROOT).replace("_", "")
                            if (canonical == "recipeid" && value.isJsonPrimitive && value.asJsonPrimitive.isString) {
                                val recipeId = value.asString.trim()
                                if (recipeId.isNotEmpty() && !isPlaceholder(recipeId)) {
                                    found.add(recipeId)
                                }
                            } else {
                                walk(value)
                            }
                        }
                    }
                    el.isJsonArray -> el.asJsonArray.forEach(::walk)
                }
            }
            walk(array)
            return found.toList()
        }

        private fun isPlaceholder(value: String): Boolean =
            (value.startsWith("{{") && value.endsWith("}}")) ||
                (value.startsWith("\${") && value.endsWith("}")) ||
                (value.startsWith("<") && value.endsWith(">"))

        internal fun toJsonStringArray(values: List<String>): JsonArray =
            JsonArray().also { arr -> cleanStrings(values).forEach(arr::add) }

        internal fun readStringArray(obj: JsonObject, key: String): List<String> {
            val el = obj.get(key) ?: return emptyList()
            if (!el.isJsonArray) return emptyList()
            return el.asJsonArray
                .filter { it.isJsonPrimitive && it.asJsonPrimitive.isString }
                .map { it.asString.trim() }
                .filter { it.isNotEmpty() }
                .distinct()
        }

        internal fun readOptionalString(obj: JsonObject, key: String): String? {
            val el = obj.get(key) ?: return null
            if (el.isJsonNull || !el.isJsonPrimitive || !el.asJsonPrimitive.isString) return null
            return el.asString.trim().takeIf { it.isNotEmpty() }
        }

        private fun cleanStrings(values: List<String>): List<String> =
            values.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    }
}
