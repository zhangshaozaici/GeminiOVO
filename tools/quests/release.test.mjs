import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the optional dual-server check refuses to substitute an ordinary server when dependencies are missing", () => {
  const result = spawnSync(process.execPath, ["tools/verify-forge.mjs", "quests"], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8",
    env: { ...process.env, GEMINI_OVO_ACCEPT_EULA: "", GEMINI_OVO_QUEST_SERVER: "" }
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /GEMINI_OVO_QUEST_SERVER/);
});
