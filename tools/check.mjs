#!/usr/bin/env node
// The same entry point runs locally and on CI. A skipped, empty or failed suite cannot produce green.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const flags = process.argv.slice(2);
if (flags.some(flag => !["--offline", "--live"].includes(flag))) throw Error("Usage: node tools/check.mjs [--offline] [--live]");
const offline = flags.includes("--offline") ? ["--offline"] : [];
const failures = [];
function gate(label, run) {
  console.log("\n== " + label + " ==");
  try {
    run();
    console.log("GREEN " + label);
  } catch (error) {
    failures.push(label);
    console.error("RED " + label + " — " + error.message);
  }
}
function execute(program, args, cwd = root, capture = false) {
  const child = spawnSync(program, args, { cwd, encoding: "utf8", windowsHide: true,
    maxBuffer: 16 * 1024 * 1024, stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    if (capture) console.error(child.stdout);
    throw Error(program + " exited " + (child.status ?? child.signal));
  }
  return child.stdout;
}
function sources(dir) {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") return sources(name);
    return entry.isFile() && name.endsWith(".mjs") ? [name] : [];
  });
}
const modules = ["plugin", "tools"].flatMap(sources).sort();
gate("MCP config and JavaScript", () => {
  const config = JSON.parse(readFileSync(path.join(root, "plugin/mcp_config.json"), "utf8"));
  const bridge = config.mcpServers?.["gemini-ovo"];
  if (bridge?.command !== "node" || !bridge.args?.includes("${PLUGIN_ROOT}/forge-mcp-bridge.mjs")) throw Error("Check plugin/mcp_config.json");
  for (const file of modules) execute(process.execPath, ["--check", file]);
});
gate("Node transport, telemetry and replay", () => {
  const suites = modules.filter(file => file.endsWith(".test.mjs"));
  if (!suites.length) throw Error("No Node tests discovered");
  const tap = execute(process.execPath, ["--test", "--test-reporter=tap", ...suites], root, true);
  const count = key => Number(tap.match(new RegExp("^# " + key + " ([0-9]+)$", "m"))?.[1]);
  if (!(count("tests") > 0 && count("pass") === count("tests") && count("skipped") === 0 && count("todo") === 0)) {
    console.error(tap);
    throw Error("Require executable Node tests without skips or TODOs");
  }
  console.log(suites.length + " files, " + count("tests") + " passed");
});
gate("Forge reviewGate, behavior and release JAR", () => {
  const win = process.platform === "win32";
  execute(win ? "cmd.exe" : "./gradlew", [
    ...(win ? ["/d", "/c", "gradlew.bat"] : []), "--no-daemon", "--continue", ...offline, "reviewGate", "check",
  ], path.join(root, "forge"));
});
if (flags.includes("--live")) {
  if (!failures.length) gate("Isolated Forge MCP", () => execute(process.execPath, ["tools/verify-forge.mjs", "all", ...offline]));
  else console.error("BLOCKED Isolated Forge MCP requires passing build and contract checks");
} else console.log("YELLOW Dedicated server unverified. Use --live with explicit EULA consent.");
if (failures.length) process.exitCode = 1;
