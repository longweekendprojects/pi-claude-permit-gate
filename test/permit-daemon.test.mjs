import "./clean-permit-environment.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AuthorityError, authenticateAuthorityBearer, compactRetainedState, authorityVerifierFencePath, authorityVerifierPath, openAuthorityState, readAuthorityVerifierStore, withAuthorityVerifierFence, writeAuthorityVerifierStore } from "../authority-state.mjs";
import { acquirePermitResponse, classifyDaemonHealth, ensureDaemon } from "../index.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const daemonPath = path.join(root, "permit-daemon.mjs");
const authorityAdminPath = path.join(root, "scripts", "authority-admin.mjs");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address(); await new Promise((resolve) => server.close(resolve));
  assert.ok(port < 8790 || port > 8797, "tests must not use a live daemon port");
  return port;
}
function request(port, method, pathname, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...extraHeaders };
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, timeout: 5000, headers }, (res) => {
      let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => { try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text || "{}") }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("request timed out"))); req.end(payload);
  });
}
function rawAuthorityRequest(port, pathname, payload, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...extraHeaders, "content-type": "application/json", "content-length": Buffer.byteLength(payload) };
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: pathname, timeout: 5000, headers }, (res) => {
      let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => { try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text || "{}") }); } catch (error) { reject(error); } });
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("raw request timed out"))); req.end(payload);
  });
}
const health = (port) => request(port, "GET", "/health").then((response) => response.body);
const acquire = (port, session) => request(port, "POST", "/acquire", { session });
const release = (port, permitId) => request(port, "POST", "/release", { permitId });
const readDaemonLog = (home) => fs.readFile(path.join(home, ".pi", "agent", "claude-permit-gate", "permit-daemon.log"), "utf8");
async function eventually(check, message, timeoutMs = 3000) { const deadline = Date.now() + timeoutMs; while (Date.now() < deadline) { try { const value = await check(); if (value) return value; } catch {} await delay(20); } throw new Error(message); }
async function startDaemon(port, home, overrides = {}) {
  const child = spawn(process.execPath, [daemonPath], { env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: path.join(home, "agent"), CLAUDE_PERMIT_GATE_PORT: String(port), ...overrides }, stdio: "ignore" });
  await eventually(async () => (await health(port)).ok, "daemon did not start");
  return child;
}
async function daemon(overrides = {}) {
  const port = await unusedPort(); const home = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-gate-"));
  const child = await startDaemon(port, home, overrides);
  const gate = { port, home, overrides, child };
  return { ...gate, async stop() { if (this.child.exitCode === null) this.child.kill("SIGTERM"); if (this.child.exitCode === null) await new Promise((resolve) => this.child.once("exit", resolve)); await fs.rm(home, { recursive: true, force: true }); } };
}

const AUTHORITY_TIMING = Object.freeze({ offerTtlMs: 5_000, renewIntervalMs: 5_000, renewDeadlineMs: 15_000, terminalRetentionMs: 86_400_000 });
function authorityUuid(value) {
  const hex = Number(value).toString(16).padStart(8, "0");
  return `${hex}-0000-4000-8000-${hex.padStart(12, "0")}`;
}
function authorityPrincipal(value, { accountBindingId = authorityUuid(100 + value), providers = ["anthropic-a"] } = {}) {
  return { installationId: authorityUuid(value), accountBindingId, providers };
}
function authorityToken(principal, scope = "permit:mutate") {
  const tokenId = `test-${scope.replace(":", "-")}-${principal.installationId.slice(0, 8)}`;
  const secret = crypto.createHash("sha256").update(`test-authority-token:${principal.installationId}:${scope}`).digest();
  return { tokenId, secret };
}
function authorityHeaders(principal, scope = "permit:mutate") {
  const { tokenId, secret } = authorityToken(principal, scope);
  return { authorization: `Bearer ${tokenId}.${secret.toString("base64url")}` };
}
function authorityVerifierRecord(principal, scope, generation = 1) {
  const { tokenId, secret } = authorityToken(principal, scope);
  return {
    tokenId,
    verifierSha256: crypto.createHash("sha256").update(secret).digest("hex"),
    installationId: principal.installationId,
    scope,
    laneAllowlist: [...principal.providers],
    generation,
    issuedAtEpochMs: Date.now() - 1_000,
    expiresAtEpochMs: Date.now() + 3_600_000,
    predecessorTokenId: null,
    revokedAtEpochMs: null,
  };
}
async function seedAuthorityVerifiers(home, principals) {
  const verifierStore = authorityVerifierPath({ home });
  const verifiers = principals.flatMap((principal) => ["permit:mutate", "snapshot:read", "allowance:publish"].map((scope) => authorityVerifierRecord(principal, scope)));
  await writeAuthorityVerifierStore(verifierStore, { schemaVersion: 1, generation: 1, verifiers }, { allowCreate: true });
  return verifierStore;
}
function ticketCreate(principal, { session = authorityUuid(200), request = authorityUuid(300), now = 1_760_000_000_000 } = {}) {
  return { schemaVersion: 1, provider: "anthropic-a", accountBindingId: principal.accountBindingId, installationId: principal.installationId, sessionId: session, requestId: request, createdAtEpochMs: now };
}
function ticketMutation(principal, { operation, revision, lease, outcome, reason = null, cooldownMs } = {}) {
  const request = { schemaVersion: 1, operationId: operation, expectedRevision: revision, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId };
  if (lease) Object.assign(request, { leaseId: lease.leaseId, generation: lease.generation });
  if (lease && outcome === undefined) request.renewSequence = lease.renewSequence + 1;
  if (outcome !== undefined) {
    Object.assign(request, { outcome, reason });
    if (cooldownMs !== undefined) request.cooldownMs = cooldownMs;
  }
  return request;
}
async function durableAuthority(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-"));
  const statePath = path.join(directory, "lane.json");
  const time = { now: 1_760_000_000_000 };
  const base = {
    statePath,
    provider: "anthropic-a",
    port: 8791,
    authorityId: authorityUuid(900),
    clock: () => time.now,
    timing: AUTHORITY_TIMING,
    minimumConcurrency: 1,
    maximumConcurrency: 1,
    currentConcurrency: 1,
    ...overrides,
  };
  let authority = openAuthorityState({ ...base, bootstrap: true });
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return {
    directory,
    statePath,
    time,
    get authority() { return authority; },
    restart(extra = {}) { authority = openAuthorityState({ ...base, ...extra, bootstrap: false }); return authority; },
  };
}
function authorityAdminEnvironment(home) {
  return {
    ...process.env,
    HOME: home,
    CLAUDE_PERMIT_GATE_TEST_MODE: "1",
    CLAUDE_PERMIT_GATE_TEST_KEYCHAIN_WRITER: "/bin/cat",
    CLAUDE_PERMIT_GATE_TEST_ADMIN_ASSUME_OFFLINE: "1",
    CLAUDE_PERMIT_GATE_OFFER_TTL_MS: "5000",
    CLAUDE_PERMIT_GATE_RENEW_INTERVAL_MS: "5000",
    CLAUDE_PERMIT_GATE_RENEW_DEADLINE_MS: "15000",
    CLAUDE_PERMIT_GATE_TERMINAL_RETENTION_MS: "86400000",
  };
}

async function runAuthorityAdmin(home, args, secret, overrides = {}) {
  const input = secret ? Buffer.from(`${secret.toString("base64url")}\n`) : undefined;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [authorityAdminPath, ...args], { env: { ...authorityAdminEnvironment(home), ...overrides }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      input?.fill(0);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

async function startSharedAuthority(home, stateDirectory, provider, port, accountBindingId, authorization, overrides = {}, expectedStatus = 200) {
  const child = spawn(process.execPath, [daemonPath], {
    env: {
      ...authorityAdminEnvironment(home),
      CLAUDE_PERMIT_GATE_DAEMON_MODE: "authority",
      CLAUDE_PERMIT_GATE_AUTHORITY_BOOTSTRAP: "0",
      CLAUDE_PERMIT_GATE_AUTHORITY_STATE_DIR: stateDirectory,
      CLAUDE_PERMIT_GATE_ACCOUNT_BINDING_ID: accountBindingId,
      CLAUDE_PERMIT_GATE_PROVIDER: provider,
      CLAUDE_PERMIT_GATE_PORT: String(port),
      CLAUDE_PERMIT_GATE_MIN: "1",
      CLAUDE_PERMIT_GATE_MAX: "1",
      CLAUDE_PERMIT_GATE_START: "1",
      ...overrides,
    },
    stdio: "ignore",
  });
  await eventually(async () => (await request(port, "GET", "/v1/health", undefined, { authorization })).status === expectedStatus, expectedStatus === 200 ? "shared authority daemon did not become ready" : "shared authority daemon did not fail closed");
  return child;
}

async function stopChild(child) {
  if (child.exitCode === null) child.kill("SIGTERM");
  if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
}

async function authorityDaemon(t, overrides = {}) {
  const port = await unusedPort();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-daemon-"));
  const stateDirectory = path.join(home, "state");
  const principal = authorityPrincipal(700);
  const secondPrincipal = authorityPrincipal(701, { accountBindingId: principal.accountBindingId });
  const wrongLanePrincipal = authorityPrincipal(702, { accountBindingId: principal.accountBindingId, providers: ["anthropic-b"] });
  const verifierStore = await seedAuthorityVerifiers(home, [principal, secondPrincipal, wrongLanePrincipal]);
  const bootstrap = await runAuthorityAdmin(home, ["bootstrap", "--provider", "anthropic-a", "--port", String(port), "--state-dir", stateDirectory, "--minimum-concurrency", "1", "--maximum-concurrency", "1", "--current-concurrency", "1"]);
  assert.deepEqual({ code: bootstrap.code, signal: bootstrap.signal }, { code: 0, signal: null });
  const child = spawn(process.execPath, [daemonPath], {
    env: {
      ...process.env,
      HOME: home,
      CLAUDE_PERMIT_GATE_DAEMON_MODE: "authority",
      CLAUDE_PERMIT_GATE_TEST_MODE: "1",
      CLAUDE_PERMIT_GATE_AUTHORITY_STATE_DIR: stateDirectory,
      CLAUDE_PERMIT_GATE_ACCOUNT_BINDING_ID: principal.accountBindingId,
      CLAUDE_PERMIT_GATE_VERIFIER_STORE: verifierStore,
      CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a",
      CLAUDE_PERMIT_GATE_PORT: String(port),
      CLAUDE_PERMIT_GATE_OFFER_TTL_MS: "5000",
      CLAUDE_PERMIT_GATE_RENEW_INTERVAL_MS: "5000",
      CLAUDE_PERMIT_GATE_RENEW_DEADLINE_MS: "15000",
      CLAUDE_PERMIT_GATE_TERMINAL_RETENTION_MS: "86400000",
      CLAUDE_PERMIT_GATE_MIN: "1",
      CLAUDE_PERMIT_GATE_MAX: "1",
      CLAUDE_PERMIT_GATE_START: "1",
      ...overrides,
    },
    stdio: "ignore",
  });
  await eventually(async () => (await request(port, "GET", "/v1/health", undefined, authorityHeaders(principal))).status === 200, "authority daemon did not become ready");
  const statePath = path.join(stateDirectory, `lane-${port}.json`);
  t.after(async () => { if (child.exitCode === null) child.kill("SIGTERM"); if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve)); await fs.rm(home, { recursive: true, force: true }); });
  return { port, home, stateDirectory, statePath, verifierStore, principal, secondPrincipal, wrongLanePrincipal, child };
}

test("daemon health reports provenance and EADDRINUSE re-probes a compatible owner", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a" }); t.after(() => gate.stop());
  const state = await health(gate.port);
  assert.equal(state.version, 3); assert.equal(state.protocolVersion, 1); assert.equal(state.provider, "anthropic-a"); assert.match(state.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i); assert.match(state.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/);
  const granted = await request(gate.port, "POST", "/acquire", { session: "provenance", expectedInstanceId: state.instanceId, expectedProvider: state.provider, expectedProtocolVersion: state.protocolVersion });
  assert.equal(granted.status, 200); assert.equal(granted.body.instanceId, state.instanceId); assert.equal(granted.body.provider, state.provider); assert.equal(granted.body.protocolVersion, state.protocolVersion); assert.equal((await release(gate.port, granted.body.permitId)).body.ok, true);
  for (const mismatch of [{ expectedInstanceId: "00000000-0000-4000-8000-000000000000" }, { expectedProvider: "anthropic-b" }, { expectedProtocolVersion: 2 }]) {
    const rejected = await request(gate.port, "POST", "/acquire", { session: "provenance", expectedInstanceId: state.instanceId, expectedProvider: state.provider, expectedProtocolVersion: state.protocolVersion, ...mismatch });
    assert.equal(rejected.status, 409); assert.equal(rejected.body.retry, true); assert.equal(rejected.body.permitId, undefined);
  }
  assert.equal((await health(gate.port)).active, 0);
  const contenderHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-gate-")); t.after(() => fs.rm(contenderHome, { recursive: true, force: true }));
  const contender = spawn(process.execPath, [daemonPath], { env: { ...process.env, HOME: contenderHome, PI_CODING_AGENT_DIR: path.join(contenderHome, "agent"), CLAUDE_PERMIT_GATE_PORT: String(gate.port), CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a" }, stdio: "ignore" });
  const exited = await new Promise((resolve) => contender.once("exit", (code, signal) => resolve({ code, signal })));
  assert.deepEqual(exited, { code: 3, signal: null });

  const port = await unusedPort(); const first = new EventEmitter(); const second = new EventEmitter(); first.unref = () => first; second.unref = () => second;
  let probes = 0; let spawns = 0;
  const options = {
    probe: async () => { probes++; return probes === 1 ? undefined : probes === 2 ? { ok: true, version: 3, protocolVersion: 1, provider: "anthropic-a", instanceId: "11111111-1111-4111-8111-111111111111" } : undefined; },
    spawnDaemon: () => { spawns++; return spawns === 1 ? first : second; },
  };
  const pending = await ensureDaemon("/unused", port, "anthropic-a", options);
  assert.equal(pending.compatibility, "invalidOrUnavailable"); assert.equal(pending.spawned, true);
  first.emit("exit", 3, null);
  await eventually(() => probes === 2, "occupied-port winner was not re-probed");
  const retried = await ensureDaemon("/unused", port, "anthropic-a", options);
  assert.equal(retried.spawned, true); assert.equal(spawns, 2, "a compatible occupied-port winner must clear recovery");
  await ensureDaemon("/unused", port, "anthropic-a", { probe: async () => ({ ok: true, protocolVersion: 1, provider: "anthropic-a", instanceId: "11111111-1111-4111-8111-111111111111" }), spawnDaemon: () => second });
});

test("local admission rejects unsafe headers even without the exact switch file", async (t) => {
  const gate = await daemon(); t.after(() => gate.stop());
  const dir = path.join(gate.home, "agent", "claude-permit-gate");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, "require-local-token.typo"), "", { mode: 0o600 });
  const held = await acquire(gate.port, "holder");
  assert.equal(held.status, 200);
  const payload = { permitId: held.body.permitId, reason: "fixture" };
  for (const [name, headers, body, status] of [
    ["foreign Host", { host: "other.example" }, payload, 400],
    ["wrong Host port", { host: "127.0.0.1:1" }, payload, 400],
    ["Origin", { origin: "https://site.example" }, payload, 403],
    ["empty Origin", { origin: "" }, payload, 403],
    ["non-JSON content type", { "content-type": "text/plain" }, payload, 415],
    ["missing content type", {}, undefined, 415],
  ]) {
    await t.test(name, async () => {
      const rejected = await request(gate.port, "POST", "/throttle", body, headers);
      const { active, queued, throttles, cooldownMsRemaining } = await health(gate.port);
      assert.deepEqual({ status: rejected.status, active, queued, throttles, cooldownMsRemaining },
        { status, active: 1, queued: 0, throttles: 0, cooldownMsRemaining: 0 });
    });
  }
  await t.test("health still checks Host and Origin", async () => {
    assert.equal((await request(gate.port, "GET", "/health", undefined, { host: "other.example" })).status, 400);
    assert.equal((await request(gate.port, "GET", "/health", undefined, { origin: "null" })).status, 403);
  });
  await t.test("health counts every admission rejection by status", async () => {
    assert.deepEqual((await health(gate.port)).localRejectionsByStatus, { 400: 3, 403: 3, 415: 2 });
  });
  await t.test("a burst logs one rejection per status", async () => {
    const logged = await eventually(async () => {
      const lines = (await readDaemonLog(gate.home)).match(/local request rejected \(\d+\):/g) ?? [];
      return lines.length >= 3 && lines.sort();
    }, "daemon did not log a rejection for each status", 1_000);
    assert.deepEqual(logged, [400, 403, 415].map((status) => `local request rejected (${status}):`));
  });
});

test("local token enforcement stages old clients, admits updated clients, and rolls back live", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a", PI_CODING_AGENT_DIR: "~/agent" }); t.after(() => gate.stop());
  const agent = path.join(gate.home, "agent");
  const dir = path.join(agent, "claude-permit-gate");
  await t.test("the listening log names the resolved token directory", async () => {
    const line = await eventually(async () => (await readDaemonLog(gate.home)).split("\n").find((entry) => entry.includes("permit daemon listening on")), "listening log did not appear", 1_000);
    assert.ok(line.includes(`token directory ${JSON.stringify(dir)}`), "listening log omitted the configured token directory");
  });
  const switchFile = path.join(dir, "require-local-token.on");
  const tokenFile = path.join(dir, "local-token");
  const token = await fs.readFile(tokenFile, "utf8");
  const auth = { authorization: `Bearer ${token}` };
  const wrongAuth = { authorization: `Bearer ${token[0] === "0" ? "1" : "0"}${token.slice(1)}` };
  const initial = await health(gate.port);
  const old = await acquire(gate.port, "old-client");
  assert.equal(old.status, 200);
  const renewal = { permitId: old.body.permitId };
  assert.equal((await request(gate.port, "POST", "/renew", renewal, auth)).body.ok, true);
  assert.equal((await request(gate.port, "POST", "/renew", renewal, wrongAuth)).body.ok, true);
  assert.equal((await release(gate.port, old.body.permitId)).body.ok, true);
  const staged = await health(gate.port);
  await t.test("health counts missing and wrong tokens with enforcement off", () => {
    assert.deepEqual([initial.localControlPostsWithoutValidToken, staged.localControlPostsWithoutValidToken], [0, 3]);
    assert.deepEqual(staged.localRejectionsByStatus, {});
  });
  await fs.writeFile(switchFile, "", { mode: 0o600 });
  const denied = await acquire(gate.port, "old-client");
  assert.equal(denied.status, 401);
  assert.equal((await request(gate.port, "POST", "/acquire", { session: "wrong-token" }, wrongAuth)).status, 401);
  const state = await health(gate.port);
  assert.deepEqual([state.ok, state.active, state.queued, state.granted], [true, 0, 0, 1]);
  await t.test("health counts rejections and invalid tokens with enforcement on", () => {
    assert.deepEqual(state.localRejectionsByStatus, { 401: 2 });
    assert.equal(state.localControlPostsWithoutValidToken, 5);
  });
  assert.equal((await fs.stat(tokenFile)).mode & 0o777, 0o600);

  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    const updated = await acquirePermitResponse(gate.port, { session: "updated-client", provider: "anthropic-a" }, root, {
      ensure: async () => ({ ...classifyDaemonHealth(await health(gate.port), "anthropic-a"), spawned: false }),
      wait: async () => assert.fail("updated client did not acquire with the token"),
      signal: AbortSignal.timeout(2_000),
    });
    assert.ok(updated.permitId);
    await fs.unlink(switchFile);
    assert.equal((await release(gate.port, updated.permitId)).body.ok, true);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("a local token creation failure reaches the daemon log", async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "permit-token-failure-"));
  t.after(() => fs.rm(scratch, { recursive: true, force: true }));
  const agentFile = path.join(scratch, "not-a-directory");
  await fs.writeFile(agentFile, "fixture");
  const gate = await daemon({ PI_CODING_AGENT_DIR: agentFile }); t.after(() => gate.stop());
  await eventually(async () => (await readDaemonLog(gate.home)).includes("Could not create the local permit token"), "token creation failure did not reach the daemon log", 1_000);
});

test("daemon bounds concurrency and schedules sessions round-robin", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1" }); t.after(() => gate.stop());
  const holder = await acquire(gate.port, "holder"); assert.equal(holder.status, 200);
  const pending = new Map([
    ["a-1", acquire(gate.port, "a").then((response) => ({ label: "a-1", response }))],
    ["b-1", acquire(gate.port, "b").then((response) => ({ label: "b-1", response }))],
    ["a-2", acquire(gate.port, "a").then((response) => ({ label: "a-2", response }))],
  ]);
  await eventually(async () => (await health(gate.port)).queued === 3, "requests did not queue");
  await release(gate.port, holder.body.permitId);
  const grants = [];
  while (pending.size) {
    const winner = await Promise.race(pending.values());
    pending.delete(winner.label);
    grants.push(winner);
    await release(gate.port, winner.response.body.permitId);
  }
  assert.deepEqual(grants.map(({ label }) => label), ["a-1", "b-1", "a-2"]);
  assert.deepEqual(grants.map(({ response }) => response.status), [200, 200, 200]);
  const final = await health(gate.port); assert.equal(final.active, 0); assert.equal(final.queued, 0); assert.equal(final.peakActive, 1);
});

test("closing a queued acquire removes it without consuming a permit", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1" }); t.after(() => gate.stop());
  const holder = await acquire(gate.port, "holder"); const controller = new AbortController();
  const pending = new Promise((resolve) => {
    const payload = JSON.stringify({ session: "waiting" });
    const req = http.request({ host: "127.0.0.1", port: gate.port, method: "POST", path: "/acquire", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } });
    controller.signal.addEventListener("abort", () => req.destroy(), { once: true }); req.on("error", resolve); req.end(payload);
  });
  await eventually(async () => (await health(gate.port)).queued === 1, "request did not queue"); controller.abort(); await pending;
  await eventually(async () => (await health(gate.port)).queued === 0, "aborted request remained queued"); await release(gate.port, holder.body.permitId);
  const state = await health(gate.port); assert.equal(state.active, 0); assert.equal(state.cancelled, 1);
});

test("releases a grant when its queued client disconnects before the response flushes", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-gate-"));
  const preload = path.join(home, "delay-grant-response.cjs");
  await fs.writeFile(preload, `const http = require("node:http"); const end = http.ServerResponse.prototype.end; http.ServerResponse.prototype.end = function(chunk, ...args) { if (String(chunk).includes("\\\"permitId\\\"")) { setTimeout(() => end.call(this, chunk, ...args), 100); return this; } return end.call(this, chunk, ...args); };`);
  const port = await unusedPort(); const child = await startDaemon(port, home, { NODE_OPTIONS: `--require=${preload}`, CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1" });
  const gate = { port, home, child, async stop() { if (this.child.exitCode === null) this.child.kill("SIGTERM"); if (this.child.exitCode === null) await new Promise((resolve) => this.child.once("exit", resolve)); await fs.rm(home, { recursive: true, force: true }); } }; t.after(() => gate.stop());
  const holder = await acquire(port, "holder");
  const disconnected = new Promise((resolve) => {
    const payload = JSON.stringify({ session: "waiting" }); const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/acquire", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } });
    req.once("error", resolve); req.end(payload); gate.disconnect = () => req.destroy();
  });
  await eventually(async () => (await health(port)).queued === 1, "request did not queue");
  await release(port, holder.body.permitId); await eventually(async () => (await health(port)).active === 1, "queued request was not granted"); gate.disconnect(); await disconnected;
  await eventually(async () => (await health(port)).active === 0, "disconnected grant remained active");
  assert.equal((await health(port)).released, 2);
});

test("throttles before releasing, caps cooldown, and renews live permits", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1", CLAUDE_PERMIT_GATE_MAX_COOLDOWN_MS: "1000", CLAUDE_PERMIT_GATE_PERMIT_TTL_MS: "100" }); t.after(() => gate.stop());
  const first = await acquire(gate.port, "first"); const waiting = acquire(gate.port, "next"); await eventually(async () => (await health(gate.port)).queued === 1, "request did not queue");
  const throttle = await request(gate.port, "POST", "/throttle", { permitId: first.body.permitId, reason: "test", cooldownMs: 600000 }); assert.equal(throttle.body.ok, true); assert(throttle.body.cooldownMsRemaining <= 1000);
  const second = await waiting; assert.equal(second.status, 200);
  for (let i = 0; i < 3; i++) { await delay(50); assert.equal((await request(gate.port, "POST", "/renew", { permitId: second.body.permitId })).body.ok, true); }
  assert.equal((await health(gate.port)).expired, 0); await release(gate.port, second.body.permitId);
});

test("graceful restart preserves live permits before granting replacements", async (t) => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1", CLAUDE_PERMIT_GATE_PERMIT_TTL_MS: "10000" });
  t.after(() => gate.stop());
  const held = await acquire(gate.port, "held");
  assert.equal(held.status, 200);
  gate.child.kill("SIGTERM");
  await new Promise((resolve) => gate.child.once("exit", resolve));
  gate.child = await startDaemon(gate.port, gate.home, gate.overrides);
  const restored = await health(gate.port);
  assert.equal(restored.active, 1, "replacement must quarantine the pre-restart lease");
  const waiting = acquire(gate.port, "waiting");
  await eventually(async () => (await health(gate.port)).queued === 1, "replacement granted while a restored lease was active");
  assert.equal((await release(gate.port, held.body.permitId)).body.ok, true);
  assert.equal((await waiting).status, 200);
});

test("reclaims abandoned permits and drains waiters on shutdown", async () => {
  const gate = await daemon({ CLAUDE_PERMIT_GATE_MIN: "1", CLAUDE_PERMIT_GATE_MAX: "1", CLAUDE_PERMIT_GATE_START: "1", CLAUDE_PERMIT_GATE_PERMIT_TTL_MS: "100" });
  const leaked = await acquire(gate.port, "leaked"); const waiting = acquire(gate.port, "waiting"); await eventually(async () => (await health(gate.port)).queued === 1, "request did not queue");
  await delay(120); await eventually(async () => (await health(gate.port)).expired === 1, "lease was not reclaimed");
  const recovered = await waiting; assert.equal(recovered.status, 200); const another = acquire(gate.port, "shutdown"); await eventually(async () => (await health(gate.port)).queued === 1, "shutdown request did not queue");
  gate.child.kill("SIGTERM"); const retry = await another; assert.equal(retry.status, 503); assert.equal(retry.body.retry, true); await new Promise((resolve) => gate.child.once("exit", resolve));
});

test("authority keeps mutating after a request stalls mid-body", async (t) => {
  const gate = await authorityDaemon(t);
  const principal = gate.principal;
  const payload = JSON.stringify(ticketCreate(principal, { session: authorityUuid(2750), request: authorityUuid(3750), now: Date.now() }));
  const { tokenId, secret } = authorityToken(principal);
  const authorization = `Bearer ${tokenId}.${secret.toString("base64url")}`;
  // A stalled request announces its headers and part of its body, then never finishes. Its
  // mutation must not be queued, or one such request wedges every later write on the lane.
  const stalled = await new Promise((resolve, reject) => {
    const socket = net.connect(gate.port, "127.0.0.1", () => {
      socket.write(`POST /v1/tickets HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${authorization}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n`);
      socket.write(payload.slice(0, 20));
      resolve(socket);
    });
    socket.on("error", reject);
  });
  t.after(() => stalled.destroy());
  const healthy = await request(gate.port, "POST", "/v1/tickets", ticketCreate(principal, { session: authorityUuid(2751), request: authorityUuid(3751), now: Date.now() }), authorityHeaders(principal));
  assert.equal(healthy.status, 201); assert.equal(healthy.body.state, "offered");
  // Destroying the stalled request must reject its body instead of leaving it unsettled forever.
  stalled.destroy();
  const cancelled = await request(gate.port, "POST", `/v1/tickets/${healthy.body.ticketId}/cancel`, ticketMutation(principal, { operation: authorityUuid(4751), revision: healthy.body.revision }), authorityHeaders(principal));
  assert.equal(cancelled.status, 200); assert.equal(cancelled.body.state, "cancelled");
  const after = await request(gate.port, "POST", "/v1/tickets", ticketCreate(principal, { session: authorityUuid(2752), request: authorityUuid(3752), now: Date.now() }), authorityHeaders(principal));
  assert.equal(after.status, 201); assert.equal(after.body.state, "offered");
});

test("authority replays creates and compacts terminal records without recreating them", async (t) => {
  const gate = await durableAuthority(t);
  const principal = authorityPrincipal(1);
  const create = ticketCreate(principal, { session: authorityUuid(201), request: authorityUuid(301), now: gate.time.now });
  const first = await gate.authority.createTicket(principal, create);
  const replay = await gate.authority.createTicket(principal, create);
  assert.equal(first.replayed, false); assert.equal(replay.replayed, true); assert.equal(replay.ticket.ticketId, first.ticket.ticketId);
  const claimed = await gate.authority.mutateTicket(principal, first.ticket.ticketId, "claim", ticketMutation(principal, { operation: authorityUuid(401), revision: first.ticket.revision }));
  await gate.authority.mutateTicket(principal, first.ticket.ticketId, "complete", ticketMutation(principal, { operation: authorityUuid(402), revision: claimed.ticket.revision, lease: claimed.ticket.lease, outcome: "released" }));
  gate.restart();
  gate.time.now += AUTHORITY_TIMING.terminalRetentionMs + 1;
  await gate.authority.createTicket(principal, ticketCreate(principal, { session: authorityUuid(202), request: authorityUuid(302), now: gate.time.now }));
  assert.throws(() => gate.authority.getTicket(principal, first.ticket.ticketId), (error) => error instanceof AuthorityError && error.code === "not_found");
  await assert.rejects(() => gate.authority.createTicket(principal, create), (error) => error instanceof AuthorityError && error.code === "invalid_request");
});

test("authority authenticates reconnect-stable tickets and manages verifier generations offline", async (t) => {
  const gate = await authorityDaemon(t);
  const firstPrincipal = gate.principal;
  const secondPrincipal = gate.secondPrincipal;
  const now = Date.now();
  const firstRequest = ticketCreate(firstPrincipal, { session: authorityUuid(2701), request: authorityUuid(3701), now });
  const secondRequest = ticketCreate(secondPrincipal, { session: authorityUuid(2702), request: authorityUuid(3702), now });
  for (const headers of [{}, { authorization: "Bearer malformed" }, { authorization: "Bearer unknown.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }]) {
    const rejected = await request(gate.port, "POST", "/v1/tickets", firstRequest, headers);
    assert.equal(rejected.status, 401); assert.equal(rejected.body.error.code, "unauthenticated");
  }
  const wrongLane = await request(gate.port, "POST", "/v1/tickets", { ...firstRequest, provider: "anthropic-b", requestId: authorityUuid(3799) }, authorityHeaders(firstPrincipal));
  const first = await request(gate.port, "POST", "/v1/tickets", firstRequest, authorityHeaders(firstPrincipal));
  const queued = await request(gate.port, "POST", "/v1/tickets", secondRequest, authorityHeaders(secondPrincipal));
  const reconnect = await request(gate.port, "POST", "/v1/tickets", secondRequest, authorityHeaders(secondPrincipal));
  assert.equal(wrongLane.status, 403); assert.equal(wrongLane.body.error.code, "forbidden_lane");
  assert.equal(first.status, 201); assert.equal(first.body.state, "offered"); assert.equal(first.headers.etag, `"revision-${first.body.revision}"`);
  assert.equal(queued.status, 201); assert.equal(queued.body.state, "queued"); assert.equal(reconnect.status, 200); assert.equal(reconnect.headers["idempotency-replayed"], "true"); assert.equal(reconnect.body.ticketId, queued.body.ticketId);
  const forbiddenExisting = await request(gate.port, "GET", `/v1/tickets/${queued.body.ticketId}`, undefined, authorityHeaders(gate.wrongLanePrincipal));
  const forbiddenMissing = await request(gate.port, "GET", `/v1/tickets/${authorityUuid(4799)}`, undefined, authorityHeaders(gate.wrongLanePrincipal));
  assert.equal(forbiddenExisting.status, 403); assert.equal(forbiddenExisting.body.error.code, "forbidden_lane");
  assert.equal(forbiddenMissing.status, forbiddenExisting.status); assert.equal(forbiddenMissing.body.error.code, forbiddenExisting.body.error.code);
  const cancelRequest = ticketMutation(firstPrincipal, { operation: authorityUuid(4701), revision: first.body.revision });
  const cancelled = await request(gate.port, "POST", `/v1/tickets/${first.body.ticketId}/cancel`, cancelRequest, authorityHeaders(firstPrincipal));
  const replayedCancel = await request(gate.port, "POST", `/v1/tickets/${first.body.ticketId}/cancel`, cancelRequest, authorityHeaders(firstPrincipal));
  const offered = await request(gate.port, "GET", `/v1/tickets/${queued.body.ticketId}`, undefined, authorityHeaders(secondPrincipal));
  const claimRequest = ticketMutation(secondPrincipal, { operation: authorityUuid(4702), revision: offered.body.revision });
  const claimed = await request(gate.port, "POST", `/v1/tickets/${queued.body.ticketId}/claim`, claimRequest, authorityHeaders(secondPrincipal));
  assert.equal(cancelled.body.state, "cancelled"); assert.equal(replayedCancel.headers["idempotency-replayed"], "true"); assert.equal(offered.body.state, "offered"); assert.equal(claimed.body.state, "active");

  const sharedHome = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authentication-"));
  const sharedStateDirectory = path.join(sharedHome, "state");
  const providers = ["anthropic-a", "anthropic-b", "anthropic-c"];
  const sharedPorts = await Promise.all(providers.map(() => unusedPort()));
  const laneBindings = new Map(providers.map((provider, index) => [provider, authorityUuid(8_000 + index)]));
  const installationOne = authorityUuid(810);
  const installationTwo = authorityUuid(811);
  const installationThree = authorityUuid(812);
  const tokenOne = crypto.randomBytes(32);
  const tokenRead = crypto.randomBytes(32);
  const tokenPublish = crypto.randomBytes(32);
  const tokenTwo = crypto.randomBytes(32);
  const tokenNarrow = crypto.randomBytes(32);
  const tokenRotated = crypto.randomBytes(32);
  const bearer = (tokenId, secret) => `Bearer ${tokenId}.${secret.toString("base64url")}`;
  const expiry = String(Date.now() + 3_600_000);
  const enroll = async ({ tokenId, secret, installationId, scope, lanes }) => {
    const result = await runAuthorityAdmin(sharedHome, ["enroll", "--installation-id", installationId, "--scope", scope, "--lanes", lanes.join(","), "--token-id", tokenId, "--keychain-service", "test.authority", "--keychain-account", `${tokenId}.account`, "--expires-at-epoch-ms", expiry], secret);
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null });
    assert.equal(result.stdout.includes(secret.toString("base64url")), false); assert.equal(result.stderr.includes(secret.toString("base64url")), false);
  };
  await enroll({ tokenId: "permit-one", secret: tokenOne, installationId: installationOne, scope: "permit:mutate", lanes: providers });
  await enroll({ tokenId: "read-one", secret: tokenRead, installationId: installationOne, scope: "snapshot:read", lanes: providers });
  await enroll({ tokenId: "publish-one", secret: tokenPublish, installationId: installationOne, scope: "allowance:publish", lanes: providers });
  await enroll({ tokenId: "permit-two", secret: tokenTwo, installationId: installationTwo, scope: "permit:mutate", lanes: providers });
  await enroll({ tokenId: "permit-narrow", secret: tokenNarrow, installationId: installationThree, scope: "permit:mutate", lanes: ["anthropic-a"] });
  const verifierStore = authorityVerifierPath({ home: sharedHome });
  // Simulate the existing on-disk store from before lane D was retired.
  const legacyStore = JSON.parse(await fs.readFile(verifierStore, "utf8"));
  for (const record of legacyStore.verifiers) record.laneAllowlist.push("anthropic-d");
  const retiredPrincipal = authorityPrincipal(813, { providers: ["anthropic-d"] });
  legacyStore.verifiers.push(authorityVerifierRecord(retiredPrincipal, "permit:mutate"));
  await fs.writeFile(verifierStore, JSON.stringify(legacyStore));
  const verifiedStore = readAuthorityVerifierStore(verifierStore);
  assert.deepEqual(authenticateAuthorityBearer(bearer("permit-one", tokenOne), verifiedStore).providers, providers);
  assert.throws(() => authenticateAuthorityBearer(bearer("permit-one", tokenOne), verifiedStore, { provider: "anthropic-d" }), { code: "forbidden_lane" });
  assert.throws(() => authenticateAuthorityBearer(authorityHeaders(retiredPrincipal).authorization, verifiedStore, { provider: "anthropic-a" }), { code: "forbidden_lane" });
  for (const [index, provider] of providers.entries()) {
    const result = await runAuthorityAdmin(sharedHome, ["bootstrap", "--provider", provider, "--port", String(sharedPorts[index]), "--state-dir", sharedStateDirectory]);
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null });
  }
  const sharedDaemons = [];
  t.after(async () => { await Promise.all(sharedDaemons.map(stopChild)); await fs.rm(sharedHome, { recursive: true, force: true }); });
  for (const [index, provider] of providers.entries()) {
    sharedDaemons.push(await startSharedAuthority(sharedHome, sharedStateDirectory, provider, sharedPorts[index], laneBindings.get(provider), bearer("permit-one", tokenOne)));
  }
  const sharedCreate = (installationId, provider, accountBindingId, requestId) => ({ schemaVersion: 1, provider, accountBindingId, installationId, sessionId: crypto.randomUUID(), requestId, createdAtEpochMs: Date.now() });
  const laneAStatePath = path.join(sharedStateDirectory, `lane-${sharedPorts[0]}.json`);
  const laneBStatePath = path.join(sharedStateDirectory, `lane-${sharedPorts[1]}.json`);
  const laneABeforeDenials = await fs.readFile(laneAStatePath, "utf8");
  const laneBBeforeDenials = await fs.readFile(laneBStatePath, "utf8");
  const wrongRole = await request(sharedPorts[0], "POST", "/v1/tickets", sharedCreate(installationOne, "anthropic-a", laneBindings.get("anthropic-a"), crypto.randomUUID()), { authorization: bearer("read-one", tokenRead) });
  const wrongOwner = await request(sharedPorts[0], "POST", "/v1/tickets", sharedCreate(installationOne, "anthropic-a", laneBindings.get("anthropic-a"), crypto.randomUUID()), { authorization: bearer("permit-two", tokenTwo) });
  const sharedWrongLane = await request(sharedPorts[1], "POST", "/v1/tickets", sharedCreate(installationThree, "anthropic-b", laneBindings.get("anthropic-b"), crypto.randomUUID()), { authorization: bearer("permit-narrow", tokenNarrow) });
  const wrongBinding = await request(sharedPorts[0], "POST", "/v1/tickets", sharedCreate(installationOne, "anthropic-a", authorityUuid(8_100), crypto.randomUUID()), { authorization: bearer("permit-one", tokenOne) });
  const snapshotAllowed = await request(sharedPorts[0], "GET", "/v1/snapshot", undefined, { authorization: bearer("read-one", tokenRead) });
  const snapshotWrongRole = await request(sharedPorts[0], "GET", "/v1/snapshot", undefined, { authorization: bearer("permit-one", tokenOne) });
  const publishWrongRole = await request(sharedPorts[0], "POST", "/v1/allowance", { schemaVersion: 1, installationId: installationOne, provider: "anthropic-a", accountBindingId: laneBindings.get("anthropic-a"), publishId: crypto.randomUUID(), publisherSequence: 1, observedAtEpochMs: Date.now(), fiveHour: null, sevenDay: null }, { authorization: bearer("read-one", tokenRead) });
  assert.deepEqual([wrongRole.body.error.code, wrongOwner.body.error.code, sharedWrongLane.body.error.code, wrongBinding.body.error.code], ["forbidden_scope", "unauthenticated", "forbidden_lane", "account_binding_mismatch"]);
  assert.deepEqual([wrongRole.status, wrongOwner.status, sharedWrongLane.status, wrongBinding.status], [403, 401, 403, 409]);
  assert.equal(snapshotAllowed.status, 200); assert.equal(snapshotWrongRole.status, 403); assert.equal(publishWrongRole.status, 403);
  assert.equal(await fs.readFile(laneAStatePath, "utf8"), laneABeforeDenials); assert.equal(await fs.readFile(laneBStatePath, "utf8"), laneBBeforeDenials);

  const allowancePublish = { schemaVersion: 1, installationId: installationOne, provider: "anthropic-a", accountBindingId: laneBindings.get("anthropic-a"), publishId: authorityUuid(8_120), publisherSequence: 1, observedAtEpochMs: Date.now(), fiveHour: { utilization: 47.5, status: "allowed", resetEpochSeconds: 1_760_003_600 }, sevenDay: null };
  const published = await request(sharedPorts[0], "POST", "/v1/allowance", allowancePublish, { authorization: bearer("publish-one", tokenPublish) });
  const replayedPublish = await request(sharedPorts[0], "POST", "/v1/allowance", allowancePublish, { authorization: bearer("publish-one", tokenPublish) });
  const acceptedAllowance = { observedAtEpochMs: allowancePublish.observedAtEpochMs, fiveHour: allowancePublish.fiveHour, sevenDay: allowancePublish.sevenDay };
  const allowanceResponse = { schemaVersion: 1, protocolVersion: 2, authorityId: snapshotAllowed.body.authorityId, laneTerm: snapshotAllowed.body.laneTerm, instanceId: snapshotAllowed.body.instanceId, laneId: "A", provider: "anthropic-a", port: sharedPorts[0], publishId: allowancePublish.publishId, disposition: "accepted", accepted: acceptedAllowance };
  assert.equal(published.status, 200); assert.deepEqual(published.headers["cache-control"], "no-store"); assert.deepEqual(published.headers["content-type"], "application/json; charset=utf-8"); assert.equal(published.headers["idempotency-replayed"], undefined); assert.deepEqual(published.body, allowanceResponse);
  assert.equal(replayedPublish.status, 200); assert.deepEqual(replayedPublish.headers["cache-control"], "no-store"); assert.deepEqual(replayedPublish.headers["content-type"], "application/json; charset=utf-8"); assert.equal(replayedPublish.headers["idempotency-replayed"], "true"); assert.deepEqual(replayedPublish.body, { ...allowanceResponse, disposition: "replayed" });

  const precommitState = await fs.readFile(laneAStatePath, "utf8");
  const storeBeforeRevocation = await fs.readFile(verifierStore);
  const revokeResult = await runAuthorityAdmin(sharedHome, ["revoke", "--installation-id", installationOne]);
  assert.deepEqual({ code: revokeResult.code, signal: revokeResult.signal }, { code: 0, signal: null });
  const revokedCreateResult = await request(sharedPorts[0], "POST", "/v1/tickets", sharedCreate(installationOne, "anthropic-a", laneBindings.get("anthropic-a"), crypto.randomUUID()), { authorization: bearer("permit-one", tokenOne) });
  assert.equal(revokedCreateResult.status, 401); assert.equal(revokedCreateResult.body.error.code, "unauthenticated"); assert.equal(await fs.readFile(laneAStatePath, "utf8"), precommitState);
  const storeAfterRevocation = await fs.readFile(verifierStore);
  assert.equal(JSON.parse(storeAfterRevocation).generation, JSON.parse(storeBeforeRevocation).generation + 1);
  const readOnlyAdvance = await request(sharedPorts[0], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
  assert.equal(readOnlyAdvance.status, 200);
  assert.equal(JSON.parse(await fs.readFile(laneAStatePath, "utf8")).verifierGeneration, JSON.parse(storeAfterRevocation).generation);
  await fs.writeFile(verifierStore, storeBeforeRevocation, { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);
  const readOnlyRollback = await request(sharedPorts[0], "GET", "/v1/health", undefined, { authorization: bearer("permit-one", tokenOne) });
  assert.equal(readOnlyRollback.status, 503); assert.equal(readOnlyRollback.body.error.code, "verifier_unavailable");
  await stopChild(sharedDaemons[0]);
  sharedDaemons[0] = await startSharedAuthority(sharedHome, sharedStateDirectory, providers[0], sharedPorts[0], laneBindings.get(providers[0]), bearer("permit-two", tokenTwo), {}, 503);
  const restartRollback = await request(sharedPorts[0], "GET", "/v1/health", undefined, { authorization: bearer("permit-one", tokenOne) });
  assert.equal(restartRollback.status, 503); assert.equal(restartRollback.body.error.code, "verifier_unavailable");
  await fs.writeFile(verifierStore, storeAfterRevocation, { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);
  await stopChild(sharedDaemons[0]);
  sharedDaemons[0] = await startSharedAuthority(sharedHome, sharedStateDirectory, providers[0], sharedPorts[0], laneBindings.get(providers[0]), bearer("permit-two", tokenTwo));
  for (const [index, provider] of providers.entries()) {
    const revoked = await request(sharedPorts[index], "GET", "/v1/health", undefined, { authorization: bearer("permit-one", tokenOne) });
    const unaffected = await request(sharedPorts[index], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
    const committed = await request(sharedPorts[index], "POST", "/v1/tickets", sharedCreate(installationTwo, provider, laneBindings.get(provider), crypto.randomUUID()), { authorization: bearer("permit-two", tokenTwo) });
    assert.equal(revoked.status, 401); assert.equal(unaffected.status, 200); assert.equal(committed.status, 201);
    assert.equal(JSON.parse(await fs.readFile(path.join(sharedStateDirectory, `lane-${sharedPorts[index]}.json`), "utf8")).verifierGeneration, JSON.parse(storeAfterRevocation).generation);
  }
  const rotation = await runAuthorityAdmin(sharedHome, ["rotate", "--old-token-id", "permit-two", "--new-token-id", "permit-two-next", "--keychain-service", "test.authority", "--keychain-account", "permit-two-next.account", "--expires-at-epoch-ms", String(Date.now() + 3_600_000)], tokenRotated);
  assert.equal(rotation.code, 0);
  const storeAfterRotation = await fs.readFile(verifierStore);
  for (const [index, provider] of providers.entries()) {
    const overlap = await request(sharedPorts[index], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
    const successor = await request(sharedPorts[index], "GET", "/v1/health", undefined, { authorization: bearer("permit-two-next", tokenRotated) });
    const committed = await request(sharedPorts[index], "POST", "/v1/tickets", sharedCreate(installationTwo, provider, laneBindings.get(provider), crypto.randomUUID()), { authorization: bearer("permit-two-next", tokenRotated) });
    assert.equal(overlap.status, 200); assert.equal(successor.status, 200); assert.equal(committed.status, 201);
    assert.equal(JSON.parse(await fs.readFile(path.join(sharedStateDirectory, `lane-${sharedPorts[index]}.json`), "utf8")).verifierGeneration, JSON.parse(storeAfterRotation).generation);
  }

  await fs.writeFile(verifierStore, storeAfterRevocation, { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);
  const rolledBack = await request(sharedPorts[2], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
  assert.equal(rolledBack.status, 503); assert.equal(rolledBack.body.error.code, "verifier_unavailable");
  await fs.writeFile(verifierStore, storeAfterRotation, { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);
  await stopChild(sharedDaemons[2]);
  sharedDaemons[2] = await startSharedAuthority(sharedHome, sharedStateDirectory, providers[2], sharedPorts[2], laneBindings.get(providers[2]), bearer("permit-two", tokenTwo));
  await fs.chmod(verifierStore, 0o644);
  const unreadable = await request(sharedPorts[2], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
  assert.equal(unreadable.status, 503); assert.equal(unreadable.body.error.code, "verifier_unavailable");
  await fs.chmod(verifierStore, 0o600);
  await fs.writeFile(verifierStore, "{broken", { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);
  const malformed = await request(sharedPorts[0], "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) });
  assert.equal(malformed.status, 503); assert.equal(malformed.body.error.code, "verifier_unavailable");
  await fs.writeFile(verifierStore, storeAfterRotation, { mode: 0o600 }); await fs.chmod(verifierStore, 0o600);

  const concurrentVerifiers = [
    { tokenId: "fence-enroll-one", secret: crypto.randomBytes(32), installationId: authorityUuid(820) },
    { tokenId: "fence-enroll-two", secret: crypto.randomBytes(32), installationId: authorityUuid(821) },
    { tokenId: "fence-rotate-one", secret: crypto.randomBytes(32), installationId: authorityUuid(822) },
    { tokenId: "fence-rotate-two", secret: crypto.randomBytes(32), installationId: authorityUuid(823) },
    { tokenId: "fence-revoke-one", secret: crypto.randomBytes(32), installationId: authorityUuid(824) },
    { tokenId: "fence-revoke-two", secret: crypto.randomBytes(32), installationId: authorityUuid(825) },
  ];
  const beforeConcurrentEnrollment = JSON.parse(await fs.readFile(verifierStore, "utf8"));
  const enrollmentResults = await Promise.all(concurrentVerifiers.map(async ({ tokenId, secret, installationId }) => ({ secret, result: await runAuthorityAdmin(sharedHome, ["enroll", "--installation-id", installationId, "--scope", "permit:mutate", "--lanes", providers.join(","), "--token-id", tokenId, "--keychain-service", "test.authority", "--keychain-account", `${tokenId}.account`, "--expires-at-epoch-ms", String(Date.now() + 3_600_000)], secret) })));
  for (const { secret, result } of enrollmentResults) {
    assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null });
    assert.equal(result.stdout.includes(secret.toString("base64url")), false); assert.equal(result.stderr.includes(secret.toString("base64url")), false);
  }
  const afterConcurrentEnrollment = JSON.parse(await fs.readFile(verifierStore, "utf8"));
  assert.equal(afterConcurrentEnrollment.generation, beforeConcurrentEnrollment.generation + concurrentVerifiers.length);
  for (const { tokenId } of concurrentVerifiers) assert(afterConcurrentEnrollment.verifiers.some((record) => record.tokenId === tokenId));

  const rotatedVerifiers = [
    { source: concurrentVerifiers[2], tokenId: "fence-rotate-one-next", secret: crypto.randomBytes(32) },
    { source: concurrentVerifiers[3], tokenId: "fence-rotate-two-next", secret: crypto.randomBytes(32) },
  ];
  const beforeConcurrentUpdates = afterConcurrentEnrollment.generation;
  const concurrentUpdateResults = await Promise.all([
    ...rotatedVerifiers.map(async ({ source, tokenId, secret }) => ({ secret, result: await runAuthorityAdmin(sharedHome, ["rotate", "--old-token-id", source.tokenId, "--new-token-id", tokenId, "--keychain-service", "test.authority", "--keychain-account", `${tokenId}.account`, "--expires-at-epoch-ms", String(Date.now() + 3_600_000)], secret) })),
    ...concurrentVerifiers.slice(4).map(async ({ tokenId }) => ({ result: await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", tokenId]) })),
  ]);
  for (const { result } of concurrentUpdateResults) assert.deepEqual({ code: result.code, signal: result.signal }, { code: 0, signal: null });
  const afterConcurrentUpdates = JSON.parse(await fs.readFile(verifierStore, "utf8"));
  assert.equal(afterConcurrentUpdates.generation, beforeConcurrentUpdates + concurrentUpdateResults.length);
  for (const { tokenId } of rotatedVerifiers) assert(afterConcurrentUpdates.verifiers.some((record) => record.tokenId === tokenId));
  for (const { tokenId } of concurrentVerifiers.slice(4)) assert.notEqual(afterConcurrentUpdates.verifiers.find((record) => record.tokenId === tokenId).revokedAtEpochMs, null);

  const verifierFence = authorityVerifierFencePath(verifierStore);
  const verifierFenceDirectory = path.dirname(verifierFence);
  const fenceOwner = (pid) => ({ schemaVersion: 2, ownerToken: crypto.randomBytes(32).toString("hex"), pid, uid: process.getuid(), createdAtEpochMs: Date.now(), processUptimeMs: Math.floor(process.uptime() * 1_000), processBirthId: crypto.randomBytes(32).toString("hex"), livenessId: crypto.randomBytes(12).toString("base64url") });
  const fenceLivenessPath = (owner) => path.join("/tmp", `.cpf-${process.getuid()}`, `${crypto.createHash("sha256").update(path.resolve(verifierFence)).digest("base64url").slice(0, 16)}-${owner.livenessId}`);
  const fenceBirthProof = (owner) => ({ schemaVersion: 1, ownerToken: owner.ownerToken, pid: owner.pid, processBirthId: owner.processBirthId, processUptimeMs: owner.processUptimeMs });
  const startFenceLiveness = async (owner, proof = fenceBirthProof(owner)) => {
    const endpoint = fenceLivenessPath(owner);
    const server = net.createServer((socket) => { socket.end(`${JSON.stringify(proof)}\n`); });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
    await fs.chmod(endpoint, 0o600);
    return { server, endpoint, async stop() { if (server.listening) await new Promise((resolve) => server.close(resolve)); try { await fs.unlink(endpoint); } catch {} } };
  };
  const deadFenceOwner = async () => {
    const holder = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve, reject) => { holder.once("error", reject); holder.once("exit", resolve); });
    return fenceOwner(holder.pid);
  };
  const recoveryPath = (owner) => path.join(verifierFenceDirectory, `.${path.basename(verifierFence)}.${owner.ownerToken}.recovery`);

  const liveFenceOwner = fenceOwner(process.pid);
  const liveFenceLiveness = await startFenceLiveness(liveFenceOwner);
  await fs.writeFile(verifierFence, `${JSON.stringify(liveFenceOwner)}\n`, { mode: 0o600 }); await fs.chmod(verifierFence, 0o600);
  assert.equal((await fs.lstat(verifierFence)).mode & 0o777, 0o600); assert.equal((await fs.lstat(verifierFenceDirectory)).mode & 0o077, 0); assert.equal((await fs.lstat(liveFenceLiveness.endpoint)).mode & 0o777, 0o600);
  const liveFenceStore = await fs.readFile(verifierStore, "utf8");
  const liveFenceStartedAt = Date.now();
  const liveFenceResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", concurrentVerifiers[0].tokenId], undefined, { CLAUDE_PERMIT_GATE_TEST_VERIFIER_FENCE_TIMEOUT_MS: "100" });
  assert.notEqual(liveFenceResult.code, 0); assert(Date.now() - liveFenceStartedAt >= 50); assert.equal(await fs.readFile(verifierStore, "utf8"), liveFenceStore); assert.equal(await fs.readFile(verifierFence, "utf8"), `${JSON.stringify(liveFenceOwner)}\n`);
  await fs.unlink(verifierFence); await liveFenceLiveness.stop();

  const afterRecoveryLinkOwner = await deadFenceOwner();
  const afterRecoveryLinkPath = recoveryPath(afterRecoveryLinkOwner);
  await fs.writeFile(verifierFence, `${JSON.stringify(afterRecoveryLinkOwner)}\n`, { mode: 0o600 }); await fs.chmod(verifierFence, 0o600); await fs.link(verifierFence, afterRecoveryLinkPath);
  const afterRecoveryLinkResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", concurrentVerifiers[1].tokenId]);
  assert.deepEqual({ code: afterRecoveryLinkResult.code, signal: afterRecoveryLinkResult.signal }, { code: 0, signal: null });
  assert.notEqual(JSON.parse(await fs.readFile(verifierStore, "utf8")).verifiers.find((record) => record.tokenId === concurrentVerifiers[1].tokenId).revokedAtEpochMs, null);
  await assert.rejects(fs.lstat(verifierFence), { code: "ENOENT" }); await assert.rejects(fs.lstat(afterRecoveryLinkPath), { code: "ENOENT" });

  const afterPrimaryUnlinkOwner = await deadFenceOwner();
  const afterPrimaryUnlinkPath = recoveryPath(afterPrimaryUnlinkOwner);
  await fs.writeFile(verifierFence, `${JSON.stringify(afterPrimaryUnlinkOwner)}\n`, { mode: 0o600 }); await fs.chmod(verifierFence, 0o600); await fs.link(verifierFence, afterPrimaryUnlinkPath); await fs.unlink(verifierFence);
  const afterPrimaryUnlinkResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", concurrentVerifiers[0].tokenId]);
  assert.deepEqual({ code: afterPrimaryUnlinkResult.code, signal: afterPrimaryUnlinkResult.signal }, { code: 0, signal: null });
  assert.notEqual(JSON.parse(await fs.readFile(verifierStore, "utf8")).verifiers.find((record) => record.tokenId === concurrentVerifiers[0].tokenId).revokedAtEpochMs, null);
  await assert.rejects(fs.lstat(verifierFence), { code: "ENOENT" }); await assert.rejects(fs.lstat(afterPrimaryUnlinkPath), { code: "ENOENT" });

  const mismatchedBirthOwner = fenceOwner(process.pid);
  const mismatchedBirthLiveness = await startFenceLiveness(mismatchedBirthOwner, { ...fenceBirthProof(mismatchedBirthOwner), processBirthId: crypto.randomBytes(32).toString("hex") });
  await fs.writeFile(verifierFence, `${JSON.stringify(mismatchedBirthOwner)}\n`, { mode: 0o600 }); await fs.chmod(verifierFence, 0o600);
  const mismatchedBirthStore = await fs.readFile(verifierStore, "utf8");
  const mismatchedBirthResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", rotatedVerifiers[0].source.tokenId], undefined, { CLAUDE_PERMIT_GATE_TEST_VERIFIER_FENCE_TIMEOUT_MS: "100" });
  assert.notEqual(mismatchedBirthResult.code, 0); assert.equal(await fs.readFile(verifierStore, "utf8"), mismatchedBirthStore); assert.equal(await fs.readFile(verifierFence, "utf8"), `${JSON.stringify(mismatchedBirthOwner)}\n`);
  await fs.unlink(verifierFence); await mismatchedBirthLiveness.stop();

  const reusedPidOwner = fenceOwner(process.pid);
  await fs.writeFile(verifierFence, `${JSON.stringify(reusedPidOwner)}\n`, { mode: 0o600 }); await fs.chmod(verifierFence, 0o600);
  const reusedPidResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", rotatedVerifiers[0].source.tokenId]);
  assert.deepEqual({ code: reusedPidResult.code, signal: reusedPidResult.signal }, { code: 0, signal: null });
  assert.notEqual(JSON.parse(await fs.readFile(verifierStore, "utf8")).verifiers.find((record) => record.tokenId === rotatedVerifiers[0].source.tokenId).revokedAtEpochMs, null);
  await assert.rejects(fs.lstat(verifierFence), { code: "ENOENT" });

  const unsafeFenceTarget = path.join(sharedHome, "unsafe-verifier-fence-target");
  await fs.writeFile(unsafeFenceTarget, "unchanged", { mode: 0o600 }); await fs.symlink(unsafeFenceTarget, verifierFence);
  const symlinkFenceStore = await fs.readFile(verifierStore, "utf8");
  const symlinkFenceResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", rotatedVerifiers[1].source.tokenId]);
  assert.notEqual(symlinkFenceResult.code, 0); assert.equal((await fs.lstat(verifierFence)).isSymbolicLink(), true); assert.equal(await fs.readFile(unsafeFenceTarget, "utf8"), "unchanged"); assert.equal(await fs.readFile(verifierStore, "utf8"), symlinkFenceStore);
  await fs.unlink(verifierFence);
  const permissiveFenceOwner = fenceOwner(process.pid);
  await fs.writeFile(verifierFence, `${JSON.stringify(permissiveFenceOwner)}\n`, { mode: 0o644 }); await fs.chmod(verifierFence, 0o644);
  const permissiveFenceStore = await fs.readFile(verifierStore, "utf8");
  const permissiveFenceResult = await runAuthorityAdmin(sharedHome, ["revoke", "--token-id", rotatedVerifiers[1].source.tokenId]);
  assert.notEqual(permissiveFenceResult.code, 0); assert.equal((await fs.lstat(verifierFence)).mode & 0o777, 0o644); assert.equal(await fs.readFile(verifierStore, "utf8"), permissiveFenceStore);
  await fs.unlink(verifierFence);

  const timingPrincipals = [authorityPrincipal(890), authorityPrincipal(891), authorityPrincipal(892)];
  const timingCredentials = timingPrincipals.map((principal) => authorityToken(principal));
  const timingStore = { schemaVersion: 1, generation: 1, verifiers: timingPrincipals.map((principal) => authorityVerifierRecord(principal, "permit:mutate")) };
  const measureBearerWork = (tokenId, secret) => {
    let candidateChecks = 0;
    const comparisons = [];
    const measuredStore = {
      ...timingStore,
      verifiers: new Proxy([...timingStore.verifiers], {
        get(target, property, receiver) {
          if (property === Symbol.iterator) return function* iterateVerifiers() { for (const candidate of target) { candidateChecks++; yield candidate; } };
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    const timingSafeEqual = crypto.timingSafeEqual;
    crypto.timingSafeEqual = (left, right) => { comparisons.push([left.length, right.length]); return timingSafeEqual(left, right); };
    try {
      const value = authenticateAuthorityBearer(`Bearer ${tokenId}.${secret.toString("base64url")}`, measuredStore);
      return { candidateChecks, comparisons, value };
    } catch (error) {
      return { candidateChecks, comparisons, error };
    } finally {
      crypto.timingSafeEqual = timingSafeEqual;
    }
  };
  const timingUnknownSecret = crypto.randomBytes(32);
  const unknownBearerWork = measureBearerWork("unknown-timing-id", timingUnknownSecret);
  const firstBearerWork = measureBearerWork(timingCredentials[0].tokenId, timingCredentials[0].secret);
  const lastBearerWork = measureBearerWork(timingCredentials.at(-1).tokenId, timingCredentials.at(-1).secret);
  assert.equal(unknownBearerWork.error.code, "unauthenticated"); assert.equal(firstBearerWork.value.tokenId, timingCredentials[0].tokenId); assert.equal(lastBearerWork.value.tokenId, timingCredentials.at(-1).tokenId);
  assert.deepEqual([unknownBearerWork.candidateChecks, firstBearerWork.candidateChecks, lastBearerWork.candidateChecks], Array(3).fill(timingStore.verifiers.length * 3));
  for (const work of [unknownBearerWork, firstBearerWork, lastBearerWork]) assert.deepEqual(work.comparisons, [[32, 32]]);

  const revocationFirstMarker = path.join(sharedHome, "revocation-first-fence");
  const revocationFirstGate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_VERIFIER_FENCE_MARKER: revocationFirstMarker, CLAUDE_PERMIT_GATE_TEST_VERIFIER_FENCE_DELAY_MS: "500" });
  const revocationFirstState = await fs.readFile(revocationFirstGate.statePath, "utf8");
  const revocationFirstMutation = request(revocationFirstGate.port, "POST", "/v1/tickets", ticketCreate(revocationFirstGate.principal, { session: authorityUuid(893), request: authorityUuid(894), now: Date.now() }), authorityHeaders(revocationFirstGate.principal));
  await eventually(async () => (await fs.readFile(revocationFirstMarker, "utf8")) === "ready", "mutation did not pause before the verifier fence");
  const revocationFirstResult = await runAuthorityAdmin(revocationFirstGate.home, ["revoke", "--token-id", authorityToken(revocationFirstGate.principal).tokenId]);
  const revocationFirstResponse = await revocationFirstMutation;
  assert.deepEqual({ code: revocationFirstResult.code, signal: revocationFirstResult.signal }, { code: 0, signal: null });
  assert.equal(revocationFirstResponse.status, 401); assert.equal(revocationFirstResponse.body.error.code, "unauthenticated"); assert.equal(await fs.readFile(revocationFirstGate.statePath, "utf8"), revocationFirstState);

  const mutationFirstMarker = path.join(sharedHome, "mutation-first-write");
  const mutationFirstGate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_DELAY_MS: "500", CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_MARKER: mutationFirstMarker });
  const mutationFirstMutation = request(mutationFirstGate.port, "POST", "/v1/tickets", ticketCreate(mutationFirstGate.principal, { session: authorityUuid(895), request: authorityUuid(896), now: Date.now() }), authorityHeaders(mutationFirstGate.principal));
  await eventually(async () => (await fs.readFile(mutationFirstMarker, "utf8")) === "1", "mutation did not reach the durable lane write");
  let mutationFirstRevocationSettled = false;
  const mutationFirstRevocation = runAuthorityAdmin(mutationFirstGate.home, ["revoke", "--token-id", authorityToken(mutationFirstGate.principal).tokenId]).then((result) => { mutationFirstRevocationSettled = true; return result; });
  await delay(100);
  assert.equal(mutationFirstRevocationSettled, false);
  const mutationFirstResponse = await mutationFirstMutation;
  const mutationFirstState = JSON.parse(await fs.readFile(mutationFirstGate.statePath, "utf8"));
  const mutationFirstResult = await mutationFirstRevocation;
  assert.equal(mutationFirstResponse.status, 201); assert(mutationFirstState.tickets[mutationFirstResponse.body.ticketId]); assert.deepEqual({ code: mutationFirstResult.code, signal: mutationFirstResult.signal }, { code: 0, signal: null });
  const mutationFirstStore = JSON.parse(await fs.readFile(mutationFirstGate.verifierStore, "utf8"));
  assert(mutationFirstState.verifierGeneration < mutationFirstStore.generation);

  const expiredToken = crypto.randomBytes(32);
  const futureToken = crypto.randomBytes(32);
  const expiryNow = Date.now();
  for (const [installation, tokenId, secret, expiresAt, status] of [
    [814, "future-read", futureToken, expiryNow + 3_600_000, 200],
    [813, "expired-read", expiredToken, expiryNow - 1_000, 401],
  ]) {
    const enrollment = await runAuthorityAdmin(sharedHome, ["enroll", "--installation-id", authorityUuid(installation), "--scope", "snapshot:read", "--lanes", providers.join(","), "--token-id", tokenId, "--keychain-service", "test.authority", "--keychain-account", `${tokenId}.account`, "--issued-at-epoch-ms", String(expiryNow - 2_000), "--expires-at-epoch-ms", String(expiresAt)], secret);
    assert.equal(enrollment.code, 0, `could not enroll ${tokenId}`);
    const snapshot = await request(sharedPorts[1], "GET", "/v1/snapshot", undefined, { authorization: bearer(tokenId, secret) });
    assert.equal(snapshot.status, status);
    if (status === 401) assert.equal(snapshot.body.error.code, "unauthenticated");
  }

  const missingStatePort = await unusedPort();
  const missingStateDirectory = path.join(sharedHome, "missing-daemon-state");
  const missingStateDaemon = spawn(process.execPath, [daemonPath], {
    env: {
      ...authorityAdminEnvironment(sharedHome),
      CLAUDE_PERMIT_GATE_DAEMON_MODE: "authority",
      CLAUDE_PERMIT_GATE_AUTHORITY_BOOTSTRAP: "1",
      CLAUDE_PERMIT_GATE_AUTHORITY_STATE_DIR: missingStateDirectory,
      CLAUDE_PERMIT_GATE_ACCOUNT_BINDING_ID: laneBindings.get("anthropic-a"),
      CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a",
      CLAUDE_PERMIT_GATE_PORT: String(missingStatePort),
    },
    stdio: "ignore",
  });
  t.after(() => stopChild(missingStateDaemon));
  await eventually(async () => (await request(missingStatePort, "GET", "/v1/health", undefined, { authorization: bearer("permit-two", tokenTwo) })).status === 503, "missing state daemon did not fail closed");
  await assert.rejects(fs.access(path.join(missingStateDirectory, `lane-${missingStatePort}.json`)), { code: "ENOENT" });
  await stopChild(missingStateDaemon);

  const adminPort = await unusedPort();
  const adminStateDirectory = path.join(sharedHome, "admin-state");
  const adminBootstrap = await runAuthorityAdmin(sharedHome, ["bootstrap", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory]);
  assert.equal(adminBootstrap.code, 0);
  const adminStatePath = path.join(adminStateDirectory, `lane-${adminPort}.json`);
  const adminGeneration = JSON.parse(await fs.readFile(verifierStore, "utf8")).generation;
  const adminClock = { now: Date.now() };
  const adminConfiguration = { statePath: adminStatePath, provider: "anthropic-a", port: adminPort, timing: AUTHORITY_TIMING, minimumConcurrency: 1, maximumConcurrency: 1, currentConcurrency: 1, verifierGeneration: adminGeneration, allowTestPort: true, clock: () => adminClock.now, bootstrap: false };
  const offlineAuthority = openAuthorityState(adminConfiguration);
  const offlinePrincipal = { installationId: installationTwo, accountBindingId: laneBindings.get("anthropic-a"), providers: ["anthropic-a"] };
  const offlineTicket = await offlineAuthority.createTicket(offlinePrincipal, ticketCreate(offlinePrincipal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: adminClock.now }));
  const occupiedListener = net.createServer();
  await new Promise((resolve, reject) => { occupiedListener.once("error", reject); occupiedListener.listen(adminPort, "127.0.0.1", resolve); });
  const blockedDrain = await runAuthorityAdmin(sharedHome, ["drain", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory]);
  assert.notEqual(blockedDrain.code, 0); await new Promise((resolve) => occupiedListener.close(resolve));
  const drained = await runAuthorityAdmin(sharedHome, ["drain", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory]);
  assert.equal(drained.code, 0);
  const drainedState = JSON.parse(await fs.readFile(adminStatePath, "utf8"));
  assert.equal(drainedState.lifecycleState, "draining"); assert.equal(drainedState.tickets[offlineTicket.ticket.ticketId].terminalReason, "authority_draining");
  const resumed = await runAuthorityAdmin(sharedHome, ["resume", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory]);
  assert.equal(resumed.code, 0); assert.equal(JSON.parse(await fs.readFile(adminStatePath, "utf8")).lifecycleState, "ready");
  const uncertainAuthority = openAuthorityState(adminConfiguration);
  const uncertainTicket = await uncertainAuthority.createTicket(offlinePrincipal, ticketCreate(offlinePrincipal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: adminClock.now }));
  const uncertainClaim = await uncertainAuthority.mutateTicket(offlinePrincipal, uncertainTicket.ticket.ticketId, "claim", ticketMutation(offlinePrincipal, { operation: crypto.randomUUID(), revision: uncertainTicket.ticket.revision }));
  adminClock.now = uncertainClaim.ticket.lease.serverDeadlineEpochMs + 1;
  await uncertainAuthority.reconcile();
  assert.equal(uncertainAuthority.getTicket(offlinePrincipal, uncertainTicket.ticket.ticketId).state, "uncertain");
  const backupPath = path.join(sharedHome, "admin-state-backup.json");
  const missingApproval = await runAuthorityAdmin(sharedHome, ["reconcile", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory, "--ticket-id", uncertainTicket.ticket.ticketId, "--backup-path", backupPath]);
  assert.notEqual(missingApproval.code, 0);
  const reconciled = await runAuthorityAdmin(sharedHome, ["reconcile", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory, "--ticket-id", uncertainTicket.ticket.ticketId, "--backup-path", backupPath, "--approve-uncertain-reconciliation"]);
  assert.equal(reconciled.code, 0);
  const reconciledState = JSON.parse(await fs.readFile(adminStatePath, "utf8"));
  assert.equal(reconciledState.tickets[uncertainTicket.ticket.ticketId].state, "released"); assert.equal(reconciledState.tickets[uncertainTicket.ticket.ticketId].terminalReason, "operator_reconciled"); assert.equal((await fs.stat(backupPath)).mode & 0o777, 0o600);
  // The lane ceiling is persisted, so configuration alone cannot raise it after bootstrap. Only the
  // offline capacity command can, and it must refuse to cut capacity below what is already leased.
  const capacityBackup = path.join(sharedHome, "admin-capacity-backup.json");
  const raised = await runAuthorityAdmin(sharedHome, ["capacity", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory, "--maximum-concurrency", "4", "--backup-path", capacityBackup]);
  assert.equal(raised.code, 0);
  const raisedScheduler = JSON.parse(await fs.readFile(adminStatePath, "utf8")).scheduler;
  assert.equal(raisedScheduler.maximumConcurrency, 4); assert.equal(raisedScheduler.minimumConcurrency, 1);
  // Raising the ceiling alone leaves the live concurrency where the scheduler had it; the additive
  // increase path climbs into the new headroom rather than jumping there.
  const priorCurrent = raisedScheduler.currentConcurrency;
  assert.equal(priorCurrent, 2);
  const capacityAuthority = openAuthorityState({ ...adminConfiguration, maximumConcurrency: 4, currentConcurrency: priorCurrent });
  for (let held = 0; held < priorCurrent; held += 1) {
    const leased = await capacityAuthority.createTicket(offlinePrincipal, ticketCreate(offlinePrincipal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: adminClock.now }));
    await capacityAuthority.mutateTicket(offlinePrincipal, leased.ticket.ticketId, "claim", ticketMutation(offlinePrincipal, { operation: crypto.randomUUID(), revision: leased.ticket.revision }));
  }
  const belowCommitted = await runAuthorityAdmin(sharedHome, ["capacity", "--provider", "anthropic-a", "--port", String(adminPort), "--state-dir", adminStateDirectory, "--maximum-concurrency", "1", "--current-concurrency", "1", "--backup-path", path.join(sharedHome, "admin-capacity-reject.json")]);
  assert.notEqual(belowCommitted.code, 0);
  assert.equal(JSON.parse(await fs.readFile(adminStatePath, "utf8")).scheduler.maximumConcurrency, 4, "a reduction below committed capacity must not apply");

  const persistedText = `${await fs.readFile(verifierStore, "utf8")}\n${await fs.readFile(adminStatePath, "utf8")}\n${await fs.readFile(backupPath, "utf8")}`;
  const persistedSecrets = [tokenOne, tokenRead, tokenPublish, tokenTwo, tokenNarrow, tokenRotated, expiredToken, futureToken, ...concurrentVerifiers.map(({ secret }) => secret), ...rotatedVerifiers.map(({ secret }) => secret)];
  for (const secret of persistedSecrets) assert.equal(persistedText.includes(secret.toString("base64url")), false);
  for (const secret of [...persistedSecrets, timingUnknownSecret, ...timingCredentials.map(({ secret }) => secret)]) secret.fill(0);
});

test("authority quarantines missed renewals and restores only an acknowledged matching lease", async (t) => {
  const gate = await durableAuthority(t);
  const firstPrincipal = authorityPrincipal(2); const secondPrincipal = authorityPrincipal(3);
  const first = await gate.authority.createTicket(firstPrincipal, ticketCreate(firstPrincipal, { session: authorityUuid(202), request: authorityUuid(302), now: gate.time.now }));
  const claimed = await gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "claim", ticketMutation(firstPrincipal, { operation: authorityUuid(403), revision: first.ticket.revision }));
  const waiting = await gate.authority.createTicket(secondPrincipal, ticketCreate(secondPrincipal, { session: authorityUuid(203), request: authorityUuid(303), now: gate.time.now }));
  assert.equal(waiting.ticket.state, "queued");
  gate.time.now += AUTHORITY_TIMING.renewDeadlineMs + 1;
  await gate.authority.reconcile();
  const uncertain = gate.authority.getTicket(firstPrincipal, first.ticket.ticketId);
  assert.equal(uncertain.state, "uncertain"); assert.equal(gate.authority.health({ instanceId: authorityUuid(500), buildId: "test" }).uncertain, 1);
  await assert.rejects(() => gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "cancel", ticketMutation(firstPrincipal, { operation: authorityUuid(404), revision: uncertain.revision })), (error) => error instanceof AuthorityError && error.code === "invalid_transition");
  const renewed = await gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "renew", ticketMutation(firstPrincipal, { operation: authorityUuid(405), revision: uncertain.revision, lease: claimed.ticket.lease }));
  assert.equal(renewed.ticket.state, "active"); assert.equal(renewed.ticket.lease.renewSequence, 1);
  gate.time.now += AUTHORITY_TIMING.renewDeadlineMs + 1;
  await gate.authority.reconcile();
  assert.equal(gate.authority.getTicket(firstPrincipal, first.ticket.ticketId).state, "uncertain"); assert.equal(gate.authority.getTicket(secondPrincipal, waiting.ticket.ticketId).state, "queued");

  // A client that keeps renewing stays alive indefinitely, so only a lease silent for a further
  // renew deadline past its own deadline is reclaimed. Reclaiming must return the slot to the
  // waiting ticket rather than stranding capacity until an operator intervenes.
  gate.time.now += AUTHORITY_TIMING.renewDeadlineMs;
  await gate.authority.reconcile();
  const reclaimed = gate.authority.getTicket(firstPrincipal, first.ticket.ticketId);
  assert.equal(reclaimed.state, "released"); assert.equal(reclaimed.terminalReason, "operator_reconciled"); assert.equal(reclaimed.lease, null);
  const afterReclaim = gate.authority.health({ instanceId: authorityUuid(502), buildId: "test" });
  assert.equal(afterReclaim.uncertain, 0);
  assert.equal(gate.authority.getTicket(secondPrincipal, waiting.ticket.ticketId).state, "offered");
});

test("a fence liveness peer that disconnects mid-write cannot terminate the lane", async (t) => {
  // A lane holds its liveness endpoint open for the whole verifier commit. Before the socket
  // carried an error listener, a peer that hung up before the birth proof flushed raised an
  // unhandled EPIPE that killed the daemon, orphaning every live lease into uncertain quarantine.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-fence-liveness-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const verifierStore = path.join(home, "verifiers-v1.json");
  const fencePath = authorityVerifierFencePath(verifierStore);
  // The unguarded failure kills the process rather than rejecting, so the fence holder runs in a
  // child: a crash shows up as a non-zero exit instead of hanging this suite on an unreleased fence.
  const script = path.join(home, "hammer-fence-liveness.mjs");
  await fs.writeFile(script, `
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { authorityVerifierFencePath, withAuthorityVerifierFence } from ${JSON.stringify(path.join(root, "authority-state.mjs"))};
const store = process.argv[2];
const fencePath = authorityVerifierFencePath(store);
const storeId = crypto.createHash("sha256").update(path.resolve(fencePath)).digest("base64url").slice(0, 16);
const held = await withAuthorityVerifierFence(store, async () => {
  const owner = JSON.parse(await fs.readFile(fencePath, "utf8"));
  const endpoint = path.join("/tmp", ".cpf-" + process.getuid(), storeId + "-" + owner.livenessId);
  // Hanging up while the accept queue is backed up races the server's write of the birth proof.
  // Some of those writes land on a closed peer and fail with EPIPE, the condition that crashed a
  // lane. Sequential connections almost never lose the race, so the peers arrive in bursts.
  for (let round = 0; round < 20; round += 1) {
    await Promise.all(Array.from({ length: 200 }, () => new Promise((resolve) => {
      const socket = net.createConnection({ path: endpoint });
      socket.on("error", () => resolve());
      setImmediate(() => { socket.destroy(); resolve(); });
    })));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  return "fence held";
});
if (held !== "fence held") process.exit(3);
// The endpoint must still be usable for a later commit.
const again = await withAuthorityVerifierFence(store, async () => "reacquired");
process.exit(again === "reacquired" ? 0 : 4);
`);
  const hammer = spawn(process.execPath, [script, verifierStore], { env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
  let hammerStderr = ""; hammer.stderr.on("data", (chunk) => { hammerStderr += chunk; });
  const outcome = await Promise.race([
    new Promise((resolve) => hammer.once("exit", (code, signal) => resolve({ code, signal }))),
    delay(20_000).then(() => ({ code: null, signal: "timeout" })),
  ]);
  if (hammer.exitCode === null) hammer.kill("SIGKILL");
  assert.deepEqual(outcome, { code: 0, signal: null }, `a reset liveness peer must not terminate the fence holder: ${hammerStderr}`);
});

test("a degraded lane exits so its supervisor restarts it instead of refusing every request", async (t) => {
  // A degraded AuthorityState refuses work for the rest of the process lifetime. Left running, the
  // lane answers 503 forever and every client on it waits; exiting hands recovery to launchd.
  const gate = await authorityDaemon(t);
  const headers = authorityHeaders(gate.principal);
  assert.equal((await request(gate.port, "GET", "/v1/health", undefined, headers)).status, 200);
  // Rewriting the state out from under the owner breaks the ownership fence on the next commit.
  const stored = JSON.parse(await fs.readFile(gate.statePath, "utf8"));
  stored.ownerNonce = crypto.randomUUID();
  await fs.writeFile(gate.statePath, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
  // The fence is only checked on a commit, so the lane needs one mutation to notice.
  const rejected = await request(gate.port, "POST", "/v1/tickets", ticketCreate(gate.principal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: Date.now() }), headers);
  assert.equal(rejected.status, 503);
  const exited = await Promise.race([
    new Promise((resolve) => gate.child.once("exit", (code) => resolve(code))),
    delay(30_000).then(() => "timeout"),
  ]);
  assert.notEqual(exited, "timeout", "a degraded lane must not keep running");
  assert.notEqual(exited, 0, "the exit must be non-zero so KeepAlive restarts the lane");
});

test("a lane holds an await call open, answers it with the claimed lease, and releases open calls on shutdown", async (t) => {
  const gate = await authorityDaemon(t);
  const headers = authorityHeaders(gate.principal);
  const health = await request(gate.port, "GET", "/v1/health", undefined, headers);
  assert.ok(health.body.capabilities.includes("ticket-await"));
  const createFor = () => ticketCreate(gate.principal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: Date.now() });
  const holder = await request(gate.port, "POST", "/v1/tickets", createFor(), { ...headers, "x-permit-claim-on-offer": "1" });
  assert.equal(holder.status, 201); assert.equal(holder.body.state, "active");
  const waiter = await request(gate.port, "POST", "/v1/tickets", createFor(), headers);
  assert.equal(waiter.body.state, "queued");
  const awaitBody = (ticket, waitMs) => ({ schemaVersion: 1, installationId: gate.principal.installationId, provider: "anthropic-a", accountBindingId: gate.principal.accountBindingId, afterRevision: ticket.revision, waitMs, claim: true });
  const started = Date.now();
  const held = request(gate.port, "POST", `/v1/tickets/${waiter.body.ticketId}/await`, awaitBody(waiter.body, 4_000), headers);
  await delay(300);
  const completed = await request(gate.port, "POST", `/v1/tickets/${holder.body.ticketId}/complete`, ticketMutation(gate.principal, { operation: crypto.randomUUID(), revision: holder.body.revision, lease: holder.body.lease, outcome: "released" }), headers);
  assert.equal(completed.status, 200);
  const answered = await held;
  assert.equal(answered.status, 200); assert.equal(answered.body.state, "active"); assert.ok(Date.now() - started < 3_000);
  // A shutdown answers an open await call at once instead of waiting out its window.
  const third = await request(gate.port, "POST", "/v1/tickets", createFor(), headers);
  const open = new Promise((resolve) => {
    const payload = JSON.stringify(awaitBody(third.body, 25_000));
    const req = http.request({ host: "127.0.0.1", port: gate.port, method: "POST", path: `/v1/tickets/${third.body.ticketId}/await`, headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => { let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text || "{}") })); });
    req.on("error", (error) => resolve({ error })); req.end(payload);
  });
  await delay(300);
  const stopping = Date.now();
  const exited = new Promise((resolve) => gate.child.once("exit", (code) => resolve(code)));
  gate.child.kill("SIGTERM");
  const reply = await open;
  assert.equal(reply.status, 200); assert.equal(reply.body.state, "queued");
  assert.equal(await Promise.race([exited, delay(8_000).then(() => "timeout")]), 0);
  assert.ok(Date.now() - stopping < 5_000);
});

test("a lane that waits too long for the shared verifier fence refuses one request and stays up", async (t) => {
  // Every lane on the host commits under one verifier fence. A neighbor that holds it through a
  // slow commit made the waiting lane degrade and exit, quarantining every live lease on it.
  const gate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_VERIFIER_FENCE_TIMEOUT_MS: "200" });
  const headers = authorityHeaders(gate.principal);
  let refused;
  await withAuthorityVerifierFence(gate.verifierStore, async () => {
    refused = await request(gate.port, "POST", "/v1/tickets", ticketCreate(gate.principal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: Date.now() }), headers);
  });
  assert.equal(refused.status, 503); assert.equal(refused.body.error.retryable, true);
  await delay(500);
  assert.equal(gate.child.exitCode, null, "a busy fence must not terminate the lane");
  const health = await request(gate.port, "GET", "/v1/health", undefined, headers);
  assert.equal(health.status, 200); assert.equal(health.body.status, "ready");
  const created = await request(gate.port, "POST", "/v1/tickets", ticketCreate(gate.principal, { session: crypto.randomUUID(), request: crypto.randomUUID(), now: Date.now() }), headers);
  assert.equal(created.status, 201);
});

test("authority applies throttle completion exactly once before releasing capacity", async (t) => {
  const gate = await durableAuthority(t, { maximumConcurrency: 2, currentConcurrency: 2 });
  const firstPrincipal = authorityPrincipal(4); const secondPrincipal = authorityPrincipal(5);
  const first = await gate.authority.createTicket(firstPrincipal, ticketCreate(firstPrincipal, { session: authorityUuid(204), request: authorityUuid(304), now: gate.time.now }));
  const firstClaim = await gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "claim", ticketMutation(firstPrincipal, { operation: authorityUuid(406), revision: first.ticket.revision }));
  const second = await gate.authority.createTicket(secondPrincipal, ticketCreate(secondPrincipal, { session: authorityUuid(205), request: authorityUuid(305), now: gate.time.now }));
  const secondClaim = await gate.authority.mutateTicket(secondPrincipal, second.ticket.ticketId, "claim", ticketMutation(secondPrincipal, { operation: authorityUuid(407), revision: second.ticket.revision }));
  const completeRequest = ticketMutation(firstPrincipal, { operation: authorityUuid(408), revision: firstClaim.ticket.revision, lease: firstClaim.ticket.lease, outcome: "throttled", reason: "assistant_rate_limit", cooldownMs: 20_000 });
  const completed = await gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "complete", completeRequest);
  const replay = await gate.authority.mutateTicket(firstPrincipal, first.ticket.ticketId, "complete", completeRequest);
  const healthState = gate.authority.health({ instanceId: authorityUuid(501), buildId: "test" });
  assert.equal(completed.ticket.state, "throttled"); assert.equal(replay.replayed, true); assert.deepEqual(replay.ticket, completed.ticket); assert.equal(healthState.active, 1); assert.equal(healthState.currentConcurrency, 1); assert(healthState.cooldownUntilEpochMs > gate.time.now);
  await gate.authority.mutateTicket(secondPrincipal, second.ticket.ticketId, "complete", ticketMutation(secondPrincipal, { operation: authorityUuid(409), revision: secondClaim.ticket.revision, lease: secondClaim.ticket.lease, outcome: "released" }));
  assert.equal(gate.authority.health({ instanceId: authorityUuid(501), buildId: "test" }).active, 0);
});

test("authority restores throttled concurrency after the post-throttle quiet period", async (t) => {
  const gate = await durableAuthority(t, { maximumConcurrency: 2, currentConcurrency: 2 });
  const principal = authorityPrincipal(24);
  const created = await gate.authority.createTicket(principal, ticketCreate(principal, { session: authorityUuid(224), request: authorityUuid(324), now: gate.time.now }));
  const claimed = await gate.authority.mutateTicket(principal, created.ticket.ticketId, "claim", ticketMutation(principal, { operation: authorityUuid(424), revision: created.ticket.revision }));
  await gate.authority.mutateTicket(principal, created.ticket.ticketId, "complete", ticketMutation(principal, { operation: authorityUuid(425), revision: claimed.ticket.revision, lease: claimed.ticket.lease, outcome: "throttled", reason: "assistant_rate_limit", cooldownMs: 1_000 }));
  assert.equal(gate.authority.health({ instanceId: authorityUuid(524), buildId: "test" }).currentConcurrency, 1);

  // The cooldown is shorter than one renew interval, so the sweep that clears it cannot yet restore
  // capacity. A later sweep must, or the lane stays stuck at the throttled concurrency forever.
  gate.time.now += 1_500;
  await gate.authority.reconcile();
  assert.equal(gate.authority.health({ instanceId: authorityUuid(525), buildId: "test" }).currentConcurrency, 1);

  gate.time.now += AUTHORITY_TIMING.renewIntervalMs;
  await gate.authority.reconcile();
  assert.equal(gate.authority.health({ instanceId: authorityUuid(526), buildId: "test" }).currentConcurrency, 2);
});

test("authority persists nested machine and session fairness across restart", async (t) => {
  const gate = await durableAuthority(t);
  const firstPrincipal = authorityPrincipal(6); const secondPrincipal = authorityPrincipal(7);
  const holder = await gate.authority.createTicket(firstPrincipal, ticketCreate(firstPrincipal, { session: authorityUuid(206), request: authorityUuid(306), now: gate.time.now }));
  const holderClaim = await gate.authority.mutateTicket(firstPrincipal, holder.ticket.ticketId, "claim", ticketMutation(firstPrincipal, { operation: authorityUuid(410), revision: holder.ticket.revision }));
  const firstSession = await gate.authority.createTicket(firstPrincipal, ticketCreate(firstPrincipal, { session: authorityUuid(207), request: authorityUuid(307), now: gate.time.now }));
  const secondMachine = await gate.authority.createTicket(secondPrincipal, ticketCreate(secondPrincipal, { session: authorityUuid(208), request: authorityUuid(308), now: gate.time.now }));
  const secondSession = await gate.authority.createTicket(firstPrincipal, ticketCreate(firstPrincipal, { session: authorityUuid(209), request: authorityUuid(309), now: gate.time.now }));
  const beforeRestartTerm = gate.authority.laneTerm;
  gate.restart();
  assert.equal(gate.authority.laneTerm, beforeRestartTerm + 1);
  await gate.authority.mutateTicket(firstPrincipal, holder.ticket.ticketId, "complete", ticketMutation(firstPrincipal, { operation: authorityUuid(411), revision: holderClaim.ticket.revision, lease: holderClaim.ticket.lease, outcome: "released" }));
  const firstOffered = gate.authority.getTicket(firstPrincipal, firstSession.ticket.ticketId);
  assert.equal(firstOffered.state, "offered");
  const firstClaim = await gate.authority.mutateTicket(firstPrincipal, firstOffered.ticketId, "claim", ticketMutation(firstPrincipal, { operation: authorityUuid(412), revision: firstOffered.revision }));
  await gate.authority.mutateTicket(firstPrincipal, firstOffered.ticketId, "complete", ticketMutation(firstPrincipal, { operation: authorityUuid(413), revision: firstClaim.ticket.revision, lease: firstClaim.ticket.lease, outcome: "released" }));
  const machineTurn = gate.authority.getTicket(secondPrincipal, secondMachine.ticket.ticketId);
  assert.equal(machineTurn.state, "offered");
  const machineClaim = await gate.authority.mutateTicket(secondPrincipal, machineTurn.ticketId, "claim", ticketMutation(secondPrincipal, { operation: authorityUuid(414), revision: machineTurn.revision }));
  await gate.authority.mutateTicket(secondPrincipal, machineTurn.ticketId, "complete", ticketMutation(secondPrincipal, { operation: authorityUuid(415), revision: machineClaim.ticket.revision, lease: machineClaim.ticket.lease, outcome: "released" }));
  assert.equal(gate.authority.getTicket(firstPrincipal, secondSession.ticket.ticketId).state, "offered");

  const machineGate = await durableAuthority(t);
  const machineB = authorityPrincipal(20); const machineC = authorityPrincipal(21); const machineD = authorityPrincipal(22); const machineE = authorityPrincipal(23);
  const machineHolder = await machineGate.authority.createTicket(machineB, ticketCreate(machineB, { session: authorityUuid(220), request: authorityUuid(320), now: machineGate.time.now }));
  const machineHolderClaim = await machineGate.authority.mutateTicket(machineB, machineHolder.ticket.ticketId, "claim", ticketMutation(machineB, { operation: authorityUuid(420), revision: machineHolder.ticket.revision }));
  const machineFirst = await machineGate.authority.createTicket(machineB, ticketCreate(machineB, { session: authorityUuid(221), request: authorityUuid(321), now: machineGate.time.now }));
  const machineRemoved = await machineGate.authority.createTicket(machineC, ticketCreate(machineC, { session: authorityUuid(222), request: authorityUuid(322), now: machineGate.time.now }));
  const machineSuccessor = await machineGate.authority.createTicket(machineD, ticketCreate(machineD, { session: authorityUuid(223), request: authorityUuid(323), now: machineGate.time.now }));
  await machineGate.authority.mutateTicket(machineB, machineHolder.ticket.ticketId, "complete", ticketMutation(machineB, { operation: authorityUuid(421), revision: machineHolderClaim.ticket.revision, lease: machineHolderClaim.ticket.lease, outcome: "released" }));
  const machineFirstOffered = machineGate.authority.getTicket(machineB, machineFirst.ticket.ticketId);
  const machineFirstClaim = await machineGate.authority.mutateTicket(machineB, machineFirst.ticket.ticketId, "claim", ticketMutation(machineB, { operation: authorityUuid(422), revision: machineFirstOffered.revision }));
  const machineEarlier = await machineGate.authority.createTicket(machineB, ticketCreate(machineB, { session: authorityUuid(224), request: authorityUuid(324), now: machineGate.time.now }));
  await machineGate.authority.mutateTicket(machineC, machineRemoved.ticket.ticketId, "cancel", ticketMutation(machineC, { operation: authorityUuid(423), revision: machineRemoved.ticket.revision }));
  await machineGate.authority.createTicket(machineE, ticketCreate(machineE, { session: authorityUuid(225), request: authorityUuid(325), now: machineGate.time.now }));
  machineGate.restart();
  await machineGate.authority.mutateTicket(machineB, machineFirst.ticket.ticketId, "complete", ticketMutation(machineB, { operation: authorityUuid(424), revision: machineFirstClaim.ticket.revision, lease: machineFirstClaim.ticket.lease, outcome: "released" }));
  assert.equal(machineGate.authority.getTicket(machineD, machineSuccessor.ticket.ticketId).state, "offered");
  assert.equal(machineGate.authority.getTicket(machineB, machineEarlier.ticket.ticketId).state, "queued");

  const sessionGate = await durableAuthority(t);
  const sessionPrincipal = authorityPrincipal(24);
  const firstSessionId = authorityUuid(226); const removedSessionId = authorityUuid(227); const successorSessionId = authorityUuid(228);
  const sessionHolder = await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: firstSessionId, request: authorityUuid(326), now: sessionGate.time.now }));
  const sessionHolderClaim = await sessionGate.authority.mutateTicket(sessionPrincipal, sessionHolder.ticket.ticketId, "claim", ticketMutation(sessionPrincipal, { operation: authorityUuid(425), revision: sessionHolder.ticket.revision }));
  const sessionFirst = await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: firstSessionId, request: authorityUuid(327), now: sessionGate.time.now }));
  const sessionRemoved = await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: removedSessionId, request: authorityUuid(328), now: sessionGate.time.now }));
  const sessionSuccessor = await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: successorSessionId, request: authorityUuid(329), now: sessionGate.time.now }));
  await sessionGate.authority.mutateTicket(sessionPrincipal, sessionHolder.ticket.ticketId, "complete", ticketMutation(sessionPrincipal, { operation: authorityUuid(426), revision: sessionHolderClaim.ticket.revision, lease: sessionHolderClaim.ticket.lease, outcome: "released" }));
  const sessionFirstOffered = sessionGate.authority.getTicket(sessionPrincipal, sessionFirst.ticket.ticketId);
  const sessionFirstClaim = await sessionGate.authority.mutateTicket(sessionPrincipal, sessionFirst.ticket.ticketId, "claim", ticketMutation(sessionPrincipal, { operation: authorityUuid(427), revision: sessionFirstOffered.revision }));
  const sessionEarlier = await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: firstSessionId, request: authorityUuid(330), now: sessionGate.time.now }));
  await sessionGate.authority.mutateTicket(sessionPrincipal, sessionRemoved.ticket.ticketId, "cancel", ticketMutation(sessionPrincipal, { operation: authorityUuid(428), revision: sessionRemoved.ticket.revision }));
  await sessionGate.authority.createTicket(sessionPrincipal, ticketCreate(sessionPrincipal, { session: authorityUuid(229), request: authorityUuid(331), now: sessionGate.time.now }));
  sessionGate.restart();
  await sessionGate.authority.mutateTicket(sessionPrincipal, sessionFirst.ticket.ticketId, "complete", ticketMutation(sessionPrincipal, { operation: authorityUuid(429), revision: sessionFirstClaim.ticket.revision, lease: sessionFirstClaim.ticket.lease, outcome: "released" }));
  assert.equal(sessionGate.authority.getTicket(sessionPrincipal, sessionSuccessor.ticket.ticketId).state, "offered");
  assert.equal(sessionGate.authority.getTicket(sessionPrincipal, sessionEarlier.ticket.ticketId).state, "queued");

  const compactionGate = await durableAuthority(t);
  const compactionA = authorityPrincipal(30); const compactionB = authorityPrincipal(31); const compactionC = authorityPrincipal(32); const compactionD = authorityPrincipal(33);
  const compactionHolder = await compactionGate.authority.createTicket(compactionA, ticketCreate(compactionA, { session: authorityUuid(240), request: authorityUuid(340), now: compactionGate.time.now }));
  const compactionHolderClaim = await compactionGate.authority.mutateTicket(compactionA, compactionHolder.ticket.ticketId, "claim", ticketMutation(compactionA, { operation: authorityUuid(440), revision: compactionHolder.ticket.revision }));
  const compactionFirst = await compactionGate.authority.createTicket(compactionA, ticketCreate(compactionA, { session: authorityUuid(241), request: authorityUuid(341), now: compactionGate.time.now }));
  const compactedMachine = await compactionGate.authority.createTicket(compactionB, ticketCreate(compactionB, { session: authorityUuid(242), request: authorityUuid(342), now: compactionGate.time.now }));
  const compactionSuccessor = await compactionGate.authority.createTicket(compactionC, ticketCreate(compactionC, { session: authorityUuid(243), request: authorityUuid(343), now: compactionGate.time.now }));
  await compactionGate.authority.mutateTicket(compactionA, compactionHolder.ticket.ticketId, "complete", ticketMutation(compactionA, { operation: authorityUuid(441), revision: compactionHolderClaim.ticket.revision, lease: compactionHolderClaim.ticket.lease, outcome: "released" }));
  const compactionFirstOffered = compactionGate.authority.getTicket(compactionA, compactionFirst.ticket.ticketId);
  const compactionFirstClaim = await compactionGate.authority.mutateTicket(compactionA, compactionFirst.ticket.ticketId, "claim", ticketMutation(compactionA, { operation: authorityUuid(442), revision: compactionFirstOffered.revision }));
  const compactionEarlier = await compactionGate.authority.createTicket(compactionA, ticketCreate(compactionA, { session: authorityUuid(244), request: authorityUuid(344), now: compactionGate.time.now }));
  await compactionGate.authority.mutateTicket(compactionB, compactedMachine.ticket.ticketId, "cancel", ticketMutation(compactionB, { operation: authorityUuid(443), revision: compactedMachine.ticket.revision }));
  compactionGate.time.now += AUTHORITY_TIMING.terminalRetentionMs + 1;
  await compactionGate.authority.createTicket(compactionD, ticketCreate(compactionD, { session: authorityUuid(245), request: authorityUuid(345), now: compactionGate.time.now }));
  const compactedState = JSON.parse(await fs.readFile(compactionGate.statePath, "utf8"));
  assert.equal(compactedState.fairness.machineOrder.includes(compactionB.installationId), false); assert.equal(compactedState.fairness.machineCursor, compactedState.fairness.machineOrder.indexOf(compactionC.installationId));
  compactionGate.restart();
  // A lease silent for a full retention window is reclaimed automatically, so its capacity is
  // already back and a late completion from the vanished client is refused rather than honoured.
  await compactionGate.authority.reconcile();
  const uncertainCompactionFirst = compactionGate.authority.getTicket(compactionA, compactionFirst.ticket.ticketId);
  assert.equal(uncertainCompactionFirst.state, "released"); assert.equal(uncertainCompactionFirst.terminalReason, "operator_reconciled");
  await assert.rejects(() => compactionGate.authority.mutateTicket(compactionA, compactionFirst.ticket.ticketId, "complete", ticketMutation(compactionA, { operation: authorityUuid(444), revision: uncertainCompactionFirst.revision, lease: compactionFirstClaim.ticket.lease, outcome: "released" })), (error) => error instanceof AuthorityError && error.code === "invalid_transition");
  assert.equal(compactionGate.authority.getTicket(compactionC, compactionSuccessor.ticket.ticketId).state, "offered");
  assert.equal(compactionGate.authority.getTicket(compactionA, compactionEarlier.ticket.ticketId).state, "queued");
});

test("authority fails closed for migration, fsync faults, socket ownership, and stale terms", async (t) => {
  const corruptDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-corrupt-"));
  const corruptPath = path.join(corruptDirectory, "lane.json");
  await fs.writeFile(corruptPath, "{not-json\n"); await fs.chmod(corruptPath, 0o600);
  t.after(() => fs.rm(corruptDirectory, { recursive: true, force: true }));
  assert.throws(() => openAuthorityState({ statePath: corruptPath, provider: "anthropic-a", port: 8791, timing: AUTHORITY_TIMING, bootstrap: false }), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
  assert.equal(await fs.readFile(corruptPath, "utf8"), "{not-json\n");

  const migrationDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-migration-"));
  const migrationPath = path.join(migrationDirectory, "lane.json");
  t.after(() => fs.rm(migrationDirectory, { recursive: true, force: true }));
  const migrationConfig = { statePath: migrationPath, provider: "anthropic-a", port: 8791, authorityId: authorityUuid(901), timing: AUTHORITY_TIMING, bootstrap: true };
  openAuthorityState(migrationConfig);
  const v1 = JSON.parse(await fs.readFile(migrationPath, "utf8"));
  v1.stateSchemaVersion = 1; delete v1.ownerNonce; delete v1.createTombstones; delete v1.allowancePublishes; delete v1.publisherSequences;
  await fs.writeFile(migrationPath, `${JSON.stringify(v1)}\n`); await fs.chmod(migrationPath, 0o600);
  const migrated = openAuthorityState({ ...migrationConfig, bootstrap: false });
  assert.equal(migrated.health({ instanceId: authorityUuid(502), buildId: "test" }).stateSchemaVersion, 2);

  const allowanceMigrationDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-allowance-migration-"));
  const allowanceMigrationPath = path.join(allowanceMigrationDirectory, "lane.json");
  t.after(() => fs.rm(allowanceMigrationDirectory, { recursive: true, force: true }));
  const allowanceMigrationConfig = { statePath: allowanceMigrationPath, provider: "anthropic-a", port: 8791, authorityId: authorityUuid(903), timing: AUTHORITY_TIMING, bootstrap: true };
  const legacyAllowanceAuthority = openAuthorityState(allowanceMigrationConfig);
  const legacyAllowancePrincipal = authorityPrincipal(27);
  const legacyAllowanceRequest = { schemaVersion: 1, installationId: legacyAllowancePrincipal.installationId, provider: "anthropic-a", accountBindingId: legacyAllowancePrincipal.accountBindingId, publishId: authorityUuid(635), publisherSequence: 1, observedAtEpochMs: 1_760_000_000_000, fiveHour: { utilization: 47.5, status: "allowed", resetEpochSeconds: 1_760_003_600 }, sevenDay: null };
  await legacyAllowanceAuthority.publishAllowance(legacyAllowancePrincipal, legacyAllowanceRequest);
  const legacyAllowanceState = JSON.parse(await fs.readFile(allowanceMigrationPath, "utf8"));
  legacyAllowanceState.stateSchemaVersion = 1; delete legacyAllowanceState.ownerNonce; delete legacyAllowanceState.createTombstones; delete legacyAllowanceState.allowancePublishes; delete legacyAllowanceState.publisherSequences;
  await fs.writeFile(allowanceMigrationPath, `${JSON.stringify(legacyAllowanceState)}\n`); await fs.chmod(allowanceMigrationPath, 0o600);
  const allowanceMigrated = openAuthorityState({ ...allowanceMigrationConfig, bootstrap: false });
  const migratedAllowanceSnapshot = allowanceMigrated.snapshot({ instanceId: authorityUuid(506), buildId: "test" }).allowance;
  assert.deepEqual(migratedAllowanceSnapshot, { observedAtEpochMs: legacyAllowanceRequest.observedAtEpochMs, fiveHour: legacyAllowanceRequest.fiveHour, sevenDay: null });
  const allowanceMigrationPersisted = JSON.parse(await fs.readFile(allowanceMigrationPath, "utf8"));
  assert.equal(Object.keys(allowanceMigrationPersisted.allowancePublishes).length, 1); assert.deepEqual(Object.values(allowanceMigrationPersisted.allowancePublishes)[0].allowance, migratedAllowanceSnapshot); assert.deepEqual(Object.values(allowanceMigrationPersisted.publisherSequences), [1]);
  assert.deepEqual(openAuthorityState({ ...allowanceMigrationConfig, bootstrap: false }).snapshot({ instanceId: authorityUuid(506), buildId: "test" }).allowance, migratedAllowanceSnapshot);

  const migrationRaceDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-migration-race-"));
  const migrationRacePath = path.join(migrationRaceDirectory, "lane.json");
  t.after(() => fs.rm(migrationRaceDirectory, { recursive: true, force: true }));
  const migrationRaceConfig = { statePath: migrationRacePath, provider: "anthropic-a", port: 8791, authorityId: authorityUuid(902), timing: AUTHORITY_TIMING, bootstrap: true };
  openAuthorityState(migrationRaceConfig);
  const legacyRace = JSON.parse(await fs.readFile(migrationRacePath, "utf8"));
  legacyRace.stateSchemaVersion = 1; delete legacyRace.ownerNonce; delete legacyRace.createTombstones; delete legacyRace.allowancePublishes; delete legacyRace.publisherSequences;
  await fs.writeFile(migrationRacePath, `${JSON.stringify(legacyRace)}\n`); await fs.chmod(migrationRacePath, 0o600);
  const changedLegacy = { ...legacyRace, laneTerm: 11 };
  const changedLegacyBytes = `${JSON.stringify(changedLegacy)}\n`;
  assert.throws(() => openAuthorityState({ ...migrationRaceConfig, bootstrap: false, faultInjector: ({ phase }) => {
    if (phase === "before-term-commit") fsSync.writeFileSync(migrationRacePath, changedLegacyBytes, { mode: 0o600 });
  } }), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
  assert.equal(await fs.readFile(migrationRacePath, "utf8"), changedLegacyBytes);

  const semanticGate = await durableAuthority(t);
  const semanticPrincipal = authorityPrincipal(25);
  const semanticTicket = await semanticGate.authority.createTicket(semanticPrincipal, ticketCreate(semanticPrincipal, { session: authorityUuid(230), request: authorityUuid(332), now: semanticGate.time.now }));
  const semanticPublish = { schemaVersion: 1, installationId: semanticPrincipal.installationId, provider: "anthropic-a", accountBindingId: semanticPrincipal.accountBindingId, publishId: authorityUuid(632), publisherSequence: 1, observedAtEpochMs: semanticGate.time.now, fiveHour: { utilization: 47.5, status: "allowed", resetEpochSeconds: 1_760_003_600 }, sevenDay: null };
  await semanticGate.authority.publishAllowance(semanticPrincipal, semanticPublish);
  const semanticBytes = await fs.readFile(semanticGate.statePath, "utf8");
  const semanticTombstoneKey = `${semanticPrincipal.installationId}\u0000anthropic-a\u0000${authorityUuid(633)}`;
  const semanticPublishKey = `${semanticPrincipal.installationId}\u0000anthropic-a\u0000${authorityUuid(634)}`;
  const semanticSequenceKey = `${semanticPrincipal.installationId}\u0000anthropic-a`;
  for (const corrupt of [
    (state) => { state.createTombstones[semanticTombstoneKey] = "CORRUPT"; },
    (state) => { state.allowancePublishes[semanticPublishKey] = "CORRUPT"; },
    (state) => { state.publisherSequences[semanticSequenceKey] = "corrupt"; },
    (state) => { state.tickets[semanticTicket.ticket.ticketId].operationResults = ["CORRUPT"]; },
    (state) => { state.tickets[semanticTicket.ticket.ticketId].createResponse = "CORRUPT"; },
    (state) => { state.counters.nextQueueSequence = 1; },
    (state) => { state.fairness.machineOrder.push(semanticPrincipal.installationId); },
  ]) {
    const corruptState = JSON.parse(semanticBytes); corrupt(corruptState);
    const corruptBytes = `${JSON.stringify(corruptState)}\n`;
    await fs.writeFile(semanticGate.statePath, corruptBytes); await fs.chmod(semanticGate.statePath, 0o600);
    assert.throws(() => semanticGate.restart(), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
    assert.equal(await fs.readFile(semanticGate.statePath, "utf8"), corruptBytes);
    await fs.writeFile(semanticGate.statePath, semanticBytes); await fs.chmod(semanticGate.statePath, 0o600);
  }

  for (const code of ["EIO", "ENOSPC"]) {
    let writes = 0;
    const faultGate = await durableAuthority(t, { faultInjector: ({ phase }) => {
      if (phase === "before-write" && ++writes === 2) return Object.assign(new Error(code), { code });
      return undefined;
    } });
    const before = await fs.readFile(faultGate.statePath, "utf8");
    const principal = authorityPrincipal(code === "EIO" ? 8 : 9);
    await assert.rejects(() => faultGate.authority.createTicket(principal, ticketCreate(principal, { session: authorityUuid(code === "EIO" ? 208 : 209), request: authorityUuid(code === "EIO" ? 308 : 309), now: faultGate.time.now })), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
    assert.equal(await fs.readFile(faultGate.statePath, "utf8"), before); assert.equal(faultGate.authority.status, "degraded"); assert.equal(faultGate.authority.health({ instanceId: authorityUuid(503), buildId: "test" }).offered, 0);
  }

  const termGate = await durableAuthority(t); const termPrincipal = authorityPrincipal(10);
  const foreign = JSON.parse(await fs.readFile(termGate.statePath, "utf8")); foreign.ownerNonce = authorityUuid(999); await fs.writeFile(termGate.statePath, `${JSON.stringify(foreign)}\n`); await fs.chmod(termGate.statePath, 0o600);
  const fencedBytes = await fs.readFile(termGate.statePath, "utf8");
  await assert.rejects(() => termGate.authority.createTicket(termPrincipal, ticketCreate(termPrincipal, { session: authorityUuid(210), request: authorityUuid(310), now: termGate.time.now })), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
  assert.equal(await fs.readFile(termGate.statePath, "utf8"), fencedBytes);

  let slowWriteStarted;
  let releaseSlowWrite;
  const slowWriteStartedPromise = new Promise((resolve) => { slowWriteStarted = resolve; });
  const slowWriteReleasePromise = new Promise((resolve) => { releaseSlowWrite = resolve; });
  let holdRuntimeWrite = false;
  const orderedGate = await durableAuthority(t, { runtimeFaultInjector: async ({ phase }) => {
    if (holdRuntimeWrite && phase === "before-write") { slowWriteStarted(); await slowWriteReleasePromise; }
  } });
  const orderedPrincipal = authorityPrincipal(26);
  const orderedTicket = await orderedGate.authority.createTicket(orderedPrincipal, ticketCreate(orderedPrincipal, { session: authorityUuid(231), request: authorityUuid(333), now: orderedGate.time.now }));
  const orderedClaim = await orderedGate.authority.mutateTicket(orderedPrincipal, orderedTicket.ticket.ticketId, "claim", ticketMutation(orderedPrincipal, { operation: authorityUuid(430), revision: orderedTicket.ticket.revision }));
  orderedGate.time.now = orderedClaim.ticket.lease.serverDeadlineEpochMs - 1;
  holdRuntimeWrite = true;
  const orderedRenew = orderedGate.authority.mutateTicket(orderedPrincipal, orderedTicket.ticket.ticketId, "renew", ticketMutation(orderedPrincipal, { operation: authorityUuid(431), revision: orderedClaim.ticket.revision, lease: orderedClaim.ticket.lease }));
  await slowWriteStartedPromise;
  orderedGate.time.now += 2;
  const laterReconcile = orderedGate.authority.reconcile();
  releaseSlowWrite();
  const renewed = await orderedRenew; await laterReconcile;
  assert.equal(renewed.ticket.state, "active"); assert.equal(orderedGate.authority.getTicket(orderedPrincipal, orderedTicket.ticket.ticketId).state, "active");

  const slowGate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_DELAY_MS: "300" });
  const slowRequest = ticketCreate(slowGate.principal, { session: authorityUuid(232), request: authorityUuid(334), now: Date.now() });
  let mutationReplied = false;
  const pendingMutation = request(slowGate.port, "POST", "/v1/tickets", slowRequest, authorityHeaders(slowGate.principal)).then((response) => { mutationReplied = true; return response; });
  await delay(40);
  assert.equal(mutationReplied, false);
  const responsiveHealth = await Promise.race([
    request(slowGate.port, "GET", "/v1/health", undefined, authorityHeaders(slowGate.principal)),
    delay(150).then(() => { throw new Error("health blocked behind durable write"); }),
  ]);
  assert.equal(responsiveHealth.status, 200);
  const durableReply = await pendingMutation;
  const durableState = JSON.parse(await fs.readFile(slowGate.statePath, "utf8"));
  assert.equal(durableReply.status, 201); assert.equal(durableState.tickets[durableReply.body.ticketId].ticketId, durableReply.body.ticketId);
  const blockingRequest = ticketCreate(slowGate.principal, { session: authorityUuid(233), request: authorityUuid(335), now: Date.now() });
  const blockingMutation = request(slowGate.port, "POST", "/v1/tickets", blockingRequest, authorityHeaders(slowGate.principal));
  await delay(40);
  const [malformedBody, oversizedBody] = await Promise.all([
    rawAuthorityRequest(slowGate.port, "/v1/tickets", "{not-json", authorityHeaders(slowGate.principal)),
    rawAuthorityRequest(slowGate.port, "/v1/tickets", `"${"x".repeat(16_385)}"`, authorityHeaders(slowGate.principal)),
  ]);
  assert.equal((await blockingMutation).status, 201); assert.equal(malformedBody.status, 400); assert.equal(malformedBody.body.error.code, "invalid_json"); assert.equal(oversizedBody.status, 400); assert.equal(oversizedBody.body.error.code, "invalid_request");
  assert.equal((await request(slowGate.port, "GET", "/v1/health", undefined, authorityHeaders(slowGate.principal))).status, 200); assert.equal(slowGate.child.exitCode, null);

  const shutdownMarkerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-shutdown-marker-"));
  const shutdownMarkerPath = path.join(shutdownMarkerDirectory, "write-count");
  t.after(() => fs.rm(shutdownMarkerDirectory, { recursive: true, force: true }));
  const shutdownGate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_DELAY_MS: "1000", CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_MARKER: shutdownMarkerPath });
  const shutdownTicket = await request(shutdownGate.port, "POST", "/v1/tickets", ticketCreate(shutdownGate.principal, { session: authorityUuid(234), request: authorityUuid(336), now: Date.now() }), authorityHeaders(shutdownGate.principal));
  assert.equal(shutdownTicket.status, 201); assert.equal(shutdownTicket.body.state, "offered");
  await eventually(async () => (await fs.readFile(shutdownMarkerPath, "utf8")) === "2", "reconciliation did not enter its delayed durable write", 8_000);
  const shutdownStartedAt = Date.now();
  shutdownGate.child.kill("SIGTERM");
  const shutdownExit = await Promise.race([
    new Promise((resolve) => shutdownGate.child.once("exit", (code, signal) => resolve({ code, signal }))),
    delay(5_000).then(() => { throw new Error("authority shutdown did not settle durable reconciliation"); }),
  ]);
  const shutdownState = JSON.parse(await fs.readFile(shutdownGate.statePath, "utf8"));
  assert.deepEqual(shutdownExit, { code: 0, signal: null }); assert(Date.now() - shutdownStartedAt >= 500); assert.equal(shutdownState.tickets[shutdownTicket.body.ticketId].state, "offerExpired");

  const timeoutMarkerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-claude-permit-authority-timeout-marker-"));
  const timeoutMarkerPath = path.join(timeoutMarkerDirectory, "write-count");
  t.after(() => fs.rm(timeoutMarkerDirectory, { recursive: true, force: true }));
  const timeoutGate = await authorityDaemon(t, { CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_DELAY_MS: "1000", CLAUDE_PERMIT_GATE_TEST_DURABLE_WRITE_MARKER: timeoutMarkerPath, CLAUDE_PERMIT_GATE_TEST_SHUTDOWN_TIMEOUT_MS: "150" });
  const timingOutMutation = request(timeoutGate.port, "POST", "/v1/tickets", ticketCreate(timeoutGate.principal, { session: authorityUuid(235), request: authorityUuid(337), now: Date.now() }), authorityHeaders(timeoutGate.principal)).catch(() => undefined);
  await eventually(async () => (await fs.readFile(timeoutMarkerPath, "utf8")) === "1", "mutation did not enter its delayed durable write");
  const timeoutExitPromise = new Promise((resolve) => timeoutGate.child.once("exit", (code, signal) => resolve({ code, signal })));
  timeoutGate.child.kill("SIGTERM");
  assert.deepEqual(await timeoutExitPromise, { code: 1, signal: null }); await timingOutMutation;

  const socketGate = await authorityDaemon(t); const beforeSocketRace = await fs.readFile(socketGate.statePath, "utf8");
  const contender = spawn(process.execPath, [daemonPath], { env: { ...process.env, HOME: socketGate.home, CLAUDE_PERMIT_GATE_DAEMON_MODE: "authority", CLAUDE_PERMIT_GATE_TEST_MODE: "1", CLAUDE_PERMIT_GATE_AUTHORITY_STATE_DIR: socketGate.stateDirectory, CLAUDE_PERMIT_GATE_ACCOUNT_BINDING_ID: socketGate.principal.accountBindingId, CLAUDE_PERMIT_GATE_VERIFIER_STORE: socketGate.verifierStore, CLAUDE_PERMIT_GATE_PROVIDER: "anthropic-a", CLAUDE_PERMIT_GATE_PORT: String(socketGate.port), CLAUDE_PERMIT_GATE_OFFER_TTL_MS: "5000", CLAUDE_PERMIT_GATE_RENEW_INTERVAL_MS: "5000", CLAUDE_PERMIT_GATE_RENEW_DEADLINE_MS: "15000", CLAUDE_PERMIT_GATE_TERMINAL_RETENTION_MS: "86400000" }, stdio: "ignore" });
  assert.equal((await new Promise((resolve) => contender.once("exit", resolve))), 3);
  assert.equal(await fs.readFile(socketGate.statePath, "utf8"), beforeSocketRace);
});

test("authority persists allowance scope, skew, replay, and accepted truth across restart", async (t) => {
  const gate = await durableAuthority(t);
  const principal = authorityPrincipal(11);
  let failedPublishWrites = 0;
  const failedPublishGate = await durableAuthority(t, { faultInjector: ({ phase }) => {
    if (phase === "before-write" && ++failedPublishWrites === 2) return Object.assign(new Error("EIO"), { code: "EIO" });
    return undefined;
  } });
  const failedPublishBefore = await fs.readFile(failedPublishGate.statePath, "utf8");
  const failedPublish = { schemaVersion: 1, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId, publishId: authorityUuid(610), publisherSequence: 1, observedAtEpochMs: failedPublishGate.time.now, fiveHour: null, sevenDay: null };
  await assert.rejects(() => failedPublishGate.authority.publishAllowance(principal, failedPublish), (error) => error instanceof AuthorityError && error.code === "persistence_unavailable");
  assert.equal(await fs.readFile(failedPublishGate.statePath, "utf8"), failedPublishBefore);
  const first = { schemaVersion: 1, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId, publishId: authorityUuid(611), publisherSequence: 1, observedAtEpochMs: gate.time.now, fiveHour: { utilization: 47.5, status: "allowed", resetEpochSeconds: 1_760_003_600 }, sevenDay: null };
  const accepted = await gate.authority.publishAllowance(principal, first);
  const replay = await gate.authority.publishAllowance(principal, first);
  assert.equal(accepted.replayed, false); assert.equal(replay.replayed, true); assert.equal(replay.publishId, first.publishId); assert.deepEqual(replay.accepted, accepted.accepted);
  await assert.rejects(() => gate.authority.publishAllowance({ ...principal, providers: ["anthropic-a", "anthropic-b"] }, { ...first, provider: "anthropic-b", publishId: authorityUuid(612), publisherSequence: 2 }), (error) => error instanceof AuthorityError && error.code === "provider_mismatch");
  await assert.rejects(() => gate.authority.publishAllowance(principal, { ...first, publishId: authorityUuid(613), publisherSequence: 2, accountBindingId: authorityUuid(712) }), (error) => error instanceof AuthorityError && error.code === "account_binding_mismatch");
  await assert.rejects(() => gate.authority.publishAllowance(principal, { ...first, publishId: authorityUuid(614), publisherSequence: 2, observedAtEpochMs: gate.time.now + 30_001 }), (error) => error instanceof AuthorityError && error.code === "invalid_request");
  gate.time.now += 30_001;
  const newest = { ...first, publishId: authorityUuid(615), publisherSequence: 2, observedAtEpochMs: gate.time.now, fiveHour: { utilization: 48, status: "warning", resetEpochSeconds: 1_760_007_200 } };
  await gate.authority.publishAllowance(principal, newest);
  await assert.rejects(() => gate.authority.publishAllowance(principal, { ...first, publishId: authorityUuid(616), publisherSequence: 3 }), (error) => error instanceof AuthorityError && error.code === "stale_revision");
  gate.restart();
  const restartedReplay = await gate.authority.publishAllowance(principal, first);
  assert.equal(restartedReplay.replayed, true); assert.equal(restartedReplay.publishId, first.publishId); assert.deepEqual(restartedReplay.accepted, accepted.accepted);
  const snapshot = gate.authority.snapshot({ instanceId: authorityUuid(504), buildId: "test" });
  assert.equal(snapshot.allowance.observedAtEpochMs, newest.observedAtEpochMs); assert.equal(snapshot.allowance.fiveHour.status, "warning"); assert.equal("installationId" in snapshot, false);
});

test("allowance replays keep each installation's newest eight publications, including installations that stopped publishing", async (t) => {
  const gate = await durableAuthority(t);
  const active = authorityPrincipal(41);
  const retired = authorityPrincipal(42);
  const publication = (principal, sequence, id) => ({ schemaVersion: 1, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId, publishId: authorityUuid(id), publisherSequence: sequence, observedAtEpochMs: gate.time.now, fiveHour: null, sevenDay: null });
  const replaysOf = (state, principal) => Object.keys(state.allowancePublishes).filter((key) => key.startsWith(`${principal.installationId}\u0000`));
  const sequencesOf = (state, principal) => replaysOf(state, principal).map((key) => JSON.parse(state.allowancePublishes[key].fingerprint).publisherSequence).sort((left, right) => left - right);

  // An installation that published once holds one record; build the ledger an older release left
  // behind for it: twenty records it will never extend.
  await gate.authority.publishAllowance(retired, publication(retired, 1, 1001));
  const legacy = JSON.parse(await fs.readFile(gate.statePath, "utf8"));
  const [firstKey] = replaysOf(legacy, retired);
  for (let sequence = 2; sequence <= 20; sequence += 1) {
    const request = publication(retired, sequence, 1000 + sequence);
    const fingerprint = JSON.stringify(Object.fromEntries(Object.entries(request).sort(([left], [right]) => (left < right ? -1 : 1))));
    legacy.allowancePublishes[`${retired.installationId}\u0000anthropic-a\u0000${request.publishId}`] = { ...legacy.allowancePublishes[firstKey], fingerprint };
  }
  legacy.publisherSequences[`${retired.installationId}\u0000anthropic-a`] = 20;
  await fs.writeFile(gate.statePath, `${JSON.stringify(legacy)}\n`); await fs.chmod(gate.statePath, 0o600);
  gate.restart();
  assert.equal(replaysOf(gate.authority.state, retired).length, 20, "a state left by an older release still opens");

  // Another installation's publications trim the retired ledger and cap its own.
  for (let sequence = 1; sequence <= 12; sequence += 1) await gate.authority.publishAllowance(active, publication(active, sequence, 2000 + sequence));
  const persisted = JSON.parse(await fs.readFile(gate.statePath, "utf8"));
  assert.deepEqual(sequencesOf(persisted, active), [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(sequencesOf(persisted, retired), [13, 14, 15, 16, 17, 18, 19, 20], "the newest sequence is kept");

  // A third installation below the limit keeps everything.
  const small = authorityPrincipal(43);
  for (let sequence = 1; sequence <= 3; sequence += 1) await gate.authority.publishAllowance(small, publication(small, sequence, 3000 + sequence));
  assert.deepEqual(sequencesOf(gate.authority.state, small), [1, 2, 3]);

  // The trimmed state reopens, a recent publish still replays, and a trimmed one is stale.
  gate.restart();
  const recent = await gate.authority.publishAllowance(active, publication(active, 12, 2012));
  assert.equal(recent.replayed, true);
  await assert.rejects(() => gate.authority.publishAllowance(active, publication(active, 4, 2004)), (error) => error instanceof AuthorityError && error.code === "stale_revision");
  await assert.rejects(() => gate.authority.publishAllowance(retired, publication(retired, 5, 1005)), (error) => error instanceof AuthorityError && error.code === "stale_revision");
  const retiredLatest = await gate.authority.publishAllowance(retired, publication(retired, 20, 1020));
  assert.equal(retiredLatest.replayed, true);
});

test("a committed state is validated once, not again by the next request", async (t) => {
  const gate = await durableAuthority(t);
  const principal = authorityPrincipal(44);
  const created = await gate.authority.createTicket(principal, ticketCreate(principal, { session: authorityUuid(240), request: authorityUuid(340), now: gate.time.now }));
  assert.equal(gate.authority._validatedState, gate.authority.state, "the commit marks the state it validated");
  const committed = gate.authority.state;
  assert.equal(gate.authority.getTicket(principal, created.ticket.ticketId).ticketId, created.ticket.ticketId);
  assert.equal(gate.authority.state, committed);
  await gate.authority.publishAllowance(principal, { schemaVersion: 1, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId, publishId: authorityUuid(640), publisherSequence: 1, observedAtEpochMs: gate.time.now, fiveHour: null, sevenDay: null });
  assert.equal(gate.authority._validatedState, gate.authority.state);
  // A restart still validates the stored state in full.
  gate.restart();
  assert.equal(gate.authority.getTicket(principal, created.ticket.ticketId).ticketId, created.ticket.ticketId);
});

test("a busy lane ledger keeps a small working set plus every terminal record under two minutes old", () => {
  const now = 10 * AUTHORITY_TIMING.terminalRetentionMs;
  const build = (count, oldCount) => { const tickets = {}; for (let index = 0; index < count; index += 1) {
    const ticketId = crypto.randomUUID();
    // Every record is terminal and younger than the 24-hour window; the first ones are over two minutes old.
    const terminalAtEpochMs = index < oldCount ? now - 180_000 + index : now - 60_000;
    tickets[ticketId] = { ticketId, installationId: crypto.randomUUID(), provider: "anthropic-a", requestId: crypto.randomUUID(), sessionId: crypto.randomUUID(), state: "released", createdAtEpochMs: terminalAtEpochMs - 1_000, terminalAtEpochMs };
  } return { tickets, createTombstones: {}, fairness: { machineOrder: [], machineCursor: 0, sessionOrder: {}, sessionCursor: {} } }; };
  // Far below the hard bound, old records beyond the working set are still compacted, oldest first.
  const busy = build(1000, 600);
  const recent = Object.values(busy.tickets).filter((ticket) => now - ticket.terminalAtEpochMs < 120_000).map((ticket) => ticket.ticketId);
  const oldest = Object.values(busy.tickets).sort((left, right) => left.terminalAtEpochMs - right.terminalAtEpochMs)[0].ticketId;
  compactRetainedState(busy, now, AUTHORITY_TIMING);
  assert.equal(Object.keys(busy.tickets).length, 400);
  assert.equal(busy.tickets[oldest], undefined);
  for (const ticketId of recent) assert.ok(busy.tickets[ticketId], "records under two minutes old are kept");
  // A quiet lane inside the working set keeps everything.
  const quiet = build(200, 200);
  compactRetainedState(quiet, now, AUTHORITY_TIMING);
  assert.equal(Object.keys(quiet.tickets).length, 200);
  // A full ledger of old records drops to the working set.
  const full = build(4096, 4096);
  compactRetainedState(full, now, AUTHORITY_TIMING);
  assert.equal(Object.keys(full.tickets).length, 256);
  assert.equal(Object.keys(full.createTombstones).length, 0);
});

test("authority counts model overload reports for the lane monitor and keeps them out of snapshots that do not ask", async (t) => {
  const gate = await authorityDaemon(t);
  const principal = gate.principal;
  const report = { schemaVersion: 1, installationId: principal.installationId, provider: "anthropic-a", accountBindingId: principal.accountBindingId, model: "claude-fable-5-2", source: "message" };
  const refused = await request(gate.port, "POST", "/v1/model-overloads", report, authorityHeaders(principal, "snapshot:read"));
  assert.equal(refused.status, 403); assert.equal(refused.body.error.code, "forbidden_scope");
  const accepted = await request(gate.port, "POST", "/v1/model-overloads", report, authorityHeaders(principal));
  assert.equal(accepted.status, 200); assert.deepEqual(accepted.body, { schemaVersion: 1, accepted: true });
  await request(gate.port, "POST", "/v1/model-overloads", { ...report, source: "warm" }, authorityHeaders(principal));
  const health = await request(gate.port, "GET", "/v1/health", undefined, authorityHeaders(principal));
  assert.ok(health.body.capabilities.includes("model-overloads"));
  assert.equal(health.body.modelOverloads.windowMs, 300_000);
  assert.deepEqual(health.body.modelOverloads.models.map(({ model, count }) => ({ model, count })), [{ model: "claude-fable-5-2", count: 2 }]);
  // Monitors older than this field reject unknown snapshot keys, so it is sent only when asked for.
  const plain = await request(gate.port, "GET", "/v1/snapshot", undefined, authorityHeaders(principal, "snapshot:read"));
  assert.equal(plain.status, 200); assert.equal("modelOverloads" in plain.body, false); assert.equal("capabilities" in plain.body, false);
  const asked = await request(gate.port, "GET", "/v1/snapshot", undefined, { ...authorityHeaders(principal, "snapshot:read"), "x-permit-model-overloads": "1" });
  assert.equal(asked.body.modelOverloads.models[0].count, 2);
});
