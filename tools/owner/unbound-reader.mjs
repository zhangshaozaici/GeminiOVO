import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import path from "node:path";

/** The remote witness is still open when a new observer connects without a local owner. */
export async function verifyUnboundReader({ home, rpc, call, probe, check }) {
  const binding = path.join(home, "binding.json");
  const before = await probe("stats");
  await rename(binding, binding + ".disabled");
  try {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, read_only: true,
      clientInfo: { name: "unbound-observer", version: "1" } });
    assert.equal((await call("companion_status")).owner_bound, false);
    for (const source of ["remote", "menu"]) {
      const view = await call("observe", { scope: "menu_list", source });
      assert.deepEqual(await probe("stats"), before);
      assert.deepEqual(view.menu_list, { source, state: "unreadable" });
    }
    const { menu } = await call("observe", { scope: "menu" });
    assert.deepEqual(menu.slots, []);
    assert.ok(!menu.slot_view_id && !menu.controls?.control_view_id && !menu.carried);
    check(true, "a newly initialized observer without a local binding gets no list or reader access");
  } finally {
    await rename(binding + ".disabled", binding);
  }
}
