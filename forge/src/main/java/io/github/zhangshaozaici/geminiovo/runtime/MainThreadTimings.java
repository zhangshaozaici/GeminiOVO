package io.github.zhangshaozaici.geminiovo.runtime;

import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

/** One writer on the server, readers on HTTP workers. Only copy primitive samples under the lock. */
final class MainThreadTimings {
    private final Map<String, Window> stages = new LinkedHashMap<>();
    final Window tick = stage("forge_tick"), tickEnd = stage("companion_tick_end"),
        spatial = stage("spatial_refresh"), plan = stage("action_control"), physics = stage("physics"), publish = stage("publish"),
        queue = stage("mcp_queue"), observe = stage("observe"), submit = stage("submit"),
        join = stage("join"), other = stage("other_tools");

    private Window stage(String name) {
        Window window = new Window();
        stages.put(name, window);
        return window;
    }

    Window tool(String name) {
        return switch (name) {
            case "observe" -> observe;
            case "plan_submit" -> submit;
            case "companion_join" -> join;
            default -> other;
        };
    }

    Map<String, Object> snapshot() {
        Map<String, Object> result = new LinkedHashMap<>();
        stages.forEach((name, window) -> {
            var stats = window.snapshot();
            if (!stats.isEmpty()) result.put(name, stats);
        });
        return result;
    }

    static final class Window {
        private long[] samples;
        private long count, total, peak, peakTick, over50, over100, over200, excess, consecutive, longest;

        long record(long start, long tick) {
            if (start == 0L) return 0L;
            long elapsed = System.nanoTime() - start;
            add(elapsed, tick);
            return elapsed;
        }

        synchronized void add(long ns, long tick) {
            if (samples == null) samples = new long[2048];
            samples[(int) (count++ % samples.length)] = ns;
            total += ns;
            if (ns > peak) { peak = ns; peakTick = tick; }
            if (ns > 50_000_000) {
                over50++;
                excess += ns - 50_000_000;
                longest = Math.max(longest, ++consecutive);
            } else consecutive = 0;
            if (ns > 100_000_000) over100++;
            if (ns > 200_000_000) over200++;
        }

        Map<String, Object> snapshot() {
            long[] sorted;
            Map<String, Object> out = new LinkedHashMap<>();
            synchronized (this) {
                if (count == 0) return Map.of();
                sorted = Arrays.copyOf(samples, (int) Math.min(count, samples.length));
                out.put("count", count);
                out.put("total_ms", ms(total));
                out.put("peak_ms", ms(peak));
                out.put("peak_tick", peakTick);
                out.put("over_50", over50);
                out.put("excess_50_ms", ms(excess));
                out.put("longest_over_50", longest);
                out.put("over_100", over100);
                out.put("over_200", over200);
            }
            Arrays.sort(sorted);
            out.put("window", sorted.length);
            out.put("p50_ms", quantile(sorted, 0.50));
            out.put("p95_ms", quantile(sorted, 0.95));
            out.put("p99_ms", quantile(sorted, 0.99));
            out.put("p999_ms", quantile(sorted, 0.999));
            return out;
        }

        private static double quantile(long[] values, double p) {
            return ms(values[(int) Math.ceil(values.length * p) - 1]);
        }
        private static double ms(long ns) { return Math.round(ns / 1000.0) / 1000.0; }
    }
}
