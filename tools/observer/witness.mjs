// Isolated development client. No launcher account, installed modpack, or user save is used.
import { spawn, spawnSync } from "node:child_process";
import { cp, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function loopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function startWitness(root, dir, port, offline) {
  const client = path.join(dir, "witness");
  await mkdir(client);
  await mkdir(path.join(client, "run"));
  await writeFile(path.join(client, "run/options.txt"), "onboardAccessibility:false\nskipMultiplayerWarning:true\nrenderDistance:4\nmaxFps:50\npauseOnLostFocus:false\n");
  for (const file of ["settings.gradle", "gradle.properties"]) await copyFile(path.join(root, file), path.join(client, file));
  await cp(path.join(root, "src/main"), path.join(client, "src/main"), { recursive: true });
  await copyFile(new URL("./Witness.java", import.meta.url), path.join(client, "src/main/java/Witness.java"));
  const build = await readFile(path.join(root, "build.gradle"), "utf8");
  await writeFile(path.join(client, "build.gradle"), build.replace("        server {", [
    "        client {",
    "            args '--username', 'Witness', '--width', '800', '--height', '480'",
    "            property 'geminiovo.home', file('witness-home').absolutePath",
    "        }", "        server {"].join("\n")));
  const win = process.platform === "win32";
  const options = ["--no-daemon", "--console=plain", ...(offline ? ["--offline", "-x", "downloadAssets"] : []), "runClient"];
  const proc = spawn(win ? "cmd.exe" : "./gradlew", win ? ["/d", "/c", "gradlew.bat", "-p", client, ...options] : ["-p", client, ...options], {
    cwd: root, env: { ...process.env, GEMINI_OVO_WITNESS: client, GEMINI_OVO_CAPTURE: String(process.argv.includes("--capture")), GEMINI_OVO_WITNESS_PORT: String(port), GEMINI_OVO_FORGE_HOME: path.join(client, "home") },
    windowsHide: true, detached: !win, stdio: ["ignore", "pipe", "pipe"]
  });
  let closed = false, stage = "startup";
  const exit = new Promise(resolve => {
    proc.on("error", () => { stage = "spawn failed"; });
    proc.on("close", code => { closed = true; resolve(code); });
  });
  for (const stream of [proc.stdout, proc.stderr]) stream.on("data", data => {
    for (const line of data.toString().split(/\r?\n/)) {
      const status = line.match(/^> Task :\w+(?: FAILED)?|[\w.]+(?:Exception|Error)\b|\b(?:Connecting to|Loaded [0-9]+ recipes|Setting user|OpenGL debug message)\b/);
      if (status) stage = status[0];
    }
  });
  const read = name => readFile(path.join(client, name), "utf8").catch(() => null);
  return {
    async wait(name) {
      const deadline = Date.now() + 210000;
      while (!closed && Date.now() < deadline) {
        if (await read(name) !== null) return;
        const error = await read("failed");
        if (error) throw Error("Spectator connection failed at " + error);
        await sleep(250);
      }
      throw Error("Spectator missing " + name + " at " + stage);
    },
    async capture(destination) {
      await copyFile(path.join(client, "screenshots/swing.png"), destination);
    },
    async metrics() {
      const lines = (await read("render.csv") ?? "").trim().split("\n").filter(Boolean).map(line => line.split(","));
      const wrap = v => Math.abs(((v % 360) + 540) % 360 - 180);
      return { samples: lines.length, swingSamples: lines.filter(r => +r[4] > 0).length,
        headBodyMax: Math.max(0, ...lines.map(r => wrap(r[1] - r[2]))),
        pitchSpan: Math.max(...lines.map(r => +r[3])) - Math.min(...lines.map(r => +r[3])),
        crouching: lines.filter(r => r[5] === "true").length, using: lines.filter(r => r[6] === "true").length,
        movingWhileUsing: lines.filter(r => r[6] === "true" && Number(r[7]) > 0.002).length,
        released: lines.at(-1)?.[6] === "false" };
    },
    async close() {
      await writeFile(path.join(client, "exit"), "");
      const code = await Promise.race([exit, sleep(25000, -1, { ref: false })]);
      if (!closed && proc.pid) {
        if (win) spawnSync("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        else process.kill(-proc.pid, "SIGKILL");
        await exit;
      }
      if (code !== 0) throw Error("Spectator exited abnormally at " + stage);
    }
  };
}
