import { SCRIPT_CAPABILITIES } from '../contracts/index.js';

const SAFE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,47}$/;
const NUMERIC_ONLY_RE = /^[0-9.:-]+$/;
const READ_CAPABILITIES = new Set(
  SCRIPT_CAPABILITIES.filter((cap) => cap.kind === 'read').map((cap) => cap.id),
);
const INVALIDATION_CAUSES = new Set(['changed', 'snapshot_changed', 'world_changed', 'corridor_changed', 'plan_invalidated']);

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const round1 = (n: number): number => Number(n.toFixed(1));
const round2 = (n: number): number => Number(n.toFixed(2));
const pct = (part: number, total: number): number => (total > 0 ? round1((part / total) * 100) : 0);

/**
 * Accepts only short identifier tags (snake_case, kebab-case, camelCase, colon-scoped),
 * lowercasing ALL_CAPS constants while rejecting sentences, coordinates, or user text.
 */
export function sanitizeMetricTag(raw: unknown, fallback?: string): string;
export function sanitizeMetricTag(raw: unknown, fallback: null): string | null;
export function sanitizeMetricTag(raw: unknown, fallback: string | null = 'other_error'): string | null {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!SAFE_TAG_RE.test(trimmed) || NUMERIC_ONLY_RE.test(trimmed)) {
    return fallback;
  }
  return /[a-z]/.test(trimmed) ? trimmed : trimmed.toLowerCase();
}

function formatDurationMs(ms: unknown): string {
  const safe = Math.max(0, Math.round(num(ms)));
  if (safe < 1000) return `${safe}ms`;
  const sec = safe / 1000;
  if (sec < 60) return `${round1(sec)}s`;
  const min = Math.floor(sec / 60);
  const remSec = round1(sec - min * 60);
  if (min < 60) return `${min}m${remSec}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

function bar(part: number, total: number, width = 10): string {
  if (!total || total <= 0 || !part || part <= 0) return '░'.repeat(width);
  const filled = Math.max(1, Math.min(width, Math.round((part / total) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function collectWriteDispatchTotals(snap: any) {
  const v5de = snap?.v5_breakdown?.dispatch_effects;
  if (v5de && typeof v5de === 'object') {
    const notSent = num(v5de.not_sent);
    const sentConfirmed = num(v5de.sent_confirmed);
    const sentPartial = num(v5de.sent_partial);
    const sentUnknown = num(v5de.sent_unknown);
    const inDoubt = num(v5de.in_doubt);
    const sentTotal = sentConfirmed + sentPartial + sentUnknown + inDoubt;
    return {
      not_sent: notSent,
      sent_confirmed: sentConfirmed,
      sent_partial: sentPartial,
      sent_unknown: sentUnknown,
      in_doubt: inDoubt,
      sent_total: sentTotal,
      unknown_or_indoubt: sentUnknown + inDoubt,
    };
  }
  return {
    not_sent: 0,
    sent_confirmed: 0,
    sent_partial: 0,
    sent_unknown: 0,
    in_doubt: 0,
    sent_total: 0,
    unknown_or_indoubt: 0,
  };
}

function collectTopSlowCaps(capabilities: Record<string, any> = {}, limit = 5) {
  return (Object.entries(capabilities) as [string, any][])
    .filter(([, s]) => num(s?.calls) > 0)
    .map(([id, s]) => ({
      id,
      calls: num(s.calls),
      errors: num(s.errors),
      avg_ms: num(s.avg_ms),
      p95_ms: num(s.p95_ms),
      max_ms: num(s.max_ms),
    }))
    .sort((a, b) => b.p95_ms - a.p95_ms || b.avg_ms - a.avg_ms || a.id.localeCompare(b.id))
    .slice(0, limit);
}

function collectTopFailingCaps(snap: any, limit = 5) {
  const capabilities: Record<string, any> = snap?.smoothness?.capabilities ?? {};
  const outcomes: Record<string, any> = snap?.smoothness?.capability_outcomes ?? {};
  const uniqueIssueCalls: Record<string, any> = snap?.smoothness?.capability_issue_calls ?? {};
  const rows: any[] = [];
  for (const [id, s] of Object.entries(capabilities) as [string, any][]) {
    const calls = num(s?.calls);
    if (calls <= 0) continue;
    const errors = num(s?.errors);
    const out = outcomes[id] ?? {};
    const blocked = num(out.blocked);
    const partial = num(out.partial);
    const unconfirmed = num(out.unconfirmed);
    const issues = errors + blocked + unconfirmed;
    if (issues <= 0 && partial <= 0) continue;
    const rawUnique = Object.hasOwn(uniqueIssueCalls, id)
      ? num(uniqueIssueCalls[id])
      : Math.min(calls, errors + Math.max(blocked, partial, unconfirmed));
    const issueCalls = Math.min(calls, Math.max(0, rawUnique));
    rows.push({
      id,
      calls,
      errors,
      blocked,
      partial,
      unconfirmed,
      issue_calls: issueCalls,
      issue_rate_pct: pct(issueCalls, calls),
    });
  }
  return rows
    .sort((a, b) => b.issue_calls - a.issue_calls || b.issue_rate_pct - a.issue_rate_pct)
    .slice(0, limit);
}

function collectTopReasons(snap: any, limit = 8) {
  const combined = new Map<string, number>();
  const blockReasons = snap?.v5_breakdown?.block_reasons ?? {};
  for (const [k, v] of Object.entries(blockReasons)) {
    const n = num(v);
    if (n > 0) combined.set(k, (combined.get(k) ?? 0) + n);
  }
  for (const [k, v] of Object.entries(snap?.error_codes ?? {})) {
    const tag = sanitizeMetricTag(k, 'other_error');
    const n = num(v);
    if (n > 0 && !combined.has(tag)) combined.set(tag, n);
  }
  return [...combined.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, limit);
}

function collectSearchBudgetSplit(snap: any): Array<[string, number]> {
  const combined = new Map<string, number>();
  for (const [k, v] of Object.entries(snap?.v5_breakdown?.search_budget_causes ?? {})) {
    const n = num(v);
    if (n > 0 && !INVALIDATION_CAUSES.has(k)) combined.set(k, (combined.get(k) ?? 0) + n);
  }
  for (const [k, v] of Object.entries(snap?.v5_breakdown?.block_reasons ?? {})) {
    const n = num(v);
    if (n <= 0) continue;
    let sub = null;
    if (k.startsWith('search_budget:')) sub = k.slice('search_budget:'.length);
    else if (k.startsWith('search_budget_') && k !== 'search_budget') sub = k.slice('search_budget_'.length);
    if (sub && !INVALIDATION_CAUSES.has(sub) && !combined.has(sub)) combined.set(sub, n);
  }
  return [...combined.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function collectInvalidationCauses(snap: any): Array<[string, number]> {
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(snap?.v5_breakdown?.invalidation_causes ?? {})) {
    const n = num(v);
    if (n > 0) entries.push([k, n]);
  }
  return entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Computes rule-based anomaly alerts, confirmation rates, and bottlenecks from a metrics snapshot.
 */
export function computeDiagnosis(snapshot: any) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const tp = snap.tokens_and_payload ?? {};
  const rs = tp.runtime_state ?? {};
  const trunc = tp.script_truncations ?? {};
  const sm = snap.smoothness ?? {};
  const scripts = sm.scripts ?? {};
  const receipt = sm.receipt_outcomes ?? {};
  const body = sm.body ?? null;
  const bodyTimeline = sm.body_timeline ?? {};
  const signals = snap.v5_breakdown?.signals ?? {};
  const dispatch = collectWriteDispatchTotals(snap);

  const v5ConfirmationRate =
    dispatch.sent_total > 0 ? round1((dispatch.sent_confirmed / dispatch.sent_total) * 100) : null;
  const knownRejected = num(signals.known_rejected_count);
  const goalNotMet = num(signals.goal_not_met_count);
  const trueUnknown = signals.true_unknown_count !== undefined
    ? num(signals.true_unknown_count)
    : dispatch.unknown_or_indoubt;

  const jobsTotal = num(scripts.jobs_total);
  const estTotalTokens = num(tp.est_total_tokens);
  const estTokensPerJob = jobsTotal > 0 ? round1(estTotalTokens / jobsTotal) : 0;

  const alerts: Array<{ severity: string; code: string; summary: string }> = [];
  const pushAlert = (severity: string, code: string, summary: string) => alerts.push({ severity, code, summary });

  if (dispatch.unknown_or_indoubt > 0) {
    pushAlert('critical', 'unknown_effects', `${dispatch.unknown_or_indoubt} sent write call(s) ended unknown or inDoubt`);
  }
  if (num(receipt.write_error) > 0) {
    pushAlert('critical', 'bridge_write_error', `${num(receipt.write_error)} stdio receipt write error(s)`);
  }
  if (num(signals.cursor_unknown_count) > 0) {
    pushAlert('critical', 'window_cursor_unknown', `${num(signals.cursor_unknown_count)} window op(s) left cursor_unknown`);
  }
  const activeFenced = signals.active_fenced_cells !== undefined ? num(signals.active_fenced_cells) : num(signals.fenced_count);
  const fencedTotal = signals.fenced_events_total !== undefined ? num(signals.fenced_events_total) : num(signals.fenced_count);
  if (activeFenced > 0) {
    pushAlert('critical', 'fenced_write_cells', `${activeFenced} active write fence lock(s) remaining (${fencedTotal} total fenced events)`);
  } else if (fencedTotal > 0) {
    pushAlert('warn', 'fenced_write_events', `${fencedTotal} historical fenced write event(s), 0 active locks remaining`);
  }

  if (num(rs.renders) >= 15 && num(rs.saved_pct) < 30) {
    pushAlert('warn', 'low_delta_savings', `runtime_state delta savings is ${num(rs.saved_pct)}% (< 30%)`);
  }
  const stallP95 = num(bodyTimeline?.stall_with_move_intent_ms?.p95_ms);
  if (num(bodyTimeline?.stall_with_move_intent_ms?.calls) > 0 && stallP95 >= 2000) {
    pushAlert('warn', 'move_stall_high', `move-intent stall P95 is ${stallP95}ms (>= 2000ms)`);
  }
  if (body && num(body.tick_p95_ms) >= 80) {
    pushAlert('warn', 'tick_jitter_high', `client tick P95 is ${num(body.tick_p95_ms)}ms (>= 80ms)`);
  }
  if (num(receipt.recovery_lookups) >= 3) {
    pushAlert('warn', 'recovery_lookups', `${num(receipt.recovery_lookups)} recovery status(job_id) lookup(s) needed`);
  }

  const topFailing = collectTopFailingCaps(snap, 5);
  for (const row of topFailing) {
    if (row.calls >= 10 && !READ_CAPABILITIES.has(row.id) && (row.issue_calls / row.calls) >= 0.25) {
      pushAlert('warn', 'high_cap_issue_rate', `${row.id} issue rate ${row.issue_rate_pct}% (${row.calls} calls)`);
      break;
    }
  }
  const truncatedTotal = num(trunc.stdout_chars) + num(trunc.stderr_chars) + num(trunc.returned_chars);
  if (truncatedTotal > 0) {
    pushAlert('warn', 'payload_truncated', `script payload truncated (${truncatedTotal} chars omitted)`);
  }

  const health = alerts.some((a) => a.severity === 'critical')
    ? 'critical'
    : alerts.length > 0
      ? 'warn'
      : 'ok';

  return {
    health,
    alerts,
    v5_confirmation_rate: v5ConfirmationRate,
    write_outcomes: {
      known_rejected: knownRejected,
      goal_not_met: goalNotMet,
      true_unknown: trueUnknown,
    },
    token_efficiency: {
      est_total_tokens: estTotalTokens,
      est_tokens_per_job: estTokensPerJob,
      runtime_state_saved_pct: num(rs.saved_pct),
      dedup_saved_chars: num(tp.job_finished_dedup_saved_chars),
    },
    top_slow_caps: collectTopSlowCaps(sm.capabilities, 5),
    top_failing_caps: topFailing,
    top_reasons: collectTopReasons(snap, 8),
  };
}

function summarizeSnapshotForCompare(snap: any) {
  const tp = snap?.tokens_and_payload ?? {};
  const rs = tp.runtime_state ?? {};
  const scripts = snap?.smoothness?.scripts ?? {};
  const diag = snap?.diagnosis ?? computeDiagnosis(snap);
  const dispatch = collectWriteDispatchTotals(snap);
  const totalErrors = (Object.values(snap?.error_codes ?? {}) as any[]).reduce<number>((a, v) => a + num(v), 0);
  const totalBlocked = (Object.values(snap?.smoothness?.capability_outcomes ?? {}) as any[]).reduce<number>((a, r) => a + num(r?.blocked), 0);
  return {
    jobs_total: num(scripts.jobs_total),
    sync_hit_rate: num(scripts.sync_hit_rate),
    script_p95_ms: num(scripts.p95_ms),
    est_total_tokens: num(tp.est_total_tokens),
    est_tokens_per_job: num(diag?.token_efficiency?.est_tokens_per_job),
    runtime_state_saved_pct: num(rs.saved_pct),
    v5_confirmation_rate: diag?.v5_confirmation_rate ?? null,
    unknown_or_indoubt: dispatch.unknown_or_indoubt,
    total_errors: totalErrors,
    total_blocked: totalBlocked,
    capabilities: snap?.smoothness?.capabilities ?? {},
  };
}

/**
 * Compares two metrics snapshots (supports legacy snapshots lacking v5_breakdown/diagnosis).
 */
export function compareMetricsSnapshots(before: any, after: any) {
  const a = summarizeSnapshotForCompare(before);
  const b = summarizeSnapshotForCompare(after);
  const deltaOrNull = (x: number | null, y: number | null): number | null => (x === null || y === null ? null : round1(y - x));

  const capNames = new Set([...Object.keys(a.capabilities), ...Object.keys(b.capabilities)]);
  const capDeltas = [];
  for (const id of [...capNames].sort()) {
    const ca = a.capabilities[id] ?? { calls: 0, errors: 0, p95_ms: 0 };
    const cb = b.capabilities[id] ?? { calls: 0, errors: 0, p95_ms: 0 };
    const callsDelta = num(cb.calls) - num(ca.calls);
    const errDelta = num(cb.errors) - num(ca.errors);
    const p95Delta = round2(num(cb.p95_ms) - num(ca.p95_ms));
    if (callsDelta !== 0 || errDelta !== 0 || p95Delta !== 0 || num(cb.calls) > 0) {
      capDeltas.push({
        id,
        before_calls: num(ca.calls),
        after_calls: num(cb.calls),
        calls_delta: callsDelta,
        before_errors: num(ca.errors),
        after_errors: num(cb.errors),
        errors_delta: errDelta,
        before_p95_ms: num(ca.p95_ms),
        after_p95_ms: num(cb.p95_ms),
        p95_delta_ms: p95Delta,
      });
    }
  }

  return {
    kpis: {
      jobs_total: { before: a.jobs_total, after: b.jobs_total, delta: b.jobs_total - a.jobs_total },
      sync_hit_rate_pct: { before: a.sync_hit_rate, after: b.sync_hit_rate, delta: round1(b.sync_hit_rate - a.sync_hit_rate) },
      script_p95_ms: { before: a.script_p95_ms, after: b.script_p95_ms, delta: round2(b.script_p95_ms - a.script_p95_ms) },
      est_total_tokens: { before: a.est_total_tokens, after: b.est_total_tokens, delta: b.est_total_tokens - a.est_total_tokens },
      est_tokens_per_job: { before: a.est_tokens_per_job, after: b.est_tokens_per_job, delta: round1(b.est_tokens_per_job - a.est_tokens_per_job) },
      runtime_state_saved_pct: { before: a.runtime_state_saved_pct, after: b.runtime_state_saved_pct, delta: round1(b.runtime_state_saved_pct - a.runtime_state_saved_pct) },
      v5_confirmation_rate_pct: {
        before: a.v5_confirmation_rate,
        after: b.v5_confirmation_rate,
        delta: deltaOrNull(a.v5_confirmation_rate, b.v5_confirmation_rate),
      },
      unknown_or_indoubt: { before: a.unknown_or_indoubt, after: b.unknown_or_indoubt, delta: b.unknown_or_indoubt - a.unknown_or_indoubt },
      total_errors: { before: a.total_errors, after: b.total_errors, delta: b.total_errors - a.total_errors },
      total_blocked: { before: a.total_blocked, after: b.total_blocked, delta: b.total_blocked - a.total_blocked },
    },
    capabilities: capDeltas,
  };
}

function fmtSigned(n: number | null | undefined, suffix = ''): string {
  if (n === null || n === undefined) return 'n/a';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n}${suffix}`;
}

function fmtCell(v: unknown, suffix = ''): string {
  return v === null || v === undefined ? 'n/a' : `${v}${suffix}`;
}

/**
 * Renders a concise, non-noisy Markdown diagnostic dashboard for Agent analysis.
 */
export function renderMetricsReport(snapshot: any, { baseline = null, maxJobs = 12, maxIssues = 15 }: { baseline?: any; maxJobs?: number; maxIssues?: number } = {}): string {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const diag = snap.diagnosis ?? computeDiagnosis(snap);
  const tp = snap.tokens_and_payload ?? {};
  const rs = tp.runtime_state ?? {};
  const trunc = tp.script_truncations ?? {};
  const sm = snap.smoothness ?? {};
  const scripts = sm.scripts ?? {};
  const conn = snap.connection ?? {};
  const body = sm.body ?? null;
  const events = sm.events ?? null;
  const v5 = snap.v5_breakdown ?? {};
  const dispatch = collectWriteDispatchTotals(snap);

  const lines = [];
  const healthBadge = diag.health === 'critical' ? 'CRITICAL' : diag.health === 'warn' ? 'WARN' : 'OK';
  lines.push(`# GeminiOVO Diagnostics Report [${healthBadge}]`);
  lines.push('');
  lines.push(
    `Updated: ${snap.collected_at ?? 'unknown'} | Uptime: ${formatDurationMs(snap.uptime_ms)} | Connection: ${conn.state ?? 'unknown'} (epoch ${num(conn.epoch)})`
  );
  lines.push('');

  lines.push('## KPI Overview');
  lines.push('| Metric | Value | Detail |');
  lines.push('| :--- | :--- | :--- |');
  lines.push(
    `| Jobs | ${num(scripts.jobs_total)} (${num(scripts.sync_hit_rate)}% <=25s) | sync=${num(scripts.sync_completed)}, async=${num(scripts.async_overflow)}, errors=${num(scripts.errored_calls)}, P95=${num(scripts.p95_ms)}ms, avg_caps=${num(scripts.avg_api_calls)} |`
  );
  lines.push(
    `| Tokens (est.) | ${num(tp.est_total_tokens)} (${diag.token_efficiency.est_tokens_per_job}/job) | req=${num(tp.est_request_tokens)}, resp=${num(tp.est_response_tokens)}, mcp_calls=${num(tp.mcp_calls_total)} |`
  );
  lines.push(
    `| State Compression | ${num(rs.saved_pct)}% saved | renders=${num(rs.renders)}, full=${num(rs.full_chars)}, emitted=${num(rs.emitted_chars)}, dedup_saved=${num(tp.job_finished_dedup_saved_chars)}c |`
  );
  lines.push(
    `| Write Confirm Rate | ${diag.v5_confirmation_rate === null ? 'n/a (0 sent writes)' : `${diag.v5_confirmation_rate}%`} | sent_ok=${dispatch.sent_confirmed}, partial=${dispatch.sent_partial}, unknown/indoubt=${dispatch.unknown_or_indoubt}, not_sent=${dispatch.not_sent} |`
  );
  lines.push(
    body
      ? `| Body & Link | TPS=${body.est_tps ?? 'n/a'}, ping=${body.ping_ms ?? 'n/a'}ms | tick_avg=${body.tick_avg_ms ?? 'n/a'}ms, tick_p95=${body.tick_p95_ms ?? 'n/a'}ms, pkts(b/i)=${num(body.block_packets)}/${num(body.inventory_packets)} |`
      : '| Body & Link | disconnected | No live Mineflayer telemetry attached |'
  );
  lines.push('');

  lines.push('## Alerts');
  if (diag.alerts.length === 0) {
    lines.push('- None — healthy.');
  } else {
    for (const a of diag.alerts) {
      lines.push(`- **${a.severity.toUpperCase()}** \`${a.code}\`: ${a.summary}`);
    }
  }
  lines.push('');

  if (baseline && typeof baseline === 'object') {
    const cmp = compareMetricsSnapshots(baseline, snap);
    lines.push('## Baseline Comparison');
    lines.push('| KPI | Baseline | Current | Delta |');
    lines.push('| :--- | ---: | ---: | ---: |');
    for (const [k, row] of Object.entries(cmp.kpis)) {
      const unit = k.endsWith('_pct') ? '%' : k.endsWith('_ms') ? 'ms' : '';
      lines.push(`| ${k} | ${fmtCell(row.before, unit)} | ${fmtCell(row.after, unit)} | ${fmtSigned(row.delta, unit)} |`);
    }
    lines.push('');
  }

  lines.push('## V5 Capabilities & Sub-Actions');
  const caps: Record<string, any> = sm.capabilities ?? {};
  const outcomes: Record<string, any> = sm.capability_outcomes ?? {};
  const capRows = (Object.entries(caps) as [string, any][])
    .filter(([, s]) => num(s?.calls) > 0)
    .sort((a, b) => num(b[1].calls) - num(a[1].calls) || num(b[1].p95_ms) - num(a[1].p95_ms));
  const subRows = (Object.entries(v5.sub_actions ?? {}) as [string, any][])
    .filter(([, s]) => num(s?.calls) > 0)
    .sort((a, b) => num(b[1].calls) - num(a[1].calls));

  if (capRows.length === 0) {
    lines.push('- No capability calls recorded yet.');
  } else {
    lines.push('| Primitive / Sub | Calls | Blocked | Partial | Unknown | Errors | Avg / P95 / Max |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | :--- |');
    for (const [id, s] of capRows) {
      const out = outcomes[id] ?? {};
      lines.push(
        `| \`${id}\` | ${num(s.calls)} | ${num(out.blocked)} | ${num(out.partial)} | ${num(out.unconfirmed)} | ${num(s.errors)} | ${num(s.avg_ms)} / ${num(s.p95_ms)} / ${num(s.max_ms)} ms |`
      );
      const matchingSubs = subRows.filter(([subKey]) => subKey.startsWith(`${id}:`));
      for (const [subKey, ss] of matchingSubs) {
        const subName = subKey.slice(id.length + 1);
        lines.push(
          `| ↳ \`${subName}\` | ${num(ss.calls)} | ${num(ss.blocked)} | ${num(ss.partial)} | ${num(ss.unconfirmed)} | ${num(ss.errors)} | ${num(ss.avg_ms)} / ${num(ss.p95_ms)} / ${num(ss.max_ms)} ms |`
        );
      }
    }
  }
  lines.push('');

  const topReasons = diag.top_reasons ?? [];
  const signals = v5.signals ?? {};
  const writeOutcomes = diag.write_outcomes ?? {
    known_rejected: num(signals.known_rejected_count),
    goal_not_met: num(signals.goal_not_met_count),
    true_unknown: signals.true_unknown_count !== undefined ? num(signals.true_unknown_count) : dispatch.unknown_or_indoubt,
  };
  const searchBudgetSplit = collectSearchBudgetSplit(snap);
  const { move_timeout: moveTimeout=0, search_budget: searchBudget=0 } = v5.navigation_issues ?? {};
  const invalidationSplit = collectInvalidationCauses(snap);
  const missingEv = (Object.entries(v5.missing_evidence ?? {}) as [string, any][]).filter(([, c]) => num(c) > 0).sort((a, b) => b[1] - a[1]);
  if (
    dispatch.sent_total + dispatch.not_sent > 0 ||
    writeOutcomes.known_rejected > 0 ||
    writeOutcomes.goal_not_met > 0 ||
    writeOutcomes.true_unknown > 0 ||
    topReasons.length > 0 ||
    missingEv.length > 0 ||
    searchBudgetSplit.length > 0 ||
    moveTimeout > 0 || searchBudget > 0 ||
    invalidationSplit.length > 0
  ) {
    lines.push('## Write Matrix & Top Failure / Blocker Reasons');
    lines.push(
      `- Dispatch×Effects: confirmed=${dispatch.sent_confirmed}, partial=${dispatch.sent_partial}, unknown=${dispatch.sent_unknown}, inDoubt=${dispatch.in_doubt}, preSendBlocked=${dispatch.not_sent}` +
        (num(signals.fenced_count) || num(signals.cursor_unknown_count) || num(signals.goal_not_met_count) || writeOutcomes.known_rejected
          ? ` | signals(fenced=${num(signals.fenced_count)}, cursor_unknown=${num(signals.cursor_unknown_count)}, goal_not_met=${num(signals.goal_not_met_count)}, known_rejected=${writeOutcomes.known_rejected})`
          : '')
    );
    lines.push(
      `- Write Outcomes: known_rejected=${writeOutcomes.known_rejected}, goal_not_met=${writeOutcomes.goal_not_met}, true_unknown=${writeOutcomes.true_unknown}`
    );
    if (topReasons.length > 0) {
      const maxReason = topReasons[0].count;
      const splitSuffix = searchBudgetSplit.length > 0
        ? ` (${searchBudgetSplit.map(([k, v]) => `${k}=${v}`).join(', ')})`
        : '';
      for (const r of topReasons) {
        lines.push(`- \`${r.tag}\`: ${r.count} ${bar(r.count, maxReason)}${r.tag === 'search_budget' ? splitSuffix : ''}`);
      }
    }
    if (searchBudgetSplit.length > 0 && !topReasons.some((r: any) => r.tag === 'search_budget')) {
      lines.push(`- \`search_budget\` split: ${searchBudgetSplit.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    if (moveTimeout || searchBudget) lines.push(`- Navigation issues: move_timeout=${moveTimeout}, search_budget=${searchBudget}`);
    if (invalidationSplit.length > 0) {
      lines.push(`- Navigation invalidations: ${invalidationSplit.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    if (missingEv.length > 0) {
      lines.push(`- Missing evidence: ${missingEv.slice(0, 6).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    lines.push('');
  }

  lines.push('## Token, Compression & Delivery');
  const fullReasons = Object.entries(rs.full_render_reasons ?? {})
    .filter(([, v]) => num(v) > 0)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
  lines.push(
    `- \`runtime_state\`: renders=${num(rs.renders)}, raw=${num(rs.raw_chars)}c, projected=${num(rs.projected_chars)}c, full=${num(rs.full_chars)}c, emitted=${num(rs.emitted_chars)}c, saved=${num(rs.saved_chars)}c (${num(rs.saved_pct)}%)` +
      (fullReasons ? ` | full_reasons(${fullReasons})` : '')
  );
  const scriptSrc = tp.script_source ?? {};
  const pipelineSrc = num(scriptSrc.pipeline_jobs)
    ? `, pipeline=${num(scriptSrc.pipeline_call_chars)}c/${num(scriptSrc.pipeline_jobs)}j` : '';
  lines.push(
    `- Delivery & Stdio: frames=${num(tp.stdio_emitted_frames)}, chars=${num(tp.stdio_emitted_chars)}, bytes=${num(tp.stdio_emitted_bytes)}, source=${num(scriptSrc.total_chars)}c (inline=${num(scriptSrc.inline_code_chars)}c/${num(scriptSrc.inline_jobs)}j, playbook=${num(scriptSrc.playbook_call_chars)}c/${num(scriptSrc.playbook_jobs)}j${pipelineSrc}), stderr_gen=${num(tp.stderr_generated_chars ?? tp.stderr_emitted_chars)}c, stderr_emitted=${num(tp.stderr_emitted_chars)}c/${num(tp.stderr_emitted_bytes ?? tp.stderr_emitted_chars)}B, returned=${num(tp.returned_chars_sent)}c/${num(tp.returned_bytes_sent ?? tp.returned_chars_sent)}B (emitted=${num(tp.returned_emitted_chars)}c/${num(tp.returned_emitted_bytes)}B), job_finished(1st=${num(tp.job_finished_first_chars)}c, dup=${num(tp.job_finished_dup_chars)}c, saved=${num(tp.job_finished_dedup_saved_chars)}c)`
  );
  const lc = sm.loot_and_combat ?? {};
  const missions = sm.missions ?? {};
  if (num(lc.dig_obtained_items) || num(lc.dig_uncollected_drops) || num(lc.drop_collected_items) ||
      num(lc.discarded_items) || num(lc.recollected_junk_items) || num(lc.combat_weapon_swaps) || num(missions.total)) {
    lines.push(
      `- Loot, Inventory & Combat: dig_obtained=${num(lc.dig_obtained_items)}, dig_uncollected=${num(lc.dig_uncollected_drops)}, drop_collected=${num(lc.drop_collected_items)} (${num(lc.drop_collected_events)} ev), discarded=${num(lc.discarded_items)} (${num(lc.discarded_stacks)} stacks), recollected_junk=${num(lc.recollected_junk_items)} (${num(lc.recollected_junk_events)} ev), weapon_swaps=${num(lc.combat_weapon_swaps)}` +
        (num(missions.total) ? ` | missions=${num(missions.total)} (ok=${num(missions.completed)}, escalate=${num(missions.escalated)}, segments=${num(missions.segments_total)})` : '')
    );
  }
  const tb = sm.time_breakdown;
  const activeCapMs = num(tb?.active_wall_ms);
  const capWorkSumMs = num(tb?.cap_work_sum_ms);
  if (tb && (activeCapMs > 0 || num(tb.handover_idle_gap_ms) > 0)) {
    const wallShare = tb.active_wall_pct != null ? `, wall_share=${num(tb.active_wall_pct)}%` : '';
    const workSum = capWorkSumMs > activeCapMs ? `, cap_work_sum=${formatDurationMs(capWorkSumMs)}` : '';
    lines.push(
      `- Time Breakdown: active_cap=${formatDurationMs(activeCapMs)}, handover_gap=${formatDurationMs(tb.handover_idle_gap_ms)}, active_share=${num(tb.active_vs_handover_pct)}%${wallShare}, script_wall=${formatDurationMs(tb.script_wall_ms)}${workSum}`
    );
  }
  const foreground = sm.foreground ?? {};
  if (num(foreground.playbook?.steps) || num(foreground.inline?.steps)) {
    const source = (mode: any) => {
      const row = foreground[mode] ?? {};
      return `${mode}=${num(row.steps)} steps (${num(row.failed_steps)} failed), write work=${formatDurationMs(row.action_ms)}`;
    };
    lines.push(`- Foreground execution: ${source('playbook')} | ${source('inline')}`);
  }
  const truncTotal = num(trunc.stdout_chars) + num(trunc.stderr_chars) + num(trunc.returned_chars);
  if (truncTotal > 0) {
    lines.push(`- Truncations: stdout=${num(trunc.stdout_chars)}c, stderr=${num(trunc.stderr_chars)}c, returned=${num(trunc.returned_chars)}c`);
  }
  lines.push('');

  const timelineRows: Array<[string, any]> = [
    ...(Object.entries(sm.phases ?? {}) as [string, any][]).map(([k, v]): [string, any] => [k, v]),
    ...(Object.entries(sm.body_timeline ?? {}) as [string, any][])
      .filter(([k, v]) => v && typeof v === 'object' && 'calls' in v)
      .map(([k, v]): [string, any] => [k, v]),
  ].filter(([, s]) => num(s?.calls) > 0);
  const bridgeFlush = sm.bridge_timing?.flush_ms;
  const bridgeE2e = sm.bridge_timing?.e2e_ms;
  const bridgeFlushCalls = num(bridgeFlush?.calls);
  const bridgeE2eCalls = num(bridgeE2e?.calls);
  const bridgeCalls = Math.max(bridgeFlushCalls, bridgeE2eCalls);
  const chat = sm.companion_chat ?? {};
  const hasCompanionChat =
    num(chat.owner_queries) > 0 ||
    num(chat.tier1_factual) > 0 ||
    num(chat.ambient_lines) > 0 ||
    num(chat.playbook_narrations) > 0 ||
    num(chat.reply_latency_ms?.calls) > 0;
  const reflex = sm.reflex ?? {};
  const starts = sm.worker_starts ?? {};
  const workerStarts = num(starts.cold_forks) + num(starts.warm_reuses);
  const backoff = num(reflex.backoff_suppressions);
  const shortStalls = num(sm.body_timeline?.short_stalls ?? signals.short_stalls);
  const headingReversals = num(sm.body_timeline?.heading_reversals ?? signals.heading_reversals);

  if (timelineRows.length > 0 || bridgeCalls > 0 || num(reflex.total) > 0 || backoff > 0 || workerStarts || events || hasCompanionChat || shortStalls > 0 || headingReversals > 0) {
    lines.push('## Smoothness, Timelines & Reflex');
    if (workerStarts) lines.push(`- Worker starts: cold_forks=${num(starts.cold_forks)}, warm_reuses=${num(starts.warm_reuses)}`);
    if (timelineRows.length > 0) {
      lines.push('| Timer | Calls | Avg / P95 / Max |');
      lines.push('| :--- | ---: | :--- |');
      for (const [k, s] of timelineRows) {
        lines.push(`| \`${k}\` | ${num(s.calls)} | ${num(s.avg_ms)} / ${num(s.p95_ms)} / ${num(s.max_ms)} ms |`);
      }
    }
    if (shortStalls > 0 || headingReversals > 0) {
      lines.push(`- Fluency diagnostics: short_stalls=${shortStalls}, heading_reversals=${headingReversals}`);
    }
    if (bridgeCalls > 0) {
      if (bridgeFlushCalls > 0 && bridgeE2eCalls > 0) {
        lines.push(
          `- Bridge flush: calls=${bridgeFlush.calls}, errors=${bridgeFlush.errors}, avg=${bridgeFlush.avg_ms}ms, p95=${bridgeFlush.p95_ms}ms | e2e: calls=${bridgeE2e.calls}, avg=${bridgeE2e.avg_ms}ms, p95=${bridgeE2e.p95_ms}ms, correlated_jobs=${num(sm.bridge_timing.correlated_jobs)}`
        );
      } else if (bridgeFlushCalls > 0) {
        lines.push(
          `- Bridge flush: calls=${bridgeFlush.calls}, errors=${bridgeFlush.errors}, avg=${bridgeFlush.avg_ms}ms, p95=${bridgeFlush.p95_ms}ms, correlated_jobs=${num(sm.bridge_timing.correlated_jobs)}`
        );
      } else {
        lines.push(
          `- Bridge flush: calls=${bridgeE2e.calls}, errors=${bridgeE2e.errors}, avg=${bridgeE2e.avg_ms}ms, p95=${bridgeE2e.p95_ms}ms, correlated_jobs=${num(sm.bridge_timing.correlated_jobs)}`
        );
      }
    }
    if (hasCompanionChat) {
      const rl = chat.reply_latency_ms ?? {};
      const latencyPart = num(rl.calls) > 0
        ? `, reply_latency(calls=${num(rl.calls)}, avg=${num(rl.avg_ms)}ms, p95=${num(rl.p95_ms)}ms)`
        : '';
      const nonDirective = !num(chat.non_directive_queries) ? '' :
        `, non_directive=${num(chat.non_directive_queries)} (during_job_no_interrupt=${num(chat.non_directive_no_interruptions)})`;
      lines.push(
        `- Companion chat: queries=${num(chat.owner_queries)}, tier1=${num(chat.tier1_factual)}, ambient=${num(chat.ambient_lines)}, narrations=${num(chat.playbook_narrations)}${nonDirective}${latencyPart}`
      );
    }
    if (num(reflex.total) > 0 || backoff > 0) {
      const preempted = num(reflex.preempted);
      const preemptedFailures = num(reflex.preempted_failures);
      const physicalFailures = reflex.physical_failures !== undefined
        ? num(reflex.physical_failures)
        : Math.max(0, num(reflex.failed) - preemptedFailures);
      const preemptPart = preempted > 0 || preemptedFailures > 0
        ? `, preempted=${preempted} (in_failed=${preemptedFailures}, physical_failed=${physicalFailures})`
        : '';
      lines.push(
        `- Reflex: total=${num(reflex.total)}, ok=${num(reflex.succeeded)}, failed=${num(reflex.failed)}, threw=${num(reflex.threw)}, silent=${num(reflex.silent)}${preemptPart}, backoff_suppressed=${backoff} (vital_exit=${num(reflex.backoff_reasons?.vital_exit_backoff)}, idle_pickup=${num(reflex.backoff_reasons?.idle_pickup_backoff)})`
      );
    }
    if (events) {
      lines.push(`- EventLog: appended=${num(events.appended)}, folded=${num(events.folded)}, dropped=${num(events.dropped)}, retained=${num(events.retained)}`);
    }
    lines.push('');
  }

  const recentJobs = Array.isArray(snap.recent_jobs) ? snap.recent_jobs.slice(-maxJobs).reverse() : [];
  if (recentJobs.length > 0) {
    lines.push(`## Recent Jobs (latest ${recentJobs.length})`);
    lines.push('| At | Job | State | Effects | Sync | Time | APIs | Input | Top Cap | Issue |');
    lines.push('| :--- | :--- | :--- | :--- | :---: | ---: | ---: | :---: | :--- | :--- |');
    for (const j of recentJobs) {
      const shortAt = typeof j.at === 'string' && j.at.length >= 19 ? j.at.slice(11, 19) : '-';
      const shortJob = typeof j.job_id === 'string' ? j.job_id.slice(0, 8) : '-';
      lines.push(
        `| ${shortAt} | \`${shortJob}\` | ${j.state ?? '-'} | ${j.effects ?? '-'} | ${j.synced ? 'yes' : 'async'} | ${num(j.elapsed_ms)}ms | ${num(j.api_calls)} | ${j.had_input ? 'yes' : 'no'} | ${j.top_cap ?? '-'} | ${j.issue ?? '-'} |`
      );
    }
    lines.push('');
  }

  const recentIssues = Array.isArray(snap.recent_issues) ? snap.recent_issues.slice(-maxIssues).reverse() : [];
  if (recentIssues.length > 0) {
    lines.push(`## Recent Issues (latest ${recentIssues.length})`);
    lines.push('| At | Source | Cap / Sub | Dispatch | Effects | Error / Reason | Missing | Duration |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | ---: |');
    for (const it of recentIssues) {
      const shortAt = typeof it.at === 'string' && it.at.length >= 19 ? it.at.slice(11, 19) : '-';
      const target = it.sub ? `${it.id}:${it.sub}` : (it.id ?? '-');
      const errOrReason = it.error_code && it.reason && it.reason !== it.error_code.toLowerCase()
        ? `${it.error_code}/${it.reason}`
        : (it.error_code ?? it.reason ?? '-');
      const missing = Array.isArray(it.missing_evidence) && it.missing_evidence.length ? it.missing_evidence.join(',') : '-';
      lines.push(
        `| ${shortAt} | ${it.kind ?? 'cap'} | \`${target}\` | ${it.dispatch ?? '-'} | ${it.effects ?? '-'} | ${errOrReason} | ${missing} | ${num(it.duration_ms)}ms |`
      );
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}
