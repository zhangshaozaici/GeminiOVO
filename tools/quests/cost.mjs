import { summarizeJourney } from "../verify-journey.mjs";

export function questCost(samples, skillBytes) {
  const result = summarizeJourney(samples, skillBytes);
  const { total, perSuccess, completed } = result;
  // The older spatial report labels every observation a reobservation. Track repeated queries separately here.
  for (const view of [total, perSuccess]) {
    view.observations = view.reobservations;
    delete view.reobservations;
  }
  for (const key of ["questRows", "repeatedReads", "extraWaits", "retries", "definitionsBytes",
    "offerBytes", "candidateCount", "observeMs", "submitMs", "actionControlMs", "ticks", "breaks", "places", "collected"]) {
    const value = samples.reduce((sum, row) => sum + row[key], 0);
    total[key] = Number.isFinite(value) ? value : "unmeasured";
    perSuccess[key] = completed && Number.isFinite(value) ? value / completed : "unmeasured";
  }
  const bytes = total.withSkillBytes + total.definitionsBytes;
  total.withGuidanceBytes = Number.isFinite(bytes) ? bytes : "unmeasured";
  perSuccess.withGuidanceBytes = completed && Number.isFinite(bytes) ? bytes / completed : "unmeasured";
  return result;
}
