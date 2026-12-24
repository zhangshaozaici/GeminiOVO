import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Opt-in, read-only alignment helper for explicitly supplied authorized numeric host usage exports.
// Never scans home directories, conversation logs, transcripts, chat, or prompts.
const METRIC_KEYS = ["input_tokens", "cache_read_tokens", "output_tokens", "cost_usd"];
const OVERLAP_MODES = new Set(["inclusive", "exclusive", "unknown"]);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const GAME_NUMERIC_KEYS = [
  "duration_s", "hurt_count", "death_count", "stop_count", "max_stop_latency_ms",
  "physics_advance_final", "brief_state_changes", "jobs_recorded", "total_delivered",
  "total_deficit", "resync_count", "missing_receipts", "disconnect_count",
  "lookahead_hit_rate", "recorder_own_mcp_calls", "recorder_mcp_calls_server",
  "agent_mcp_roundtrips", "raw_total_mcp_roundtrips", "agent_mcp_roundtrips_est",
  "model_wakeups",
];

function isNonNegFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function roundCost(value) {
  return Number(value.toFixed(6));
}

function normalizeOverlapMode(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return OVERLAP_MODES.has(trimmed) ? trimmed : null;
}

function detectFormat(filePath, explicitFormat) {
  if (explicitFormat === "json" || explicitFormat === "ndjson") return explicitFormat;
  return filePath.toLowerCase().endsWith(".ndjson") ? "ndjson" : "json";
}

export function parseUsageContent(text, format = "json") {
  if (typeof text !== "string") throw new Error("invalid_usage_content");
  let declaredOverlapMode = null;
  let records = [];
  if (format === "ndjson") {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        throw new Error("invalid_usage_json");
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        throw new Error("invalid_usage_record");
      }
      records.push(obj);
    }
  } else {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("invalid_usage_json");
    }
    if (Array.isArray(parsed)) {
      records = parsed;
    } else if (parsed && typeof parsed === "object") {
      if (parsed.overlap_mode !== undefined) {
        declaredOverlapMode = normalizeOverlapMode(parsed.overlap_mode);
      } else if (typeof parsed.input_includes_cache_read === "boolean") {
        declaredOverlapMode = parsed.input_includes_cache_read ? "inclusive" : "exclusive";
      }
      if (Array.isArray(parsed.turns)) {
        records = parsed.turns;
      } else {
        records = [parsed];
      }
    } else {
      throw new Error("invalid_usage_record");
    }
  }
  return { records, declaredOverlapMode };
}

function sanitizeGameSummary(summary) {
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) return null;
  const out = {};
  for (const key of GAME_NUMERIC_KEYS) {
    if (isNonNegFinite(summary[key])) out[key] = summary[key];
    else if (summary[key] === null) out[key] = null;
  }
  if (typeof summary.mcp_roundtrip_source === "string"
      && ["server_separated", "client_estimated", "unavailable"].includes(summary.mcp_roundtrip_source)) {
    out.mcp_roundtrip_source = summary.mcp_roundtrip_source;
  }
  if (summary.tick_ms_summary && typeof summary.tick_ms_summary === "object") {
    const t = {};
    for (const k of ["samples", "median_avg", "median_max", "p95_avg", "p95_max"]) {
      if (isNonNegFinite(summary.tick_ms_summary[k])) t[k] = summary.tick_ms_summary[k];
      else if (summary.tick_ms_summary[k] === null) t[k] = null;
    }
    out.tick_ms_summary = t;
  }
  if (Array.isArray(summary.unavailable_metrics)) {
    out.unavailable_metrics = summary.unavailable_metrics
      .filter((v) => typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v));
  }
  return out;
}

export function alignHostUsage({ records, overlapMode = "unknown", sessionSummary = null } = {}) {
  if (!Array.isArray(records)) throw new Error("invalid_usage_records");
  let effectiveMode = normalizeOverlapMode(overlapMode) ?? "unknown";
  let overlapConflict = false;
  let droppedFieldsCount = 0;
  let rejectedRecordsCount = 0;
  const rejectedValueCounts = Object.create(null);
  const measuredTurns = Object.create(null);
  const missingTurns = Object.create(null);
  const partialSums = Object.create(null);
  const sawMetricValue = Object.create(null);
  for (const key of METRIC_KEYS) {
    measuredTurns[key] = 0;
    missingTurns[key] = 0;
    partialSums[key] = 0;
    sawMetricValue[key] = false;
  }

  const turns = [];
  const allowedRecordKeys = new Set([
    ...METRIC_KEYS, "turn_index", "timestamp_ms", "timestamp",
    "overlap_mode", "input_includes_cache_read",
  ]);
  const perRecordModes = new Set();

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
      rejectedRecordsCount++;
      continue;
    }
    for (const k of Object.keys(rec)) {
      if (!allowedRecordKeys.has(k)) droppedFieldsCount++;
    }
    let recMode = null;
    if (rec.overlap_mode !== undefined) {
      recMode = normalizeOverlapMode(rec.overlap_mode);
      if (recMode === null) {
        rejectedValueCounts.overlap_mode = (rejectedValueCounts.overlap_mode ?? 0) + 1;
      }
    } else if (rec.input_includes_cache_read !== undefined) {
      if (typeof rec.input_includes_cache_read === "boolean") {
        recMode = rec.input_includes_cache_read ? "inclusive" : "exclusive";
      } else {
        rejectedValueCounts.input_includes_cache_read = (rejectedValueCounts.input_includes_cache_read ?? 0) + 1;
      }
    }
    if (recMode && recMode !== "unknown") perRecordModes.add(recMode);

    const turn = {
      turn_index: Number.isSafeInteger(rec.turn_index) && rec.turn_index >= 0 ? rec.turn_index : i + 1,
    };
    if (rec.turn_index !== undefined && !(Number.isSafeInteger(rec.turn_index) && rec.turn_index >= 0)) {
      rejectedValueCounts.turn_index = (rejectedValueCounts.turn_index ?? 0) + 1;
    }
    if (rec.timestamp_ms !== undefined) {
      if (Number.isSafeInteger(rec.timestamp_ms) && rec.timestamp_ms >= 0) turn.timestamp_ms = rec.timestamp_ms;
      else rejectedValueCounts.timestamp_ms = (rejectedValueCounts.timestamp_ms ?? 0) + 1;
    } else if (rec.timestamp !== undefined) {
      if (typeof rec.timestamp === "string" && ISO_UTC_RE.test(rec.timestamp)) turn.timestamp = rec.timestamp;
      else rejectedValueCounts.timestamp = (rejectedValueCounts.timestamp ?? 0) + 1;
    }

    for (const key of METRIC_KEYS) {
      const val = rec[key];
      if (val === undefined || val === null || val === "unmeasured") {
        turn[key] = "unmeasured";
        missingTurns[key]++;
      } else if (isNonNegFinite(val)) {
        turn[key] = key === "cost_usd" ? roundCost(val) : val;
        measuredTurns[key]++;
        partialSums[key] += val;
        sawMetricValue[key] = true;
      } else {
        turn[key] = "unmeasured";
        missingTurns[key]++;
        rejectedValueCounts[key] = (rejectedValueCounts[key] ?? 0) + 1;
      }
    }
    turns.push(turn);
  }

  // Reconcile declared overlap mode against per-record declarations and numeric invariants.
  if (perRecordModes.size > 1) {
    overlapConflict = true;
  } else if (perRecordModes.size === 1) {
    const [onlyMode] = perRecordModes;
    if (effectiveMode !== "unknown" && effectiveMode !== onlyMode) overlapConflict = true;
    else effectiveMode = onlyMode;
  }
  if (effectiveMode === "inclusive") {
    for (const turn of turns) {
      if (typeof turn.input_tokens === "number" && typeof turn.cache_read_tokens === "number"
          && turn.cache_read_tokens > turn.input_tokens) {
        overlapConflict = true;
        break;
      }
    }
  }
  if (overlapConflict) {
    effectiveMode = "unknown";
  }

  const totals = {};
  const unavailableMetrics = new Set();
  const formattedPartialSums = {};
  for (const key of METRIC_KEYS) {
    formattedPartialSums[key] = sawMetricValue[key]
      ? (key === "cost_usd" ? roundCost(partialSums[key]) : partialSums[key])
      : null;
    if (turns.length === 0 || missingTurns[key] > 0) {
      totals[key] = "unmeasured";
      unavailableMetrics.add(key);
    } else {
      totals[key] = key === "cost_usd" ? roundCost(partialSums[key]) : partialSums[key];
    }
  }

  if (typeof totals.input_tokens === "number" && typeof totals.cache_read_tokens === "number") {
    if (effectiveMode === "inclusive") {
      totals.total_input_tokens = totals.input_tokens;
      totals.uncached_input_tokens = turns.reduce((acc, t) => acc + (t.input_tokens - t.cache_read_tokens), 0);
    } else if (effectiveMode === "exclusive") {
      totals.uncached_input_tokens = totals.input_tokens;
      totals.total_input_tokens = totals.input_tokens + totals.cache_read_tokens;
    } else {
      totals.uncached_input_tokens = "unmeasured";
      totals.total_input_tokens = "unmeasured";
      unavailableMetrics.add("uncached_input_tokens");
      unavailableMetrics.add("total_input_tokens");
    }
  } else {
    totals.uncached_input_tokens = "unmeasured";
    totals.total_input_tokens = "unmeasured";
    unavailableMetrics.add("uncached_input_tokens");
    unavailableMetrics.add("total_input_tokens");
  }

  if (typeof totals.total_input_tokens === "number" && typeof totals.output_tokens === "number") {
    totals.total_tokens = totals.total_input_tokens + totals.output_tokens;
  } else {
    totals.total_tokens = "unmeasured";
    unavailableMetrics.add("total_tokens");
  }

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    game_side: sanitizeGameSummary(sessionSummary),
    host_usage: {
      source: "host_authorized_export",
      declared_overlap_mode: normalizeOverlapMode(overlapMode) ?? "unknown",
      effective_overlap_mode: effectiveMode,
      overlap_conflict: overlapConflict,
      turns_count: turns.length,
      rejected_records_count: rejectedRecordsCount,
      dropped_fields_count: droppedFieldsCount,
      rejected_value_counts: { ...rejectedValueCounts },
      measured_turns: { ...measuredTurns },
      missing_turns: { ...missingTurns },
      partial_sums: formattedPartialSums,
      turns,
      totals,
      unavailable_metrics: [...unavailableMetrics].sort(),
    },
  };
}

export function alignHostUsageFile({ usagePath, summaryPath = null, overlapMode = null, format = null, outPath = null } = {}) {
  if (typeof usagePath !== "string" || !usagePath.trim()) {
    throw new Error("usage_path_required");
  }
  const resolvedUsage = path.resolve(usagePath);
  const raw = fs.readFileSync(resolvedUsage, "utf8");
  const { records, declaredOverlapMode } = parseUsageContent(raw, detectFormat(resolvedUsage, format));
  const summary = summaryPath ? JSON.parse(fs.readFileSync(path.resolve(summaryPath), "utf8")) : null;
  const mode = overlapMode ? normalizeOverlapMode(overlapMode) : (declaredOverlapMode ?? "unknown");
  if (overlapMode && mode === null) {
    throw new Error("invalid_overlap_mode");
  }
  const aligned = alignHostUsage({ records, overlapMode: mode, sessionSummary: summary });
  if (outPath) {
    const target = path.resolve(outPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target + ".tmp", JSON.stringify(aligned, null, 2) + "\n", "utf8");
    fs.renameSync(target + ".tmp", target);
  }
  return aligned;
}

function parseCliArgs(argv) {
  const opts = { usagePath: null, summaryPath: null, overlapMode: null, format: null, outPath: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--usage" && i + 1 < argv.length) opts.usagePath = argv[++i];
    else if (arg === "--summary" && i + 1 < argv.length) opts.summaryPath = argv[++i];
    else if (arg === "--overlap" && i + 1 < argv.length) opts.overlapMode = argv[++i];
    else if (arg === "--format" && i + 1 < argv.length) opts.format = argv[++i];
    else if (arg === "--out" && i + 1 < argv.length) opts.outPath = argv[++i];
    else throw new Error("invalid_argument");
  }
  if (!opts.usagePath) throw new Error("usage_path_required");
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const aligned = alignHostUsageFile(opts);
    if (!opts.outPath) process.stdout.write(JSON.stringify(aligned, null, 2) + "\n");
  } catch (err) {
    const code = typeof err?.message === "string" && /^[a-z0-9_]+$/.test(err.message)
      ? err.message
      : (typeof err?.code === "string" ? err.code : "usage_align_failed");
    process.stderr.write(`error=${code}\n`);
    process.exitCode = 1;
  }
}
