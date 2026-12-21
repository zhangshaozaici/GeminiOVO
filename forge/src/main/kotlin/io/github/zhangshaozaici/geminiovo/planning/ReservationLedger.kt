package io.github.zhangshaozaici.geminiovo.planning

/**
 * Separated accounting of remaining items to collect versus items confirmed delivered to the owner.
 */
data class DeliveryGap(
    val stillNeededToCollect: Int,
    val ownerConfirmedDelivered: Int,
    val deliveryRemaining: Int
)

/**
 * Thread-safe per-job reservation ledger preventing concurrent jobs from double-counting
 * or stealing confirmed, unprotected companion stock.
 *
 * Pure Kotlin deterministic state with zero Minecraft object references.
 */
class ReservationLedger {

    private val reservations: MutableMap<String, MutableMap<String, Int>> = HashMap()

    @Synchronized
    fun reserve(
        jobId: String,
        itemId: String,
        requestedCount: Int,
        confirmedUnprotectedStock: Int
    ): Int {
        val safeRequested = requestedCount.coerceAtLeast(0)
        val safeStock = confirmedUnprotectedStock.coerceAtLeast(0)
        val available = (safeStock - reservedByOthersLocked(jobId, itemId)).coerceAtLeast(0)
        val granted = minOf(safeRequested, available)
        if (granted > 0) {
            reservations.getOrPut(jobId) { HashMap() }[itemId] = granted
        } else {
            val jobMap = reservations[jobId]
            if (jobMap != null) {
                jobMap.remove(itemId)
                if (jobMap.isEmpty()) {
                    reservations.remove(jobId)
                }
            }
        }
        return granted
    }

    @Synchronized
    fun release(jobId: String) {
        reservations.remove(jobId)
    }

    @Synchronized
    fun snapshot(jobId: String): Map<String, Int> =
        reservations[jobId]?.toMap() ?: emptyMap()

    @Synchronized
    fun replace(jobId: String, newReservations: Map<String, Int>) {
        if (newReservations.isEmpty()) {
            reservations.remove(jobId)
            return
        }
        val cleaned = LinkedHashMap<String, Int>(newReservations.size)
        for ((itemId, count) in newReservations) {
            if (count > 0) cleaned[itemId] = count
        }
        if (cleaned.isEmpty()) {
            reservations.remove(jobId)
        } else {
            reservations[jobId] = cleaned
        }
    }

    @Synchronized
    fun reservedByOthers(jobId: String, itemId: String): Int =
        reservedByOthersLocked(jobId, itemId)

    @Synchronized
    fun availableForJob(
        jobId: String,
        confirmedUnprotectedStock: Map<String, Int>
    ): Map<String, Int> = availableForJob(jobId, confirmedUnprotectedStock, emptyMap())

    @Synchronized
    fun availableForJob(
        jobId: String,
        confirmedUnprotectedStock: Map<String, Int>,
        pendingOutgoingByItem: Map<String, Int>
    ): Map<String, Int> {
        if (confirmedUnprotectedStock.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, Int>(confirmedUnprotectedStock.size)
        for ((itemId, rawCount) in confirmedUnprotectedStock) {
            val safeStock = rawCount.coerceAtLeast(0)
            val pendingOutgoing = (pendingOutgoingByItem[itemId] ?: 0).coerceAtLeast(0)
            result[itemId] = (safeStock - reservedByOthersLocked(jobId, itemId) - pendingOutgoing).coerceAtLeast(0)
        }
        return result
    }

    private fun reservedByOthersLocked(jobId: String, itemId: String): Int {
        var total = 0
        for ((ownerJobId, jobMap) in reservations) {
            if (ownerJobId == jobId) continue
            total += (jobMap[itemId] ?: 0).coerceAtLeast(0)
        }
        return total
    }

    companion object {
        /**
         * Computes remaining collection need separately from confirmed owner deliveries.
         * When [sourceRestricted] is true (e.g. "from this chest"), existing companion stock is not deducted.
         */
        @JvmStatic
        fun computeGap(
            requested: Int,
            availableUnreserved: Int,
            sourceRestricted: Boolean,
            ownerConfirmedDelivered: Int
        ): DeliveryGap {
            val safeRequested = requested.coerceAtLeast(0)
            val safeAvailable = availableUnreserved.coerceAtLeast(0)
            val safeDelivered = ownerConfirmedDelivered.coerceAtLeast(0)
            val stillNeededToCollect = if (sourceRestricted) {
                safeRequested
            } else {
                (safeRequested - safeAvailable).coerceAtLeast(0)
            }
            val deliveryRemaining = (safeRequested - safeDelivered).coerceAtLeast(0)
            return DeliveryGap(
                stillNeededToCollect = stillNeededToCollect,
                ownerConfirmedDelivered = safeDelivered,
                deliveryRemaining = deliveryRemaining
            )
        }
    }
}
