package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;

import javax.annotation.Nullable;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * Bounded request deduplication index keyed by request_id.
 */
public final class RequestDedupIndex {
    public static final int DEFAULT_MAX_ENTRIES = 65_536;

    public record DedupEntry(
        String requestId,
        String payloadHash,
        String jobId,
        int planRev,
        @Nullable JobStatus status
    ) {}

    public record LookupResult(
        boolean found,
        boolean conflict,
        @Nullable String jobId,
        int lastPlanRev,
        @Nullable JobStatus lastStatus
    ) {}

    private final int maxEntries;
    private final LinkedHashMap<String, DedupEntry> entries = new LinkedHashMap<>();

    public RequestDedupIndex() {
        this(DEFAULT_MAX_ENTRIES);
    }

    public RequestDedupIndex(int maxEntries) {
        if (maxEntries < 1) {
            throw new IllegalArgumentException("maxEntries must be >= 1, got " + maxEntries);
        }
        this.maxEntries = maxEntries;
    }

    public static String normalizeAndValidatePriority(@Nullable String priority) {
        if (priority == null || priority.isBlank()) {
            return "normal";
        }
        String norm = priority.trim().toLowerCase(Locale.ROOT);
        if ("normal".equals(norm) || "preempt".equals(norm) || "urgent".equals(norm)) {
            return norm;
        }
        throw new IllegalArgumentException(
            "Invalid priority '" + priority + "'; expected 'normal', 'preempt', or 'urgent'"
        );
    }

    public static String computePayloadSignature(
        @Nullable String worldId,
        @Nullable String priority,
        @Nullable String goal,
        @Nullable PlanBudgetDto budget,
        @Nullable List<PlanStepDto> steps
    ) {
        String effectivePriority = normalizeAndValidatePriority(priority);
        PlanBudgetDto effectiveBudget = budget == null ? PlanBudgetDto.defaults() : budget;
        String raw = Objects.toString(worldId, "")
            + "\u0000" + effectivePriority
            + "\u0000" + Objects.toString(goal, "")
            + "\u0000" + effectiveBudget
            + "\u0000" + Objects.toString(steps, "[]");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest(raw.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 MessageDigest unavailable", e);
        }
    }

    public synchronized LookupResult lookup(String requestId, String payloadHash) {
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(payloadHash, "payloadHash");
        DedupEntry entry = entries.get(requestId);
        if (entry == null) {
            return new LookupResult(false, false, null, 0, null);
        }
        return new LookupResult(true, !entry.payloadHash().equals(payloadHash), entry.jobId(), entry.planRev(), entry.status());
    }

    public synchronized boolean canAcceptNew(String requestId) {
        Objects.requireNonNull(requestId, "requestId");
        return entries.containsKey(requestId) || entries.size() < maxEntries;
    }

    public synchronized void record(
        String requestId,
        String jobId,
        String payloadHash,
        int planRev,
        @Nullable JobStatus status
    ) {
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(jobId, "jobId");
        Objects.requireNonNull(payloadHash, "payloadHash");
        if (!entries.containsKey(requestId) && entries.size() >= maxEntries) {
            throw new IllegalStateException("RequestDedupIndex capacity reached (" + maxEntries + ")");
        }
        entries.put(requestId, new DedupEntry(requestId, payloadHash, jobId, planRev, status));
    }

    public synchronized void updateStatus(@Nullable String requestId, int planRev, @Nullable JobStatus status) {
        if (requestId == null) {
            return;
        }
        DedupEntry prev = entries.get(requestId);
        if (prev != null) {
            entries.put(requestId, new DedupEntry(prev.requestId(), prev.payloadHash(), prev.jobId(), planRev, status));
        }
    }

    public synchronized int size() {
        return entries.size();
    }

    public int maxEntries() {
        return maxEntries;
    }

    public synchronized void clear() {
        entries.clear();
    }
}
