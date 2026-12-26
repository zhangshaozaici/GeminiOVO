import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { id, until } from "./book.mjs";

const type = "accept_team_invite";
const plan = (request_id, invitation_id, owner_authorized) => ({
  request_id, wait_s: 6, steps: [{ id: "accept", type, invitation_id, owner_authorized }]
});
const pause = ticks => ({ id: "wait", type: "wait", ticks });

export async function verifyTeams({ probe, plain, definitions, call, rpc, check, consoleCmd }, withBook = false) {
  const scopes = definitions.find(t => t.name === "observe").inputSchema.properties.scope.enum;
  check(scopes.includes("quests") === withBook, "quest scope follows the installation independently");
  check(scopes.includes("teams") === !plain, "team invitation discovery follows the installation");
  const tools = JSON.stringify(definitions);
  const actions = (await call("observe", { scope: "actions", detail: "full" })).actions.actions;
  const action = actions.find(a => a.type === type);
  const raw = async (name, args) => {
    const result = await rpc("tools/call", { name, arguments: args });
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  if (plain) {
    check(!action && !/ftbteams|invitation_id|accept_team_invite|owner_authorized/.test(tools) &&
      (await raw("plan_submit", plan("missing", randomUUID(), true))).error_code === "INVALID_PARAMS" &&
      (await raw("observe", { scope: "teams" })).error_code === "INVALID_PARAMS",
      "no team guidance or team observations when Teams is absent");
    return;
  }
  const query = request_id => call("plan_query", { request_id });
  const read = async () => (await call("observe", { scope: "teams" })).teams;
  const reject = async (name, expected, handle = randomUUID()) => {
    await call("plan_submit", plan(name, handle, true));
    const receipt = (await query(name)).receipt;
    check(!(await probe()).same && receipt.operations[0].detail === expected && receipt.operations[0].effects === "none",
      name + " cannot create a membership");
  };
  const closed = await probe("party");
  check(!closed.explicit && !closed.same && (await read()).status === "not_invited", "no invitation on a private party");
  await reject("uninvited", "not_invited");
  const open = await probe("public");
  check(!open.explicit && open.invited && (await read()).status === "not_invited",
    "a public party's synthetic INVITED rank is no invitation");
  await reject("forged-public-invitation", "not_invited");
  const invited = await probe("invite");
  if (!withBook) {
    const events = await call("get_events", { wait_mode: "initiative", after: (await call("get_events")).cursor, wait_s: 4 });
    const scene_id = events.events.findLast(e => e.type === "idle_scene")?.scene_id;
    assert.ok(scene_id);
    const idle = await call("plan_submit", { request_id: "idle-wait", scene_id, steps: [pause(24)] });
    await until(() => query("idle-wait"), q => q.status === "waiting", "idle wait did not start");
    const denied = await raw("plan_modify", { job_id: idle.job_id, expected_rev: idle.plan_rev,
      tail_steps: plan("ignore", (await read()).invitation_id, true).steps });
    assert.equal(denied.error_code, "INVALID_PARAMS");
    const done = await until(() => query("idle-wait"), q => q.status === "completed", "idle wait did not finish");
    check(done.plan_rev === idle.plan_rev && !(await probe()).same,
      "an idle plan cannot gain invitation acceptance through a tail edit");
  }
  const offer = await read();
  check(invited.explicit && !invited.same && offer.status === "invited" && offer.invitation_id &&
    !JSON.stringify(offer).includes("TestHost"), "explicit invitation to this companion yields an opaque handle");
  check(tools.includes(type) && action?.required_params.includes("invitation_id") &&
    action.required_params.includes("owner_authorized") && /merge/.test(offer.warning) && /claim/.test(offer.warning),
    "the registered action discloses possible irreversible consequences and requires per-invitation authorization");
  for (const [i, auth] of [undefined, false, "true", 1].entries()) {
    const denied = await raw("plan_submit", plan("no-auth-" + i, offer.invitation_id, auth));
    check(denied.error_code === "INVALID_PARAMS" && !(await probe()).same,
      "missing or coerced owner authorization cannot admit the companion " + i);
  }
  const renewed = await probe("reinvite");
  await call("plan_submit", plan("old-handle", offer.invitation_id, true));
  const stale = await call("plan_query", { request_id: "old-handle" });
  const fresh = await read();
  check(renewed.explicit && !renewed.same && !(await probe()).same &&
    stale.receipt.operations[0].detail === "stale_invitation" && fresh.invitation_id !== offer.invitation_id,
    "revoking and reinviting in the same tick requires a new decision");
  const delayed = async (name, ticks) => {
    const request = plan(name, (await read()).invitation_id, true);
    request.wait_s = 0;
    request.steps.unshift(pause(ticks));
    await call("plan_submit", request);
    await until(() => query(name), q => q.status === "waiting", "acceptance was not pending");
    return request;
  };
  const revoked = await delayed("pending-revocation", 30);
  await probe("revoke");
  const denied = await until(() => query(revoked.request_id), q => q.receipt.operations.length, "missing refusal");
  check(denied.receipt.operations[0].detail === "not_invited" && !(await probe()).same,
    "revocation after admission wins before the native operation");
  await probe("invite");
  const stopped = await delayed("pending-stop", 120);
  await call("stop");
  check((await call("plan_submit", stopped)).deduplicated && (await query(stopped.request_id)).status === "stopped" &&
    !(await probe()).same, "stop retires the pending acceptance and retries stay stopped");
  await reject("old-stop-generation", "stale_invitation", stopped.steps[1].invitation_id);
  const beforeChange = await read();
  await probe("change");
  await reject("owner-changed-party", "stale_invitation", beforeChange.invitation_id);
  const beforeOther = await read();
  await probe("other");
  await reject("already-elsewhere", "other_party", beforeOther.invitation_id);
  check((await probe()).other && (await read()).status === "other_party", "another party is never left automatically");
  await probe("solo");
  await probe("invite");
  const invitedAgain = await read();
  const request = plan("accept-invitation", invitedAgain.invitation_id, true);
  const quest = base_id => call("observe", {
    scope: "quests", detail: "full", kind: "nodes", quest_id: id("A200"), want_delta: true, base_id
  });
  const previous = await call("observe", { scope: "inventory", want_delta: true });
  let baseline, proposal;
  if (withBook) {
    consoleCmd("give TestHost minecraft:cobblestone 1");
    await until(probe, p => p.hostProgress === 1 && p.selfProgress === 0, "the owner needs independent progress");
    baseline = await quest();
    const after = (await call("get_events")).cursor;
    const events = await call("get_events", { wait_mode: "initiative", after, wait_s: 4 });
    proposal = events.events.findLast(e => e.type === "idle_scene");
    check(baseline.quests.nodes[0].tasks[0].progress === 0 && proposal?.quests?.candidates?.length &&
      (await raw("plan_submit", { ...request, request_id: "idle-join", scene_id: proposal.scene_id })).error_code === "INVALID_PARAMS",
      "a quest proposal cannot grant team authorization");
    request.steps.push(pause(40));
    const lost = new AbortController();
    const pending = rpc("tools/call", { name: "plan_submit", arguments: request }, lost.signal);
    await until(probe, p => p.members, "expected independent membership before losing the answer");
    lost.abort();
    await assert.rejects(pending, { name: "AbortError" });
  }
  const submitted = await call("plan_submit", request);
  const receipt = (await call("plan_query", { request_id: request.request_id })).receipt;
  const actual = await probe();
  check(submitted.status === "completed" && actual.same && actual.members && actual.owns &&
    actual.empty && actual.joins === 1 && (await read()).status === "member" && receipt.operations.length === 1 &&
    receipt.operations[0].kind === type && receipt.operations[0].effects === "confirmed",
    "an authorized MCP plan joins as the companion and confirms native membership in one receipt");
  const retry = await call("plan_submit", { ...request, wait_s: 0 });
  check((!withBook || submitted.deduplicated) && retry.deduplicated && retry.job_id === submitted.job_id &&
    (await query(request.request_id)).job_id === retry.job_id, "lost or repeated requests recover the original receipt");
  await call("plan_submit", plan("already-member", invitedAgain.invitation_id, true));
  const repeated = (await query("already-member")).receipt.operations[0];
  check(repeated.detail === "member" && repeated.effects === "none" && (await probe()).joins === 1,
    "a fresh request never joins twice");
  const inv = await call("observe", { scope: "inventory", want_delta: true, base_id: previous.snapshot_id });
  check(inv.mode === "full", "joining retires old observation baselines");
  if (withBook) {
    const updated = await quest(baseline.snapshot_id);
    check(updated.mode === "full" && updated.quests.nodes[0].tasks[0].progress === 1 &&
      actual.selfProgress === 1 && actual.hostProgress === 1, "new quest progress matches the actual party");
    const stale = await raw("plan_submit", { request_id: "old-scene", scene_id: proposal.scene_id,
      quest_id: proposal.quests.candidates[0].quest_id, steps: [pause(1)] });
    check(stale.error_code === "STALE_SCENE", "solo quest proposals cannot start work in the new party");
  } else {
    check((await raw("observe", { scope: "quests" })).error_code === "INVALID_PARAMS",
      "Teams alone generates no quest state");
  }
}
