import "./clean-permit-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AUTO_BYPASS_REASON, acquireAuthority, bypassStatePath, createAuthorityClient, createAutoBypass, defaultAuthorityRequest, isAuthorityHost, isAutomaticBypass, readBypassState, writeBypassState } from "../index.ts";

const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }, "anthropic-d": { port: 8794, accountBindingId: "ffffffff-ffff-4fff-8fff-ffffffffffff" } } };
const health = (provider) => ({ status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider, port: config.lanes[provider].port, stateSchemaVersion: 2, status: "ready" } });
const providerFor = (port) => Object.keys(config.lanes).find((provider) => config.lanes[provider].port === port);
const tempFile = async (t) => { const directory = await fs.mkdtemp(path.join(os.tmpdir(), "claude-auto-bypass-")); t.after(() => fs.rm(directory, { recursive: true, force: true })); return bypassStatePath(path.join(directory, "authority-client.json")); };

test("automatic bypass detaches only after sustained unreachability, never touches an operator bypass, and rejoins after sustained health", async (t) => {
  const file = await tempFile(t); let clock = 1_000_000; let healthy = false;
  const auto = createAutoBypass({ file, now: () => clock, probe: async () => healthy, afterMs: 20_000, ttlMs: 600_000, healthyProbes: 3 });

  // Isolated timeouts with an answer between them are routine and keep the machine attached.
  auto.observe(false); clock += 15_000; auto.observe(true); clock += 10_000; auto.observe(false); clock += 15_000; auto.observe(false);
  assert.equal(readBypassState(file, clock, false).enabled, false);
  // A streak of 20 s with no answer detaches.
  clock += 5_000; auto.observe(false);
  const engaged = readBypassState(file, clock, false);
  assert.equal(isAutomaticBypass(engaged), true);
  assert.equal(engaged.expiresAtEpochMs, clock + 600_000);

  // While the authority stays down, probes push the expiry out once less than half remains.
  clock += 400_000; await auto.tick();
  assert.equal(readBypassState(file, clock, false).expiresAtEpochMs, clock + 600_000);
  // Rejoining needs consecutive healthy probes; a failure in between restarts the count.
  healthy = true; await auto.tick(); await auto.tick(); healthy = false; await auto.tick(); healthy = true; await auto.tick(); await auto.tick();
  assert.equal(isAutomaticBypass(readBypassState(file, clock, false)), true);
  await auto.tick();
  assert.deepEqual(readBypassState(file, clock, false), { enabled: false, source: "none" });

  // An operator bypass is never replaced on failure and never removed on recovery.
  writeBypassState(file, { since: clock, expiresAtEpochMs: null });
  auto.observe(false); clock += 30_000; auto.observe(false);
  for (let i = 0; i < 4; i++) await auto.tick();
  const manual = readBypassState(file, clock, false);
  assert.equal(manual.enabled, true); assert.equal(manual.reason, undefined); assert.equal(manual.expiresAtEpochMs, null);
  assert.equal(AUTO_BYPASS_REASON, "automatic: main server unreachable"); // The lane monitor matches this exact text.
});

test("a request waiting on an authority that never answers moves to local gating without the operator", async (t) => {
  const file = await tempFile(t); let auto;
  const unreachable = Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" });
  const client = createAuthorityClient(config, { sessionId: "99999999-9999-4999-8999-999999999999", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => ({ schemaVersion: 1, tickets: {} }), writeLedger: async () => {},
    wait: (ms, signal) => new Promise((resolve) => { const timer = setTimeout(resolve, Math.min(ms, 20)); signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }),
    request: async () => { throw unreachable; }, onReachability: (reachable) => auto.observe(reachable) });
  auto = createAutoBypass({ file, probe: () => client.probe(100), afterMs: 200 });
  const statuses = []; const controller = new AbortController(); t.after(() => controller.abort());
  const ctx = { signal: controller.signal, ui: { setStatus: (_key, value) => statuses.push(value), notify: () => {} } };
  let timeout; const deadline = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("the waiting request was not moved to local gating within 5 seconds")), 5_000); });
  try {
    assert.equal(await Promise.race([acquireAuthority(ctx, client, "anthropic-a", () => readBypassState(file, Date.now(), false).enabled), deadline]), "bypassed");
  } finally { clearTimeout(timeout); }
  assert.equal(isAutomaticBypass(readBypassState(file, Date.now(), false)), true);
  assert.deepEqual(statuses, ["Claude: waiting for shared permit...", "Claude gate: ready (bypass)"]);
});

test("only a missing answer or a proxy error counts as unreachable, and rejoining needs every lane", async () => {
  const outcomes = []; let answer;
  const client = createAuthorityClient(config, { sessionId: "99999999-9999-4999-8999-999999999999", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => ({ schemaVersion: 1, tickets: {} }), writeLedger: async () => {}, wait: async () => {},
    request: async (request) => answer(request), onReachability: (reachable) => outcomes.push(reachable) });
  answer = (request) => health(providerFor(request.port));
  assert.equal(await client.probe(), true);
  // Tailscale serve answers 502 with no authority body when the lane behind it is down.
  answer = (request) => request.port === 8794 ? { status: 502, body: {} } : health(providerFor(request.port));
  assert.equal(await client.probe(), false);
  // A refusal is an answer from the authority.
  answer = (request) => request.port === 8794 ? { status: 409, body: { schemaVersion: 1, error: { code: "stale_revision", message: "request rejected", retryable: false, retryAfterMs: null } } } : health(providerFor(request.port));
  assert.equal(await client.probe(), false);
  // A probe that times out is a cancelled request, so it records nothing.
  answer = (request) => new Promise((_, reject) => request.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  const keepAlive = setTimeout(() => {}, 1_000); // AbortSignal.timeout does not hold the event loop open.
  try { assert.equal(await client.probe(20), false); } finally { clearTimeout(keepAlive); }
  assert.deepEqual(outcomes, [true, true, true, true, true, true, true, false, true, true, true, true]);
});

test("failures separated by a sleep do not detach, and healthy probes separated by a sleep do not rejoin", async (t) => {
  const file = await tempFile(t); let clock = 1_000_000; let healthy = false;
  const auto = createAutoBypass({ file, now: () => clock, probe: async () => healthy, afterMs: 20_000, healthyProbes: 3 });
  // One failure before a two-hour sleep and one after it are not a 20 s outage.
  auto.observe(false); clock += 2 * 3_600_000; auto.observe(false);
  assert.equal(readBypassState(file, clock, false).enabled, false);
  clock += 10_000; auto.observe(false); clock += 10_000; auto.observe(false);
  assert.equal(isAutomaticBypass(readBypassState(file, clock, false)), true);
  healthy = true; await auto.tick(); clock += 10_000; await auto.tick(); clock += 2 * 3_600_000;
  writeBypassState(file, { since: readBypassState(file, clock - 1, false).since, expiresAtEpochMs: clock + 600_000, reason: AUTO_BYPASS_REASON });
  await auto.tick();
  assert.equal(isAutomaticBypass(readBypassState(file, clock, false)), true);
  clock += 10_000; await auto.tick(); clock += 10_000; await auto.tick();
  assert.equal(readBypassState(file, clock, false).enabled, false);
});

test("a host that accepts no TLS handshake fails at the connection deadline instead of the system connect timeout", async (t) => {
  const sockets = []; const server = net.createServer((socket) => sockets.push(socket)); await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const request = defaultAuthorityRequest("https://localhost", { connectTimeoutMs: 200, totalTimeoutMs: 5_000 });
  const started = Date.now();
  await assert.rejects(request({ method: "GET", provider: "anthropic-a", port: server.address().port, pathname: "/v1/health", authorization: "Bearer x" }), /authority connection timed out/);
  assert.ok(Date.now() - started < 2_000);
});

test("the authority host never detaches on its own, because its lane jobs own the lane ports", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "claude-auto-bypass-home-")); t.after(() => fs.rm(home, { recursive: true, force: true }));
  assert.equal(isAuthorityHost(home), false);
  await fs.mkdir(path.join(home, "Library/LaunchAgents"), { recursive: true });
  await fs.writeFile(path.join(home, "Library/LaunchAgents/com.longweekendprojects.claude-permit-lane.anthropic-c.plist"), "");
  assert.equal(isAuthorityHost(home), true);
});
