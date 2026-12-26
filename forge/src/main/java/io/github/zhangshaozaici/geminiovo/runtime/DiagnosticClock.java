package io.github.zhangshaozaici.geminiovo.runtime;

/** Per-world stopwatch for optional profiling only. Never drives a deadline or a game action. */
public final class DiagnosticClock {
    private final boolean profiling = Boolean.getBoolean("geminiovo.diagnostics");
    private volatile boolean recording;

    void recorderPresent(boolean present) {
        recording = present;
    }

    boolean enabled() {
        return profiling || recording;
    }

    public long start() {
        return enabled() ? System.nanoTime() : 0L;
    }
}
