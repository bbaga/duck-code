"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SERVER = path.join(__dirname, "..", "..", "server.js");
const NOOP_DOCKER = "#!/bin/sh\nexit 0\n";
// A loaded machine (a busy CI runner) must not fail a slow boot: both budgets are generous.
const READY_LIMIT_MS = 60_000;
const PROBE_LIMIT_MS = 60_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Test routers never see the host's containers: `docker` is a stub.
function dockerBin(script) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "router-test-bin-"));
  const docker = path.join(bin, "docker");
  fs.writeFileSync(docker, script);
  fs.chmodSync(docker, 0o755);
  return bin;
}

// Routers that are alive now. A router must never outlive its test process.
const liveChildren = new Set();

function killLiveChildren() {
  for (const child of liveChildren) {
    try { child.kill("SIGKILL"); } catch {}
  }
}

// "exit" handlers must be synchronous: child.kill is synchronous.
process.once("exit", killLiveChildren);
for (const signal of ["SIGINT", "SIGTERM"]) {
  const onSignal = () => {
    killLiveChildren();
    process.removeListener(signal, onSignal);
    // Send the signal again: the default exit behavior stays.
    process.kill(process.pid, signal);
  };
  process.on(signal, onSignal);
}

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// A loaded machine must not turn a slow fake CLI into a failed probe. A test or the caller env can override these.
const SLOW_MACHINE_LIMITS = { DUCK_PROBE_TIMEOUT_MS: "60000" };

async function startRouter(root, extraEnv = {}, { docker = NOOP_DOCKER } = {}) {
  const port = await freePort();
  const bin = dockerBin(docker);
  // Tests never read the host's plugin folder: DUCK_HOME is a fresh empty folder unless a test sets it.
  const duckHome = extraEnv.DUCK_HOME ? null : fs.mkdtempSync(path.join(os.tmpdir(), "router-test-duck-"));
  const child = spawn(process.execPath, [SERVER], {
    env: { ...SLOW_MACHINE_LIMITS, ...process.env, ...(duckHome ? { DUCK_HOME: duckHome } : {}), ...extraEnv, PORT: String(port), LINES_DIR: root,
      PATH: `${bin}:${extraEnv.PATH || process.env.PATH}` },
    stdio: ["ignore", "pipe", "ignore"],
  });
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  const router = { child, bin, duckHome, base: `http://127.0.0.1:${port}` };
  // Read all output so the child never blocks. Resolve `ready` on the registry.ready line.
  let readyLine;
  const ready = new Promise((resolve) => { readyLine = resolve; });
  let pending = "";
  child.stdout.on("data", (chunk) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    if (lines.some((line) => line.includes('"registry.ready"'))) readyLine();
  });
  child.once("exit", () => readyLine());
  let httpUp = false;
  // A deadline, not a try count: the total budget stays at least PROBE_LIMIT_MS however slow each probe is.
  // The 25 ms poll keeps the fast path: a router that is up at once starts as fast as before.
  for (const deadline = Date.now() + PROBE_LIMIT_MS; Date.now() < deadline;) {
    try {
      const res = await fetch(router.base + "/api/lines", { signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      if (res.ok) { httpUp = true; break; }
    } catch {}
    await wait(25);
  }
  if (!httpUp) {
    await stopRouter(router);
    throw new Error("router did not start");
  }
  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), READY_LIMIT_MS); });
  const outcome = await Promise.race([ready.then(() => "ready"), timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout" || child.exitCode !== null || child.signalCode !== null) {
    await stopRouter(router);
    throw new Error(outcome === "timeout"
      ? `router did not log registry.ready within ${READY_LIMIT_MS} ms`
      : "router exited before it logged registry.ready");
  }
  return router;
}

// SIGTERM, then SIGKILL after the grace period. Resolves after the exit.
async function stopRouter({ child, bin, duckHome }, graceMs = 3000) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await exited;
    clearTimeout(timer);
  }
  fs.rmSync(bin, { recursive: true, force: true });
  if (duckHome) fs.rmSync(duckHome, { recursive: true, force: true });
}

module.exports = { startRouter, stopRouter, wait };
