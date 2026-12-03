import "./clean-permit-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as gate from "../index.ts";
import { createWatchdog, probeLane } from "../scripts/authority-watchdog.mjs";

const listen = (t, handler) => new Promise((resolve) => { const server = http.createServer(handler); server.listen(0, "127.0.0.1", () => { t.after(() => new Promise((done) => server.close(done))); resolve(server.address().port); }); });

test("a lane counts as answering only when the lane itself replies, even to an unauthenticated probe", async (t) => {
  const lane = await listen(t, (_req, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ schemaVersion: 1, error: { code: "unauthenticated", message: "request rejected", retryable: false, retryAfterMs: null } })); });
  const proxyDown = await listen(t, (_req, res) => { res.writeHead(502); res.end("Bad Gateway"); });
  // A dropped Tailscale link accepts nothing and answers nothing; the probe must give up on its own deadline.
  const silent = net.createServer(() => {}); await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve)); t.after(() => silent.close());
  const closed = net.createServer(); await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve)); const closedPort = closed.address().port; await new Promise((resolve) => closed.close(resolve));
  const origin = "http://127.0.0.1";
  assert.equal(await probeLane(origin, lane), true);
  assert.equal(await probeLane(origin, proxyDown), false);
  assert.equal(await probeLane(origin, closedPort), false);
  const started = Date.now();
  assert.equal(await probeLane(origin, silent.address().port, 300), false);
  assert.ok(Date.now() - started < 2_000);
});

test("the watchdog detaches the whole machine when the authority stops answering and rejoins once it answers again", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "claude-watchdog-")); t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = gate.bypassStatePath(path.join(directory, "authority-client.json"));
  let clock = 1_000_000; let up = true; let laneDown; const probed = [];
  const realNow = Date.now; Date.now = () => clock; t.after(() => { Date.now = realNow; });
  const watchdog = createWatchdog({ gate: { ...gate, createAutoBypass: (options) => gate.createAutoBypass({ ...options, now: () => clock }) }, file, origin: "https://authority.example", ports: [8791, 8792, 8793, 8794], probeLane: async (_origin, port) => { probed.push(port); return up && port !== laneDown; } });
  const state = () => gate.readBypassState(file, clock, false);

  assert.equal(await watchdog.step(), 5_000);
  assert.deepEqual(probed, [8791, 8792, 8793, 8794]);
  // One lane down on the authority host does not take the machine off the shared pool.
  laneDown = 8794;
  for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) { await watchdog.step(); clock += 5_000; }
  assert.equal(state().enabled, false);
  laneDown = undefined; up = false;
  for (let elapsed = 0; elapsed < 20_000; elapsed += 5_000) { await watchdog.step(); clock += 5_000; }
  assert.equal(await watchdog.step(), 10_000, "probes slow down once detached");
  assert.equal(gate.isAutomaticBypass(state()), true);

  // A link that comes back for a few seconds does not rejoin.
  up = true; await watchdog.step(); clock += 10_000; up = false; await watchdog.step(); clock += 10_000;
  up = true; await watchdog.step(); clock += 10_000; await watchdog.step(); clock += 10_000;
  assert.equal(gate.isAutomaticBypass(state()), true);
  await watchdog.step();
  assert.deepEqual(state(), { enabled: false, source: "none" });

  // An operator bypass is neither probed nor removed.
  gate.writeBypassState(file, { since: clock, expiresAtEpochMs: null }); probed.length = 0;
  for (let i = 0; i < 5; i++) { await watchdog.step(); clock += 10_000; }
  assert.deepEqual(probed, []);
  assert.equal(state().enabled, true); assert.equal(state().reason, undefined);
});
