import "./clean-permit-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acquireAuthority, acquirePermitResponse, bypassStatePath, classifyDaemonHealth, clearBypassState, createAuthorityClient, defaultLedgerWriter, parseProviderPorts, sessionLedgerDirectory, sessionLedgerPath, readBypassState, resolveClientMode, writeBypassState } from "../index.ts";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = await fs.readFile(path.join(root, "index.ts"), "utf8");

test("default provider map gates built-in and three lane providers only", () => {
  const defaults = { anthropic: 8790, "anthropic-a": 8791, "anthropic-b": 8792, "anthropic-c": 8793 };
  const configs = [undefined, "", " \t\n"].map((value) => {
    const config = parseProviderPorts(value);
    return config.kind === "valid" ? Object.fromEntries(config.ports) : config.kind;
  });
  assert.deepEqual(configs, [defaults, defaults, defaults]);
  assert.deepEqual(Object.fromEntries(parseProviderPorts("anthropic-a:19001, custom:19002").ports), { "anthropic-a": 19001, custom: 19002 });
});

test("invalid local provider maps block provider dispatch and identify the bad entry", async (t) => {
  const probe = t.mock.method(http, "get", (_url, _options, onResponse) => {
    onResponse(Readable.from(['{"ok":true,"provider":"fixture"}']));
    return new PassThrough();
  });
  const post = t.mock.method(http, "request", () => { throw new Error("unexpected local permit POST"); });
  const cases = [
    ["anthropic-b:no-port", "anthropic-b", "anthropic-b:no-port"],
    ["anthropic-a:19001, custom:19002extra", "custom", "custom:19002extra"],
    ["anthropic-a:19001,anthropic-a:19002", "anthropic-b", "anthropic-a:19002"],
    ["anthropic-b:65536", "anthropic-b", "anthropic-b:65536"],
  ];
  for (const [index, [value, provider, badEntry]] of cases.entries()) {
    await t.test(value, { timeout: 2_000 }, async () => {
      const previous = process.env.CLAUDE_PERMIT_GATE_PROVIDER_PORTS;
      const handlers = new Map();
      process.env.CLAUDE_PERMIT_GATE_PROVIDER_PORTS = value;
      try {
        const { default: gate } = await import(`../index.ts?invalid-local-map=${index}`);
        gate({ on(name, handler) { handlers.set(name, handler); }, registerCommand() {} });
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_PERMIT_GATE_PROVIDER_PORTS;
        else process.env.CLAUDE_PERMIT_GATE_PROVIDER_PORTS = previous;
      }
      const controller = new AbortController();
      const notices = [];
      const dispatch = t.mock.fn();
      const ctx = { model: { provider }, signal: controller.signal, hasUI: true, ui: { notify(message) { notices.push(message); } } };
      const hostRun = (async () => {
        try { await handlers.get("before_provider_request")({}, ctx); } catch {} // Pi logs and swallows hook exceptions.
        if (!controller.signal.aborted) dispatch();
      })();
      try {
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(dispatch.mock.callCount(), 0);
        assert.equal(probe.mock.callCount(), 0);
        assert.equal(post.mock.callCount(), 0);
        assert.ok(notices[0]?.includes(badEntry), `expected a diagnostic naming ${badEntry}`);
      } finally {
        controller.abort();
        await hostRun;
        probe.mock.resetCalls();
        post.mock.resetCalls();
      }
      assert.equal(dispatch.mock.callCount(), 0);
    });
  }
});

test("failed acquisition remains pending and later recovery returns a permit", async () => {
  let ensureCalls = 0; let warnings = 0; let transportCalls = 0; const never = new Promise(() => {});
  const unavailable = classifyDaemonHealth(undefined, "anthropic");
  const pending = (async () => { await acquirePermitResponse(19000, { session: "test", provider: "anthropic" }, "/unused", { request: async () => { transportCalls++; return {}; }, ensure: async () => { ensureCalls++; return { ...unavailable, spawned: false }; }, wait: async () => ensureCalls >= 3 ? never : undefined, warningAfterAttempts: 3, retryMs: 1, onUnavailable: (message) => { warnings++; assert.match(message, /provider request remains blocked/i); } }); })();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ensureCalls, 3); assert.equal(warnings, 1); assert.equal(transportCalls, 0);
  void pending;
  let recoveryAttempts = 0; let recoveryEnsures = 0;
  const current = classifyDaemonHealth({ ok: true, protocolVersion: 1, provider: "anthropic", instanceId: "22222222-2222-4222-8222-222222222222" }, "anthropic");
  const recovered = await acquirePermitResponse(19000, { session: "test" }, "/unused", { request: async () => ++recoveryAttempts === 4 ? { permitId: "recovered", instanceId: "22222222-2222-4222-8222-222222222222", provider: "anthropic", protocolVersion: 1 } : {}, ensure: async () => { recoveryEnsures++; return { ...current, spawned: false }; }, wait: async () => {}, warningAfterAttempts: 3, onUnavailable: () => { warnings++; } });
  assert.equal(recovered.permitId, "recovered"); assert.equal(recoveryAttempts, 4); assert.equal(recoveryEnsures, 4); assert.equal(warnings, 2);
});

test("a local acquire refusal reports its reason once and still waits for a permit", async () => {
  const granted = { permitId: "recovered", instanceId: "22222222-2222-4222-8222-222222222222", provider: "anthropic", protocolVersion: 1 };
  const current = classifyDaemonHealth({ ok: true, ...granted }, "anthropic");
  const notices = [];
  const noticesWhileWaiting = [];
  let attempts = 0;
  const response = await acquirePermitResponse(19000, { provider: "anthropic" }, "/unused", {
    warningAfterAttempts: 2,
    ensure: async () => ({ ...current, spawned: false }),
    request: async () => ++attempts === 4 ? granted : { ok: false, error: "Local permit token required" },
    onUnavailable: (message) => notices.push(message),
    wait: async () => { noticesWhileWaiting.push(notices.length); },
  });
  assert.equal(response.permitId, "recovered");
  assert.match(notices[0] ?? "", /Local permit token required/);
  assert.deepEqual(noticesWhileWaiting, [1, 1, 1]);
  assert.equal(notices.length, 1);
});

test("extension preserves provider payloads and owns one acquire hook", () => {
  assert.match(source, /await acquire\(ctx, directory, port, provider, warm\); return undefined;/);
  assert.equal((source.match(/pi\.on\("before_provider_request"/g) || []).length, 1);
  assert.equal(source.includes("transformPayload"), false);
  assert.equal(source.includes("/renew"), true);
});

test("acquire preflights current and legacy health and blocks incompatible health", async () => {
  const currentInstanceId = "33333333-3333-4333-8333-333333333333";
  const current = classifyDaemonHealth({ ok: true, protocolVersion: 1, provider: "anthropic-a", instanceId: currentInstanceId }, "anthropic-a");
  const legacyStartedAt = "2026-01-02T03:04:05.678Z";
  const legacy = classifyDaemonHealth({ ok: true, version: 1, startedAt: legacyStartedAt }, "anthropic-a");
  const swappedLegacy = classifyDaemonHealth({ ok: true, version: 1, startedAt: "2026-01-02T03:04:06.678Z" }, "anthropic-a");
  const incompatible = classifyDaemonHealth({ ok: true, protocolVersion: 1, provider: "anthropic-b", instanceId: currentInstanceId }, "anthropic-a");
  const unsupportedProtocol = classifyDaemonHealth({ ok: true, protocolVersion: 2, provider: "anthropic-a", instanceId: currentInstanceId }, "anthropic-a");
  const invalidInstance = classifyDaemonHealth({ ok: true, protocolVersion: 1, provider: "anthropic-a", instanceId: "not-a-uuid" }, "anthropic-a");
  const unavailable = classifyDaemonHealth(undefined, "anthropic-a");
  assert.equal(current.compatibility, "current"); assert.equal(legacy.compatibility, "legacy"); assert.equal(incompatible.compatibility, "incompatible"); assert.equal(unsupportedProtocol.compatibility, "incompatible"); assert.equal(invalidInstance.compatibility, "invalidOrUnavailable"); assert.equal(unavailable.compatibility, "invalidOrUnavailable");

  let currentAttempts = 0; const currentRequests = []; const currentReleases = [];
  const currentResponse = await acquirePermitResponse(19000, { provider: "anthropic-a" }, "/unused", {
    ensure: async () => ({ ...current, spawned: false }),
    request: async (pathname, payload) => {
      assert.equal(pathname, "/acquire"); currentRequests.push(payload); currentAttempts++;
      return currentAttempts === 1 ? { permitId: "wrong-current", instanceId: "44444444-4444-4444-8444-444444444444", provider: "anthropic-a", protocolVersion: 1 } : { permitId: "current", instanceId: currentInstanceId, provider: "anthropic-a", protocolVersion: 1 };
    },
    release: async (payload) => { currentReleases.push(payload); },
    wait: async () => {},
  });
  assert.equal(currentResponse.permitId, "current"); assert.equal(currentAttempts, 2); assert.deepEqual(currentRequests, [
    { provider: "anthropic-a", expectedInstanceId: currentInstanceId, expectedProvider: "anthropic-a", expectedProtocolVersion: 1 },
    { provider: "anthropic-a", expectedInstanceId: currentInstanceId, expectedProvider: "anthropic-a", expectedProtocolVersion: 1 },
  ]); assert.deepEqual(currentReleases, [{ permitId: "wrong-current" }]);

  let legacyEnsures = 0; let legacyRequests = 0; const legacyReleases = [];
  const legacyResponse = await acquirePermitResponse(19000, { provider: "anthropic-a" }, "/unused", {
    ensure: async () => { legacyEnsures++; return { ...(legacyEnsures === 2 ? swappedLegacy : legacy), spawned: false }; },
    request: async (pathname, payload) => { assert.equal(pathname, "/acquire"); assert.deepEqual(payload, { provider: "anthropic-a" }); legacyRequests++; return { permitId: legacyRequests === 1 ? "swapped-legacy" : "legacy" }; },
    release: async (payload) => { legacyReleases.push(payload); },
    wait: async () => {},
  });
  assert.equal(legacyResponse.permitId, "legacy"); assert.equal(legacyEnsures, 4); assert.equal(legacyRequests, 2); assert.deepEqual(legacyReleases, [{ permitId: "swapped-legacy" }]);

  for (const preflight of [incompatible, unavailable]) {
    const controller = new AbortController(); let requests = 0;
    const pending = acquirePermitResponse(19000, { provider: "anthropic-a" }, "/unused", { signal: controller.signal, ensure: async () => ({ ...preflight, spawned: false }), request: async () => { requests++; return { permitId: "must-not-be-returned" }; }, wait: async () => { controller.abort(); } });
    await assert.rejects(pending, { name: "AbortError" }); assert.equal(requests, 0);
  }
});

test("aborting an acquire destroys its queued request and stops retries", async () => {
  const controller = new AbortController(); let attempts = 0;
  const current = classifyDaemonHealth({ ok: true, protocolVersion: 1, provider: "anthropic", instanceId: "55555555-5555-4555-8555-555555555555" }, "anthropic");
  const pending = acquirePermitResponse(19000, { session: "test", provider: "anthropic" }, "/unused", { signal: controller.signal, request: async (_path, _body, signal) => { attempts++; return await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true })); }, ensure: async () => ({ ...current, spawned: false }), wait: async () => {}, retryMs: 1 });
  await new Promise((resolve) => setImmediate(resolve)); controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(attempts, 1);
});

test("authority-client accepts three lanes and ignores only a valid legacy lane D", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "permit-client-config-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "authority-client.json");
  const fixture = async (name) => JSON.parse(await fs.readFile(new URL(`./fixtures/authority-v1/valid/${name}.json`, import.meta.url), "utf8"));
  const config = await fixture("authority-client-config");
  const legacy = await fixture("authority-client-config-legacy");
  const ports = "anthropic-a:8791,anthropic-b:8792,anthropic-c:8793";
  const environment = {
    CLAUDE_PERMIT_GATE_MODE: "authority-client",
    CLAUDE_PERMIT_GATE_ORIGIN: config.origin,
    CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG: file,
  };
  const write = (value) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await write(config);
  assert.deepEqual(resolveClientMode({ ...environment, CLAUDE_PERMIT_GATE_PROVIDER_PORTS: ports }).lanes, config.lanes);
  await write(legacy);
  assert.deepEqual(resolveClientMode({ ...environment, CLAUDE_PERMIT_GATE_PROVIDER_PORTS: `${ports},anthropic-d:8794` }).lanes, config.lanes);
  assert.throws(() => resolveClientMode({ ...environment, CLAUDE_PERMIT_GATE_PROVIDER_PORTS: `${ports},anthropic-d:8795` }), /ports differ/);
  legacy.lanes["anthropic-d"].accountBindingId = "invalid";
  await write(legacy);
  assert.throws(() => resolveClientMode(environment), /lane anthropic-d is invalid/);
});

test("authority-client rejects mixed configuration and resumes one acknowledged ticket without local capability", async () => {
  assert.throws(() => resolveClientMode({ CLAUDE_PERMIT_GATE_MODE: "local", CLAUDE_PERMIT_GATE_ORIGIN: "https://authority.example" }), /local mode cannot contain authority settings/);
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  const canonicalTicket = (id, ticketRequestId, state, revision, lease = null) => { const active = state === "active" || state === "uncertain"; const offered = state === "offered" || active || state === "offerExpired"; const terminalReason = state === "cancelled" ? "client_cancelled" : state === "released" ? "released" : state === "throttled" ? "assistant_rate_limit" : state === "offerExpired" ? "offer_expired" : null; const terminal = terminalReason ? 2_000 : null; const defaultLease = active ? { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 } : null; return { schemaVersion: 1, ticketId: id, requestId: ticketRequestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: offered ? 1_050 : null, offerExpiresAtEpochMs: offered ? 1_100 : null, terminalAtEpochMs: terminal, terminalReason, queueAhead: 0, lease: active ? { ...defaultLease, ...lease } : null }; };
  const calls = []; let ledger = { schemaVersion: 1, tickets: {} }; let requestId = "11111111-1111-4111-8111-111111111111"; const ticketId = "22222222-2222-4222-8222-222222222222";
  const ticket = (state, revision, lease = null) => canonicalTicket(ticketId, requestId, state, revision, lease);
  let poll = 0;
  const client = createAuthorityClient(config, {
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      calls.push(request);
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") { requestId = request.body.requestId; return { status: 201, body: ticket("queued", 1) }; }
      if (request.pathname.endsWith("/claim")) return { status: 200, body: ticket("active", 2, { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, renewSequence: 0 }) };
      if (request.pathname.endsWith("/complete")) throw new Error("response lost");
      if (request.pathname.includes("/v1/tickets/")) return { status: 200, body: ticket(++poll === 1 ? "offered" : "released", poll === 1 ? 1 : 3) };
      throw new Error("unexpected authority request");
    },
  });
  const record = await client.acquire("anthropic-a");
  assert.equal(record.ticket.state, "active");
  await client.complete(record);
  assert.equal(calls.filter((call) => call.pathname === "/v1/tickets").length, 1);
  assert.equal(calls.filter((call) => call.pathname.endsWith("/complete")).length, 1);
  const create = calls.find((call) => call.pathname === "/v1/tickets");
  assert.equal(create.port, 8791); assert.equal(create.body.cwd, undefined); assert.equal(create.authorization, "Bearer token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

  const ledgerDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "permit-ledger-")); const ledgerFile = path.join(ledgerDirectory, "authority-client-tickets-v1.json");
  try { await defaultLedgerWriter(ledgerFile)({ schemaVersion: 1, tickets: {} }); const stat = await fs.stat(ledgerFile); assert.equal(stat.mode & 0o777, 0o600); assert.deepEqual((await fs.readdir(ledgerDirectory)).sort(), ["authority-client-tickets-v1.json"]); } finally { await fs.rm(ledgerDirectory, { recursive: true, force: true }); }

  const lease = { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 };
  const ticketFor = (id, ticketRequestId, state, revision, ticketLease = lease) => canonicalTicket(id, ticketRequestId, state, revision, ticketLease);
  const healthBody = { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" }; const storedRequestId = (currentLedger) => Object.values(currentLedger.tickets)[0].requestId;
  const oldRequestId = "66666666-6666-4666-8666-666666666666"; const oldTicketId = "77777777-7777-4777-8777-777777777777";
  let restartLedger = { schemaVersion: 1, tickets: { "anthropic-a": { provider: "anthropic-a", requestId: oldRequestId, sessionId: "88888888-8888-4888-8888-888888888888", createdAtEpochMs: 1, ticket: ticketFor(oldTicketId, oldRequestId, "active", 4), operation: { action: "complete", operationId: "99999999-9999-4999-8999-999999999999", additions: { leaseId: lease.leaseId, generation: 1, outcome: "released", reason: null } } } } };
  const restartCalls = []; const restarted = createAuthorityClient(config, { sessionId: "88888888-8888-4888-8888-888888888888", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(restartLedger), writeLedger: async (next) => { restartLedger = structuredClone(next); }, wait: async () => {}, request: async (request) => { restartCalls.push(request); if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === `/v1/tickets/${oldTicketId}`) return { status: 200, body: ticketFor(oldTicketId, oldRequestId, "released", 5, null) }; if (request.pathname === "/v1/tickets") return { status: 201, body: ticketFor("aaaaaaaa-0000-4000-8000-000000000000", request.body.requestId, "active", 1) }; throw new Error(`unexpected restart request ${request.pathname}`); } });
  const recovered = await restarted.acquire("anthropic-a"); assert.notEqual(recovered.requestId, oldRequestId); assert.equal(restartCalls.filter((entry) => entry.pathname === `/v1/tickets/${oldTicketId}`).length, 1); assert.equal(restartCalls.filter((entry) => entry.pathname.endsWith("/complete")).length, 0);

  let concurrentLedger = { schemaVersion: 1, tickets: {} }; let createCalls = 0; let completeReply; const completeGate = new Promise((resolve) => { completeReply = resolve; });
  const concurrent = createAuthorityClient(config, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(concurrentLedger), writeLedger: async (next) => { concurrentLedger = structuredClone(next); }, wait: async () => {}, request: async (request) => { if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === "/v1/tickets") { createCalls++; return { status: 201, body: ticketFor(`aaaaaaaa-0000-4000-8000-00000000000${createCalls}`, request.body.requestId, "active", 1) }; } if (request.pathname.endsWith("/complete")) { await completeGate; return { status: 200, body: ticketFor(request.pathname.split("/")[3], request.body.requestId ?? storedRequestId(concurrentLedger), "released", 2, null) }; } throw new Error(`unexpected concurrent request ${request.pathname}`); } });
  const firstAcquire = concurrent.acquire("anthropic-a"); const secondAcquire = concurrent.acquire("anthropic-a"); const [firstRecord, sameRecord] = await Promise.all([firstAcquire, secondAcquire]); assert.strictEqual(firstRecord, sameRecord); assert.equal(createCalls, 1);
  const completion = concurrent.complete(firstRecord); await new Promise((resolve) => setImmediate(resolve)); const laterAcquire = concurrent.acquire("anthropic-a"); assert.equal(createCalls, 1); completeReply(); await completion; const laterRecord = await laterAcquire; assert.notEqual(laterRecord.requestId, firstRecord.requestId); assert.equal(createCalls, 2);

  for (const state of ["queued", "offered"]) { let abortLedger = { schemaVersion: 1, tickets: {} }; const controller = new AbortController(); const cleanupCalls = []; const aborted = createAuthorityClient(config, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(abortLedger), writeLedger: async (next) => { abortLedger = structuredClone(next); }, wait: async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); }, request: async (request) => { cleanupCalls.push(request); if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === "/v1/tickets") return { status: 201, body: ticketFor("bbbbbbbb-0000-4000-8000-000000000000", request.body.requestId, state, 1, null) }; if (request.pathname.endsWith("/claim")) { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); } if (request.pathname.includes("/v1/tickets/") && !request.pathname.endsWith("/cancel")) return { status: 200, body: ticketFor("bbbbbbbb-0000-4000-8000-000000000000", storedRequestId(abortLedger), state, 1, null) }; if (request.pathname.endsWith("/cancel")) { assert.equal(request.signal?.aborted, false); return { status: 200, body: ticketFor("bbbbbbbb-0000-4000-8000-000000000000", storedRequestId(abortLedger), "cancelled", 2, null) }; } throw new Error(`unexpected abort request ${request.pathname}`); } });
    if (state === "offered") await assert.rejects(aborted.acquire("anthropic-a", controller.signal), { name: "AbortError" }); else { const pending = aborted.acquire("anthropic-a", controller.signal); const rejected = assert.rejects(pending, { name: "AbortError" }); await new Promise((resolve) => setImmediate(resolve)); controller.abort(); await rejected; } assert.equal(cleanupCalls.filter((entry) => entry.pathname.endsWith("/cancel")).length, 1); assert.deepEqual(abortLedger.tickets, {}); }

  let cancelLedger = { schemaVersion: 1, tickets: { "anthropic-a": { provider: "anthropic-a", requestId: oldRequestId, sessionId: "88888888-8888-4888-8888-888888888888", createdAtEpochMs: 1, ticket: ticketFor(oldTicketId, oldRequestId, "queued", 1, null), operation: { action: "cancel", operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", additions: {} } } } }; const cancelOperations = [];
  const cancelledRecovery = createAuthorityClient(config, { sessionId: "88888888-8888-4888-8888-888888888888", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(cancelLedger), writeLedger: async (next) => { cancelLedger = structuredClone(next); }, wait: async () => {}, request: async (request) => { if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === `/v1/tickets/${oldTicketId}`) return { status: 200, body: ticketFor(oldTicketId, oldRequestId, "queued", 1, null) }; if (request.pathname.endsWith("/cancel")) { cancelOperations.push(request.body.operationId); return { status: 200, body: ticketFor(oldTicketId, oldRequestId, "cancelled", 2, null) }; } if (request.pathname === "/v1/tickets") return { status: 201, body: ticketFor("dddddddd-0000-4000-8000-000000000000", request.body.requestId, "active", 1) }; throw new Error(`unexpected cancel recovery request ${request.pathname}`); } });
  await cancelledRecovery.acquire("anthropic-a"); assert.deepEqual(cancelOperations, ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);

  let staleLedger = { schemaVersion: 1, tickets: { stale: { provider: "anthropic-a", requestId: oldRequestId, sessionId: "88888888-8888-4888-8888-888888888888", createdAtEpochMs: 1, ticket: ticketFor(oldTicketId, oldRequestId, "active", 4) } } }; const staleCalls = [];
  const staleActive = createAuthorityClient(config, { sessionId: "88888888-8888-4888-8888-888888888888", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(staleLedger), writeLedger: async (next) => { staleLedger = structuredClone(next); }, wait: async () => {}, request: async (request) => { staleCalls.push(request); if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === `/v1/tickets/${oldTicketId}`) return { status: 200, body: ticketFor(oldTicketId, oldRequestId, "released", 5, null) }; if (request.pathname === "/v1/tickets") return { status: 201, body: ticketFor("eeeeeeee-0000-4000-8000-000000000000", request.body.requestId, "active", 1) }; throw new Error(`unexpected stale request ${request.pathname}`); } });
  const staleRecovered = await staleActive.acquire("anthropic-a"); assert.notEqual(staleRecovered.requestId, oldRequestId); assert.equal(staleCalls.filter((request) => request.pathname === `/v1/tickets/${oldTicketId}`).length, 1);

  const incomplete = createAuthorityClient(config, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => ({ schemaVersion: 1, tickets: {} }), writeLedger: async () => {}, request: async (request) => request.pathname === "/v1/health" ? { status: 200, body: healthBody } : { status: 201, body: { schemaVersion: 1, ticketId: oldTicketId, requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 1, lease } } });
  await assert.rejects(incomplete.acquire("anthropic-a"), /authority create response is invalid/);

  // An authority host whose clock trails the client returns enqueuedAtEpochMs < createdAtEpochMs
  // within its accepted skew window; the client must accept it rather than loop on every acquire.
  const skewed = createAuthorityClient(config, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => ({ schemaVersion: 1, tickets: {} }), writeLedger: async () => {}, wait: async () => {}, request: async (request) => request.pathname === "/v1/health" ? { status: 200, body: healthBody } : { status: 201, body: { schemaVersion: 1, ticketId: "cccccccc-0000-4000-8000-000000000000", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 1, createdAtEpochMs: 5_000, enqueuedAtEpochMs: 4_997, offeredAtEpochMs: 5_050, offerExpiresAtEpochMs: 5_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease } } });
  const skewedRecord = await skewed.acquire("anthropic-a"); assert.equal(skewedRecord.ticket.state, "active"); assert.ok(skewedRecord.ticket.enqueuedAtEpochMs < skewedRecord.ticket.createdAtEpochMs);

  let activeAbortLedger = { schemaVersion: 1, tickets: {} }; const activeAbortController = new AbortController(); const activeAbortCalls = [];
  const activeAbort = createAuthorityClient(config, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(activeAbortLedger), writeLedger: async (next) => { activeAbortLedger = structuredClone(next); }, request: async (request) => { activeAbortCalls.push(request); if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === "/v1/tickets") return { status: 201, body: ticketFor("ffffffff-0000-4000-8000-000000000000", request.body.requestId, "offered", 1, null) }; if (request.pathname.endsWith("/claim")) { activeAbortController.abort(); return { status: 200, body: ticketFor("ffffffff-0000-4000-8000-000000000000", storedRequestId(activeAbortLedger), "active", 2) }; } if (request.pathname.includes("/v1/tickets/") && !request.pathname.endsWith("/complete")) return { status: 200, body: ticketFor("ffffffff-0000-4000-8000-000000000000", storedRequestId(activeAbortLedger), "active", 2) }; if (request.pathname.endsWith("/complete")) { assert.equal(request.signal?.aborted, false); return { status: 200, body: ticketFor("ffffffff-0000-4000-8000-000000000000", storedRequestId(activeAbortLedger), "released", 3, null) }; } throw new Error(`unexpected active-abort request ${request.pathname}`); } });
  await assert.rejects(activeAbort.acquire("anthropic-a", activeAbortController.signal), { name: "AbortError" }); assert.equal(activeAbortCalls.filter((request) => request.pathname.endsWith("/complete")).length, 1); assert.equal(activeAbortCalls.filter((request) => request.pathname.endsWith("/cancel")).length, 0); assert.deepEqual(activeAbortLedger.tickets, {});

  const sharedDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "permit-shared-ledger-")); const sharedConfig = { ...config, statePath: path.join(sharedDirectory, "authority-client-tickets-v1.json") }; let sharedCreates = 0;
  try { const sharedRequest = async (request) => { if (request.pathname === "/v1/health") return { status: 200, body: healthBody }; if (request.pathname === "/v1/tickets") { sharedCreates++; return { status: 201, body: ticketFor(`11111111-0000-4000-8000-00000000000${sharedCreates}`, request.body.requestId, "active", 1) }; } throw new Error(`unexpected shared request ${request.pathname}`); }; const firstProcess = createAuthorityClient(sharedConfig, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", request: sharedRequest }); const secondProcess = createAuthorityClient(sharedConfig, { token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", request: sharedRequest }); await Promise.all([firstProcess.acquire("anthropic-a"), secondProcess.acquire("anthropic-a")]); const sessionFiles = (await fs.readdir(sessionLedgerDirectory(sharedConfig.statePath))).filter((name) => name.endsWith(".json")); const persisted = { tickets: Object.assign({}, ...await Promise.all(sessionFiles.map(async (name) => JSON.parse(await fs.readFile(path.join(sessionLedgerDirectory(sharedConfig.statePath), name), "utf8")).tickets))) }; assert.equal(sharedCreates, 2); assert.equal(sessionFiles.length, 2); assert.equal(Object.keys(persisted.tickets).length, 2); assert.equal(new Set(Object.keys(persisted.tickets)).size, 2); assert.ok(Object.keys(persisted.tickets).every((key) => key.includes(":"))); await assert.rejects(fs.stat(sharedConfig.statePath), { code: "ENOENT" }); } finally { await fs.rm(sharedDirectory, { recursive: true, force: true }); }
  const authorityClientSource = source.slice(source.indexOf("export function createAuthorityClient"), source.indexOf("async function acquireAuthority"));
  assert.doesNotMatch(authorityClientSource, /127\.0\.0\.1|spawn|fallback|ctx\.cwd/);
});

test("authority-client drops a pending renewal whose lease already ended instead of failing with request rejected", async () => {
  const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } };
  const sessionId = "88888888-8888-4888-8888-888888888888"; const oldRequestId = "66666666-6666-4666-8666-666666666666"; const oldTicketId = "77777777-7777-4777-8777-777777777777"; const newTicketId = "99999999-9999-4999-8999-999999999999";
  const lease = { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 3, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 };
  const ticket = (id, requestId, state, revision) => ({ schemaVersion: 1, ticketId: id, requestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: state === "released" ? 2_000 : null, terminalReason: state === "released" ? "released" : null, queueAhead: 0, lease: state === "active" ? lease : null });
  // What a renewal racing the completion left behind: the ticket is released, the renew still pending.
  let ledger = { schemaVersion: 1, tickets: { old: { provider: "anthropic-a", requestId: oldRequestId, sessionId, createdAtEpochMs: 1, ticket: ticket(oldTicketId, oldRequestId, "active", 12), operation: { action: "renew", operationId: "12121212-1212-4212-8212-121212121212", additions: { leaseId: lease.leaseId, generation: 1, renewSequence: 4 } } } } };
  const calls = [];
  const client = createAuthorityClient(config, { sessionId, token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {}, request: async (request) => {
    calls.push(request.pathname);
    if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
    if (request.pathname === `/v1/tickets/${oldTicketId}`) return { status: 200, body: ticket(oldTicketId, oldRequestId, "released", 13) };
    if (request.pathname.endsWith("/renew")) return { status: 409, body: { schemaVersion: 1, error: { code: "invalid_transition", message: "request rejected", retryable: false, retryAfterMs: null } } };
    if (request.pathname === "/v1/tickets") return { status: 201, body: ticket(newTicketId, request.body.requestId, "active", 1) };
    throw new Error(`unexpected request ${request.pathname}`);
  } });
  const record = await client.acquire("anthropic-a");
  assert.equal(record.ticket.ticketId, newTicketId);
  assert.equal(calls.filter((call) => call.endsWith("/renew")).length, 0);
});

test("authority-client rejoins the queue when its offer expires before the claim lands", async () => {
  const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } };
  const sessionId = "88888888-8888-4888-8888-888888888888"; const firstTicketId = "77777777-7777-4777-8777-777777777777"; const secondTicketId = "99999999-9999-4999-8999-999999999999";
  const lease = { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 };
  const ticket = (id, requestId, state, revision) => ({ schemaVersion: 1, ticketId: id, requestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: state === "offerExpired" ? 1_100 : null, terminalReason: state === "offerExpired" ? "offer_expired" : null, queueAhead: 0, lease: state === "active" ? lease : null });
  let ledger = { schemaVersion: 1, tickets: {} }; const requestIds = []; const calls = [];
  const client = createAuthorityClient(config, { sessionId, token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {}, request: async (request) => {
    calls.push(request.pathname);
    if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
    if (request.pathname === "/v1/tickets") { requestIds.push(request.body.requestId); return { status: 201, body: requestIds.length === 1 ? ticket(firstTicketId, request.body.requestId, "offered", 2) : ticket(secondTicketId, request.body.requestId, "active", 3) }; }
    // The offer lapsed while the claim was in flight: the revision moved and the ticket is terminal.
    if (request.pathname === `/v1/tickets/${firstTicketId}/claim`) return request.body.expectedRevision === 2 ? { status: 409, body: { schemaVersion: 1, error: { code: "stale_revision", message: "request rejected", retryable: false, retryAfterMs: null } } } : { status: 409, body: { schemaVersion: 1, error: { code: "invalid_transition", message: "request rejected", retryable: false, retryAfterMs: null } } };
    if (request.pathname === `/v1/tickets/${firstTicketId}`) return { status: 200, body: ticket(firstTicketId, requestIds[0], "offerExpired", 3) };
    throw new Error(`unexpected request ${request.pathname}`);
  } });
  const record = await client.acquire("anthropic-a");
  assert.equal(record.ticket.ticketId, secondTicketId);
  assert.equal(calls.filter((call) => call.endsWith("/claim")).length, 1);
});

test("authority-client discards retry state naming a ticket the authority no longer knows", async () => {
  const sessionId = "99999999-9999-4999-8999-999999999999";
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  // A lane term change or a compacted reclaim leaves the persisted ticket unknown to the authority.
  const staleTicketId = "77777777-7777-4777-8777-777777777777";
  const staleRequestId = "88888888-8888-4888-8888-888888888888";
  let ledger = { schemaVersion: 1, tickets: { [`${sessionId}:${staleRequestId}`]: { provider: "anthropic-a", requestId: staleRequestId, sessionId, createdAtEpochMs: 1_000, ticket: { schemaVersion: 1, ticketId: staleTicketId, requestId: staleRequestId, provider: "anthropic-a", state: "active", revision: 5, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 } } } } };
  const freshTicketId = "66666666-6666-4666-8666-666666666666";
  let freshRequestId; let staleLookups = 0; let creates = 0;
  const client = createAuthorityClient(config, {
    sessionId,
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname.includes(staleTicketId)) { staleLookups++; return { status: 404, body: { schemaVersion: 1, error: { code: "not_found", message: "ticket is unknown", retryable: false, retryAfterMs: null } } }; }
      if (request.pathname === "/v1/tickets") { creates++; freshRequestId = request.body.requestId; return { status: 201, body: { schemaVersion: 1, ticketId: freshTicketId, requestId: freshRequestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } }; }
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  assert.equal(record.ticket.ticketId, freshTicketId);
  assert.equal(record.ticket.state, "active");
  assert.equal(staleLookups, 1);
  assert.equal(creates, 1);
  assert.equal(Object.keys(ledger.tickets).includes(`${sessionId}:${staleRequestId}`), false);
});

test("authority-client acquires afresh, once, when the authority forgot a ticket this acquisition created", async () => {
  const sessionId = "99999999-1111-4999-8999-999999999999";
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  const ticketIds = ["11111111-2222-4222-8222-222222222222", "11111111-3333-4333-8333-333333333333", "11111111-4444-4444-8444-444444444444", "11111111-5555-4555-8555-555555555555", "11111111-6666-4666-8666-666666666666", "11111111-7777-4777-8777-777777777777"];
  const forgotten = { schemaVersion: 1, error: { code: "not_found", message: "ticket is unknown", retryable: false, retryAfterMs: null } };
  const run = async (states, notFoundBody = forgotten) => {
    let ledger = { schemaVersion: 1, tickets: {} }; let creates = 0; let lookups = 0;
    const client = createAuthorityClient(config, {
      sessionId, token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
      request: async (request) => {
        if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
        if (request.pathname === "/v1/tickets") {
          const state = states[creates] ?? "active"; const ticketId = ticketIds[creates++]; const queued = state === "queued"; const terminal = state === "cancelled";
          return { status: 201, body: { schemaVersion: 1, ticketId, requestId: request.body.requestId, provider: "anthropic-a", state, revision: 1, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: queued || terminal ? null : 2_050, offerExpiresAtEpochMs: queued || terminal ? null : 2_100, terminalAtEpochMs: terminal ? 2_050 : null, terminalReason: terminal ? "client_cancelled" : null, queueAhead: 0, lease: queued || terminal ? null : { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
        }
        // The machine slept: the queued ticket expired and the authority has since forgotten it.
        if (ticketIds.some((id) => request.pathname.includes(id))) { lookups++; return { status: 404, body: notFoundBody }; }
        throw new Error(`unexpected authority request ${request.pathname}`);
      },
    });
    return { result: await client.acquire("anthropic-a").then((record) => record, (error) => error), creates: () => creates, lookups: () => lookups, ledger: () => ledger };
  };
  const once = await run(["queued"]);
  assert.equal(once.result.ticket?.ticketId, ticketIds[1]);
  assert.equal(once.result.ticket.state, "active");
  assert.deepEqual([once.creates(), once.lookups()], [2, 1]);
  assert.equal(Object.keys(once.ledger().tickets).length, 1);
  // A second forgotten ticket in the same acquisition is a fault, not a loop.
  const twice = await run(["queued", "queued"]);
  assert.equal(twice.result?.response?.status, 404, "the second 404 must surface");
  assert.deepEqual([twice.creates(), twice.lookups()], [2, 2]);
  // A terminal ticket between two forgotten ones does not renew the single retry.
  const alternating = await run(["queued", "cancelled", "queued", "cancelled", "queued"]);
  assert.equal(alternating.result?.response?.status, 404, "the bound must hold across a terminal ticket");
  assert.deepEqual([alternating.creates(), alternating.lookups()], [3, 2]);
  // Only the authority's own not_found answer means the ticket is forgotten.
  for (const body of [{ ok: false, error: "not found" }, {}]) {
    const other = await run(["queued"], body);
    assert.equal(other.result?.response?.status, 404, "a 404 without not_found must surface");
    assert.deepEqual([other.creates(), other.lookups()], [1, 1]);
  }
});

test("authority-client discards a persisted record whose reused request id yields an unusable create response", async () => {
  const sessionId = "aaaa1111-9999-4999-8999-999999999999";
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  // The record carries no ticket and no pending operation, so only its persistence marks it stale.
  const staleRequestId = "cccc2222-8888-4888-8888-888888888888";
  let ledger = { schemaVersion: 1, tickets: { [`${sessionId}:${staleRequestId}`]: { provider: "anthropic-a", requestId: staleRequestId, sessionId, createdAtEpochMs: 1_000 } } };
  const freshTicketId = "dddd3333-6666-4666-8666-666666666666";
  let creates = 0; let rejectedOnce = false;
  const client = createAuthorityClient(config, {
    sessionId,
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") {
        creates++;
        // The reused request id replays a ticket whose identity no longer matches the record.
        if (request.body.requestId === staleRequestId) { rejectedOnce = true; return { status: 201, body: { schemaVersion: 1, ticketId: "eeee4444-5555-4555-8555-555555555555", requestId: "ffff5555-4444-4444-8444-444444444444", provider: "anthropic-a", state: "queued", revision: 1, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: null, offerExpiresAtEpochMs: null, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: null } }; }
        return { status: 201, body: { schemaVersion: 1, ticketId: freshTicketId, requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
      }
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  assert.equal(rejectedOnce, true);
  assert.equal(record.ticket.ticketId, freshTicketId);
  assert.equal(record.ticket.state, "active");
  assert.equal(creates, 2);
  assert.equal(Object.keys(ledger.tickets).includes(`${sessionId}:${staleRequestId}`), false);
});

test("authority-client keeps waiting through a refused create instead of aging into a rejected request", async () => {
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  const sessionId = "abab1111-9999-4999-8999-999999999999";
  // The waiting record is already older than the refresh threshold, as after a long session-limit wait.
  const agedRequestId = "abab2222-8888-4888-8888-888888888888";
  let ledger = { schemaVersion: 1, tickets: { [`${sessionId}:${agedRequestId}`]: { provider: "anthropic-a", requestId: agedRequestId, sessionId, createdAtEpochMs: Date.now() - 20_000 } } };
  const creates = [];
  const client = createAuthorityClient(config, {
    sessionId,
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") {
        creates.push({ requestId: request.body.requestId, createdAtEpochMs: request.body.createdAtEpochMs });
        // The authority refuses while this machine holds its full share of lane sessions, then
        // rejects outright any create whose timestamp has left its 30-second window.
        if (Date.now() - request.body.createdAtEpochMs > 30_000) return { status: 400, body: { schemaVersion: 1, error: { code: "invalid_request", message: "request rejected", retryable: false, retryAfterMs: null } } };
        if (creates.length === 1) return { status: 429, body: { schemaVersion: 1, error: { code: "principal_limit", message: "request rejected", retryable: true, retryAfterMs: 1_000 } } };
        return { status: 201, body: { schemaVersion: 1, ticketId: "abab3333-6666-4666-8666-666666666666", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: request.body.createdAtEpochMs, enqueuedAtEpochMs: request.body.createdAtEpochMs, offeredAtEpochMs: request.body.createdAtEpochMs, offerExpiresAtEpochMs: request.body.createdAtEpochMs + 100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: request.body.createdAtEpochMs + 100, renewSequence: 0, renewByEpochMs: request.body.createdAtEpochMs + 200, serverDeadlineEpochMs: request.body.createdAtEpochMs + 300 } } };
      }
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  assert.equal(record.ticket.state, "active");
  assert.equal(creates.length, 2);
  assert.equal(creates[0].requestId, agedRequestId);
  assert.notEqual(creates[1].requestId, agedRequestId);
  assert.ok(Date.now() - creates[1].createdAtEpochMs < 5_000);
  assert.deepEqual(Object.keys(ledger.tickets), [`${sessionId}:${creates[1].requestId}`]);
});

test("authority-client breaks a ledger lock left behind by a killed session", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "permit-stale-lock-"));
  const statePath = path.join(directory, "authority-client-tickets-v1.json");
  try {
    // A session killed mid-write leaves this directory behind and nothing else removes it.
    const sessionFile = sessionLedgerPath(statePath, "bbbb2222-7777-4777-8777-777777777777");
    await fs.mkdir(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
    await fs.mkdir(`${sessionFile}.lock`, { mode: 0o700 });
    await fs.utimes(`${sessionFile}.lock`, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    const config = {
      mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath,
      keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
      lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
    };
    const client = createAuthorityClient(config, {
      sessionId: "bbbb2222-7777-4777-8777-777777777777",
      token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      wait: async () => {},
      request: async (request) => {
        if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
        if (request.pathname === "/v1/tickets") return { status: 201, body: { schemaVersion: 1, ticketId: "9999aaaa-3333-4333-8333-333333333333", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
        throw new Error(`unexpected authority request ${request.pathname}`);
      },
    });
    const record = await client.acquire("anthropic-a");
    assert.equal(record.ticket.state, "active");
    assert.equal(JSON.parse(await fs.readFile(sessionFile, "utf8")).schemaVersion, 1);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("authority-client completes cleanly when its lease was already reclaimed", async () => {
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  let ledger = { schemaVersion: 1, tickets: {} };
  const client = createAuthorityClient(config, {
    sessionId: "cccc3333-2222-4222-8222-222222222222",
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") return { status: 201, body: { schemaVersion: 1, ticketId: "7777bbbb-1111-4111-8111-111111111111", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  // The authority reclaimed the lease while the request was still finishing.
  record.ticket = { ...record.ticket, state: "released", terminalReason: "operator_reconciled", terminalAtEpochMs: 3_000, lease: null };
  await client.complete(record);
  assert.equal(Object.keys(ledger.tickets).length, 0);
});

test("authority-client completes cleanly when the authority already compacted its ticket", async () => {
  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  let ledger = { schemaVersion: 1, tickets: {} }; let completes = 0;
  const client = createAuthorityClient(config, {
    sessionId: "cccc4444-2222-4222-8222-222222222222",
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") return { status: 201, body: { schemaVersion: 1, ticketId: "7777bbbb-1111-4111-8111-111111111111", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
      if (request.pathname.endsWith("/complete")) { completes++; return { status: 404, body: { schemaVersion: 1, error: { code: "not_found", message: "request rejected", retryable: false, retryAfterMs: null } } }; }
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  // The lease is still active locally, but the authority finished and compacted the ticket.
  await client.complete(record);
  assert.equal(completes, 1); assert.equal(Object.keys(ledger.tickets).length, 0);
  // The next acquire starts clean.
  assert.equal((await client.acquire("anthropic-a")).ticket.state, "active");
});

test("remote bypass is an explicit owner-only toggle that fails closed on invalid or expired state", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "claude-permit-bypass-"));
  try {
    const configFile = path.join(directory, "authority-client-v1.json");
    const file = bypassStatePath(configFile);
    assert.equal(file, path.join(directory, "authority-client-bypass-v1.json"));

    assert.deepEqual(readBypassState(file, 1_000, false), { enabled: false, source: "none" });

    writeBypassState(file, { since: 1_000, expiresAtEpochMs: null });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const standing = readBypassState(file, 2_000, false);
    assert.equal(standing.enabled, true); assert.equal(standing.source, "file"); assert.equal(standing.expiresAtEpochMs, null);

    writeBypassState(file, { since: 1_000, expiresAtEpochMs: 5_000, reason: "tailnet down" });
    assert.equal(readBypassState(file, 4_999, false).enabled, true);
    const lapsed = readBypassState(file, 5_000, false);
    assert.equal(lapsed.enabled, false); assert.equal(lapsed.expired, true);

    await fs.writeFile(file, "{ not json", { mode: 0o600 });
    assert.match(readBypassState(file, 1_000, false).invalid, /not JSON/);
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, enabled: true, since: 1_000, expiresAtEpochMs: null, extra: 1 }), { mode: 0o600 });
    assert.match(readBypassState(file, 1_000, false).invalid, /fields are invalid/);
    await fs.chmod(file, 0o644);
    assert.match(readBypassState(file, 1_000, false).invalid, /owner-only/);

    // The environment pin outranks any file state, including a group-readable one.
    assert.deepEqual(readBypassState(file, 1_000, true), { enabled: true, source: "environment" });

    clearBypassState(file);
    assert.deepEqual(readBypassState(file, 1_000, false), { enabled: false, source: "none" });
    clearBypassState(file);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test("bypass gates locally on the same lane ports and abandons a held shared lease without network", async () => {
  assert.match(source, /let bypassed = bypassState\(\)\.enabled; if \(mode\.mode === "authority-client" && !bypassed\)/);
  // A request moved off the authority by bypass falls through to the local gate in the same hook.
  assert.match(source, /!== "bypassed"\) return undefined; bypassed = true; \}/);
  assert.match(source, /mode\.lanes\[provider as keyof AuthorityClientConfig\["lanes"\]\]\.port : undefined/);
  // Bypass never loosens the local gate itself: it still acquires a local permit before the request.
  assert.match(source, /await acquire\(ctx, directory, port, provider, warm\); return undefined;/);

  const config = {
    mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json",
    keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false,
    lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } },
  };
  let ledger = { schemaVersion: 1, tickets: {} }; const paths = [];
  const client = createAuthorityClient(config, {
    sessionId: "99999999-9999-4999-8999-999999999999",
    token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      paths.push(request.pathname);
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") return { status: 201, body: { schemaVersion: 1, ticketId: "8888cccc-1111-4111-8111-111111111111", requestId: request.body.requestId, provider: "anthropic-a", state: "active", revision: 2, createdAtEpochMs: 2_000, enqueuedAtEpochMs: 2_001, offeredAtEpochMs: 2_050, offerExpiresAtEpochMs: 2_100, terminalAtEpochMs: null, terminalReason: null, queueAhead: 0, lease: { leaseId: "55555555-5555-4555-8555-555555555555", generation: 1, claimedAtEpochMs: 2_100, renewSequence: 0, renewByEpochMs: 2_200, serverDeadlineEpochMs: 2_300 } } };
      throw new Error(`unexpected authority request ${request.pathname}`);
    },
  });
  const record = await client.acquire("anthropic-a");
  const requestsBeforeAbandon = paths.length;
  await client.abandon(record);
  assert.equal(paths.length, requestsBeforeAbandon, "abandoning a lease must not reach the authority");
  assert.equal(Object.keys(ledger.tickets).length, 0);
  // The lane is free again for the next acquire once the toggle returns to shared mode.
  await client.acquire("anthropic-a");
  assert.equal(Object.keys(ledger.tickets).length, 1);
});

// Aborting a turn mid-acquisition is an ordinary outcome: the gate must not surface the abort
// rejection from the provider hook, and must not leave the waiting status pinned on screen.
test("aborting an acquisition clears the waiting status without surfacing an error", async () => {
  const statuses = [];
  const controller = new AbortController();
  const ctx = { signal: controller.signal, ui: { setStatus: (_key, value) => statuses.push(value), notify: () => {} } };
  const abortingClient = { acquire: async (_provider, signal) => { controller.abort(); await new Promise((resolve) => setImmediate(resolve)); throw Object.assign(new Error("permit acquisition aborted"), { name: "AbortError" }); }, cancel: async () => {} };
  await acquireAuthority(ctx, abortingClient, "anthropic-b");
  assert.deepEqual(statuses, ["Claude: waiting for shared permit...", undefined]);

  // A genuine gate fault still surfaces, and still releases the lifecycle for the next request.
  const failingClient = { acquire: async () => { throw new Error("authority health identity is invalid"); }, cancel: async () => {} };
  await assert.rejects(acquireAuthority({ ui: ctx.ui }, failingClient, "anthropic-b"), /authority health identity is invalid/);
  await acquireAuthority(ctx, abortingClient, "anthropic-b");
});

// Turning bypass on must free a request already waiting on an unreachable authority, not only
// requests that start afterwards, so a restarted or offline main server cannot strand this machine.
test("turning bypass on moves a request already waiting on the authority to local gating", async () => {
  const statuses = []; let detachedNow = false; let sawAbort = false;
  const controller = new AbortController();
  const ctx = { signal: controller.signal, ui: { setStatus: (_key, value) => statuses.push(value), notify: () => {} } };
  const waitingClient = { acquire: (_provider, signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { sawAbort = true; reject(Object.assign(new Error("permit acquisition aborted"), { name: "AbortError" })); }, { once: true }); }), cancel: async () => {} };
  const pending = acquireAuthority(ctx, waitingClient, "anthropic-a", () => detachedNow);
  // The mocked request has no transport handle; keep the event loop alive until the unreferenced watcher polls.
  let timeout;
  const deadline = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("bypass watcher did not detach within 5 seconds")), 5_000); });
  try {
    detachedNow = true;
    assert.equal(await Promise.race([pending, deadline]), "bypassed");
    assert.equal(sawAbort, true);
    assert.deepEqual(statuses, ["Claude: waiting for shared permit...", "Claude gate: ready (bypass)"]);
    // The lifecycle is released, so the next request is not blocked behind the detached one.
    assert.equal(await acquireAuthority(ctx, waitingClient, "anthropic-a", () => true), "bypassed");
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
});

test("authority-client retries a completion through a proxy error that carries no authority body", async () => {
  const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } };
  const lease = { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 };
  const ticket = (requestId, state, revision) => ({ schemaVersion: 1, ticketId: "22222222-2222-4222-8222-222222222222", requestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: state === "active" ? null : 2_000, terminalReason: state === "active" ? null : "released", queueAhead: 0, lease: state === "active" ? lease : null });
  let ledger = { schemaVersion: 1, tickets: {} }; let completes = 0;
  const client = createAuthorityClient(config, { sessionId: "99999999-9999-4999-8999-999999999999", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") return { status: 201, body: ticket(request.body.requestId, "active", 2) };
      if (request.pathname.endsWith("/complete")) return ++completes === 1 ? { status: 502, body: {} } : { status: 200, body: ticket(Object.values(ledger.tickets)[0].requestId, "released", 3) };
      throw new Error(`unexpected authority request ${request.pathname}`);
    } });
  const record = await client.acquire("anthropic-a");
  await client.complete(record);
  assert.equal(completes, 2); assert.deepEqual(ledger.tickets, {});
});

test("authority-client never lets a lease renewal overlap the completion of that lease", async () => {
  // The renewal timer kept firing while a completion was in flight. A renewal landing first made the completion stale;
  // the completion then read the ticket, and a second renewal answered before that read did. The read came back one
  // revision behind the renewal, failed validation, and ended the turn with "authority ticket identity is invalid".
  const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } };
  const gate = () => { let open; const promise = new Promise((resolve) => { open = resolve; }); return { promise, open }; };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  let revision = 3; let renewSequence = 0; let state = "active"; let requestId; let renews = 0; let gets = 0;
  const firstRenewAnswer = gate(); const getAnswer = gate();
  const ticket = () => ({ schemaVersion: 1, ticketId: "22222222-2222-4222-8222-222222222222", requestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: state === "active" ? null : 2_000, terminalReason: state === "active" ? null : "released", queueAhead: 0, lease: state === "active" ? { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, claimedAtEpochMs: 1_100, renewSequence, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 } : null });
  const stale = { status: 409, body: { schemaVersion: 1, error: { code: "stale_revision", message: "request rejected", retryable: false, retryAfterMs: null } } };
  let ledger = { schemaVersion: 1, tickets: {} };
  const client = createAuthorityClient(config, { sessionId: "99999999-9999-4999-8999-999999999999", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") { requestId = request.body.requestId; return { status: 201, body: ticket() }; }
      if (request.pathname === "/v1/tickets/22222222-2222-4222-8222-222222222222") { gets++; const answer = ticket(); await getAnswer.promise; return { status: 200, body: answer }; }
      if (request.pathname.endsWith("/renew")) { if (request.body.expectedRevision !== revision) return stale; revision++; renewSequence = request.body.renewSequence; const answer = ticket(); if (++renews === 1) await firstRenewAnswer.promise; return { status: 200, body: answer }; }
      if (request.pathname.endsWith("/complete")) { if (request.body.expectedRevision !== revision) return stale; revision++; state = "released"; return { status: 200, body: ticket() }; }
      throw new Error(`unexpected authority request ${request.pathname}`);
    } });
  const record = await client.acquire("anthropic-a");
  const firstRenewal = client.renew(record); await settle();
  const completion = client.complete(record); await settle();
  firstRenewAnswer.open(); await firstRenewal; await settle();
  await client.renew(record); getAnswer.open();
  await completion;
  assert.equal(state, "released"); assert.equal(renews, 1); assert.equal(gets, 0); assert.deepEqual(ledger.tickets, {});
  // Bypass must still reach a completion that waits on a renewal the authority never answers.
  const hung = gate(); renews = 0; revision = 3; renewSequence = 0; state = "active"; ledger = { schemaVersion: 1, tickets: {} };
  const stuck = createAuthorityClient(config, { sessionId: "88888888-8888-4888-8888-888888888888", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } };
      if (request.pathname === "/v1/tickets") { requestId = request.body.requestId; return { status: 201, body: ticket() }; }
      if (request.pathname.endsWith("/renew")) { renews++; await hung.promise; return stale; }
      throw new Error(`unexpected authority request ${request.pathname}`);
    } });
  const held = await stuck.acquire("anthropic-a"); void stuck.renew(held).catch(() => {}); await settle();
  const bypass = new AbortController(); const waiting = stuck.complete(held, undefined, bypass.signal); await settle(); bypass.abort();
  await assert.rejects(waiting, (error) => error.name === "AbortError"); assert.equal(renews, 1);
});

test("authority-client finishes a completion across a lane that degrades and restarts mid-request", async () => {
  const config = { mode: "authority-client", origin: "https://authority.example", expectedAuthorityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", installationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", statePath: "/unused/authority-client-tickets-v1.json", keychain: { permitMutate: { service: "test", account: "permit" }, snapshotRead: { service: "test", account: "snapshot" }, allowancePublish: { service: "test", account: "allowance" } }, monitorSource: "authority", publisherEnabled: false, lanes: { "anthropic-a": { port: 8791, accountBindingId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, "anthropic-b": { port: 8792, accountBindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, "anthropic-c": { port: 8793, accountBindingId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } };
  const lease = { leaseId: "44444444-4444-4444-8444-444444444444", generation: 1, claimedAtEpochMs: 1_100, renewSequence: 0, renewByEpochMs: 1_200, serverDeadlineEpochMs: 1_300 };
  const ticket = (requestId, state, revision) => ({ schemaVersion: 1, ticketId: "22222222-2222-4222-8222-222222222222", requestId, provider: "anthropic-a", state, revision, createdAtEpochMs: 1_000, enqueuedAtEpochMs: 1_001, offeredAtEpochMs: 1_050, offerExpiresAtEpochMs: 1_100, terminalAtEpochMs: ["active", "uncertain"].includes(state) ? null : 2_000, terminalReason: ["active", "uncertain"].includes(state) ? null : "released", queueAhead: 0, lease: ["active", "uncertain"].includes(state) ? lease : null });
  // The lane degrades while the completion is in flight, answers non-retryable 503, exits, and
  // launchd restarts it. The restart quarantines the live lease as uncertain at the next revision.
  const degraded = { status: 503, body: { schemaVersion: 1, error: { code: "authority_degraded", message: "request rejected", retryable: false, retryAfterMs: null } } };
  let ledger = { schemaVersion: 1, tickets: {} }; let completes = 0; let healthChecks = 0; const requestId = () => Object.values(ledger.tickets)[0].requestId;
  const client = createAuthorityClient(config, { sessionId: "99999999-9999-4999-8999-999999999999", token: async () => "token-id.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", readLedger: async () => structuredClone(ledger), writeLedger: async (next) => { ledger = structuredClone(next); }, wait: async () => {},
    request: async (request) => {
      if (request.pathname === "/v1/health") return ++healthChecks === 1 ? { status: 200, body: { schemaVersion: 1, protocolVersion: 2, authorityId: config.expectedAuthorityId, instanceId: "33333333-3333-4333-8333-333333333333", provider: "anthropic-a", port: 8791, stateSchemaVersion: 2, status: "ready" } } : degraded;
      if (request.pathname === "/v1/tickets") return { status: 201, body: ticket(request.body.requestId, "active", 3) };
      if (request.pathname === "/v1/tickets/22222222-2222-4222-8222-222222222222") return { status: 200, body: ticket(requestId(), "uncertain", 4) };
      if (request.pathname.endsWith("/complete")) {
        completes++;
        if (completes === 1) return degraded;
        if (request.body.expectedRevision !== 4) return { status: 409, body: { schemaVersion: 1, error: { code: "stale_revision", message: "request rejected", retryable: false, retryAfterMs: null } } };
        return { status: 200, body: ticket(requestId(), "released", 5) };
      }
      throw new Error(`unexpected authority request ${request.pathname}`);
    } });
  const record = await client.acquire("anthropic-a");
  await client.complete(record);
  assert.equal(completes, 3); assert.deepEqual(ledger.tickets, {});
});

test("an overloaded reply is reported without waiting, before the permit release and before any bypass read", () => {
  assert.match(source, /pi\.on\("message_end", async \(event, ctx\) => \{ const overloaded = authorityClient \? providerOverload\(event\.message\) : undefined; if \(overloaded && [^;]*!bypassState\(\)\.enabled\) void authorityClient!\.reportOverload\([^;]*"message"\); if \(!activePermit/);
  assert.match(source, /if \(status === 529 && warmed && authorityClient && activePermit\.kind === "authority"\) void authorityClient\.reportOverload\(warmed\.provider, warmed\.model, "warm"\);/);
});
