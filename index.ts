// Shared local concurrency gate and authenticated shared-authority client for direct Anthropic-family providers in Pi.
// It gates requests before provider transport, never proxies traffic or rewrites payloads.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_HOST, localAuthorization } from "./local-request-auth.mjs";

const DEFAULT_PORTS: Record<string, number> = { anthropic: 8790, "anthropic-a": 8791, "anthropic-b": 8792, "anthropic-c": 8793 };
const AUTHORITY_PROVIDERS = ["anthropic-a", "anthropic-b", "anthropic-c"] as const;
const RETIRED_PROVIDER = "anthropic-d";
const RETIRED_PORT = 8794;
const DISABLED = process.env.CLAUDE_PERMIT_GATE_DISABLE === "1" || process.env.ANTHROPIC_PERMIT_GATE_DISABLE === "1";
const VERBOSE = process.env.CLAUDE_PERMIT_GATE_VERBOSE === "1" || process.env.ANTHROPIC_PERMIT_GATE_VERBOSE === "1";
const RETRY_MS = positiveEnvInt("CLAUDE_PERMIT_GATE_ACQUIRE_RETRY_MS", "ANTHROPIC_PERMIT_GATE_ACQUIRE_RETRY_MS", 500, 10);
// How long the authority token read from the Keychain is kept in memory. 0, or a value that is not a number, reads it
// before every request and never sends a refused request again, as before v0.4.24. A kept token past half this age is
// read again in the background, so a request never waits on the Keychain once the process has a token. Reading it runs
// /usr/bin/security, a process start that took up to 6.3 s on albot under memory pressure on 2026-11-21.
const TOKEN_CACHE_MS = Math.max(0, Number(process.env.CLAUDE_PERMIT_GATE_TOKEN_CACHE_MS ?? 900_000) || 0);
// How long a lane's validated health answer is kept in memory. Every acquisition used to ask for it first, one round
// trip before the create: a median of 17 ms on the authority's own network and 32 ms from a remote machine, measured
// 2026-11-20 on 17,000 acquisitions. 0, or a value that is not a number, asks before every acquisition, as before v0.4.28.
const HEALTH_CACHE_MS = Math.max(0, Number(process.env.CLAUDE_PERMIT_GATE_HEALTH_CACHE_MS ?? 60_000) || 0);
// A waiting acquisition holds one await call open on the authority instead of polling every RETRY_MS, and asks the
// authority to claim its offer on its behalf, in the create and in the await. Both are on by default; 0 turns each off
// without a new release. A lane that does not advertise ticket-await is polled as before, and an older lane ignores the
// claim header and answers offered, which the client then claims itself.
const TICKET_AWAIT = process.env.CLAUDE_PERMIT_GATE_TICKET_AWAIT !== "0";
// Retry state is one file per session; 0 returns to the one shared file of v0.4.30 without a new release.
const SESSION_LEDGER = process.env.CLAUDE_PERMIT_GATE_SESSION_LEDGER !== "0";
const CLAIM_ON_OFFER = process.env.CLAUDE_PERMIT_GATE_CLAIM_ON_OFFER !== "0";
const AWAIT_MS = 20_000;
// Automatic bypass (createAutoBypass). How long the authority must stay unreachable before this machine gates
// locally; 0 turns automatic bypass off. Isolated 5 s timeouts are routine on the tailnet and must never detach.
const AUTO_BYPASS_AFTER_MS = Math.max(0, Number(process.env.CLAUDE_PERMIT_GATE_AUTO_BYPASS_AFTER_MS ?? 20_000) || 0);
const AUTO_BYPASS_TTL_MS = 10 * 60_000;
const AUTO_RETURN_PROBE_MS = 10_000;
const AUTO_RETURN_HEALTHY_PROBES = 3;
const AUTO_RETURN_PROBE_TIMEOUT_MS = 5_000;
// Failures further apart than this do not form one outage. A live retry loop fails at least once a minute (connect
// deadline plus retry delay), so a longer gap means the machine slept or sat idle, and the streak starts over.
const AUTO_BYPASS_MAX_GAP_MS = 90_000;
// The authority host runs the authority's lane jobs on the same loopback ports a bypass would give to local daemons.
// A bypass there would either queue against the authority with the wrong protocol or take a port the authority needs
// to restart, so the authority host never detaches on its own. bootstrap-client.mjs uses the same lane job labels.
export function isAuthorityHost(home = os.homedir()): boolean { return AUTHORITY_PROVIDERS.some((provider) => fs.existsSync(path.join(home, "Library/LaunchAgents", `com.longweekendprojects.claude-permit-lane.${provider}.plist`))); }
const WARNING_ATTEMPTS = positiveEnvInt("CLAUDE_PERMIT_GATE_ACQUIRE_WARNING_ATTEMPTS", "ANTHROPIC_PERMIT_GATE_ACQUIRE_WARNING_ATTEMPTS", 600, 1);
const SPAWN_BACKOFF_MS = positiveEnvInt("CLAUDE_PERMIT_GATE_SPAWN_BACKOFF_MS", "ANTHROPIC_PERMIT_GATE_SPAWN_BACKOFF_MS", 1000, 100);
const MAX_SPAWN_BACKOFF_MS = positiveEnvInt("CLAUDE_PERMIT_GATE_MAX_SPAWN_BACKOFF_MS", "ANTHROPIC_PERMIT_GATE_MAX_SPAWN_BACKOFF_MS", 30000, SPAWN_BACKOFF_MS);
const INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTOCOL_VERSION = 1;
const AUTHORITY_PROTOCOL_VERSION = 2;
const UNAVAILABLE_HEALTH = "health is unavailable or invalid";

function positiveEnvInt(name: string, legacy: string, fallback: number, minimum: number): number {
  const parsed = Number.parseInt(process.env[name] ?? process.env[legacy] ?? "", 10);
  return Number.isFinite(parsed) ? Math.max(minimum, parsed) : fallback;
}
type ProviderPortConfig =
  | { kind: "valid"; ports: Map<string, number> }
  | { kind: "invalid"; blockedProviders: Set<string>; reason: string };

export function parseProviderPorts(value: string | undefined): ProviderPortConfig {
  if (value === undefined || value.trim() === "") return { kind: "valid", ports: new Map(Object.entries(DEFAULT_PORTS)) };
  const entries = value.split(",");
  const fields = entries.map((entry) => entry.split(":").map((part) => part.trim()));
  const ports = new Map<string, number>();
  for (const [index, parts] of fields.entries()) {
    const [provider, rawPort] = parts;
    const port = /^\d+$/.test(rawPort ?? "") ? Number(rawPort) : NaN;
    if (parts.length !== 2 || !provider || !Number.isInteger(port) || port < 1 || port > 65535 || ports.has(provider)) {
      const blockedProviders = new Set([...Object.keys(DEFAULT_PORTS), ...fields.map(([name]) => name).filter(Boolean)]);
      const entry = entries[index].trim();
      return { kind: "invalid", blockedProviders, reason: `Invalid CLAUDE_PERMIT_GATE_PROVIDER_PORTS entry: ${entry ? JSON.stringify(entry) : "(empty entry)"}` };
    }
    ports.set(provider, port);
  }
  return { kind: "valid", ports };
}

function invalidLocalConfigMessage(reason: string): string {
  return `${reason}. Fix CLAUDE_PERMIT_GATE_PROVIDER_PORTS and restart Pi, or restart Pi with CLAUDE_PERMIT_GATE_DISABLE=1 to bypass the gate.`;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Remote bypass. A client machine that leaves the authority's network cannot reach the shared
// authority at all, so every provider request would block until the network returns. Bypass
// switches this machine to its own local daemon pool for the same lane ports, gating concurrency
// locally instead of sharing it. The operator can set it, and the gate sets it on its own when the
// authority stops answering (see createAutoBypass). While it is on, the other machines cannot see
// this machine's usage, so the account can run more requests than the authority allows; the
// operator accepted that on 2026-12-02. It is read per request so a change needs no restart.
export type BypassState = { enabled: boolean; source: "environment" | "file" | "none"; since?: number; expiresAtEpochMs?: number | null; reason?: string; expired?: boolean; invalid?: string };
const BYPASS_ENVIRONMENT = process.env.CLAUDE_PERMIT_GATE_BYPASS === "1";
export function bypassStatePath(configFile: string): string { return path.join(path.dirname(configFile), "authority-client-bypass-v1.json"); }
export function readBypassState(file: string, now = Date.now(), environmentBypass = BYPASS_ENVIRONMENT): BypassState {
  if (environmentBypass) return { enabled: true, source: "environment" };
  let stat: fs.Stats; let raw: string;
  try { stat = fs.statSync(file); raw = fs.readFileSync(file, "utf8"); } catch { return { enabled: false, source: "none" }; }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) return { enabled: false, source: "file", invalid: "bypass state must be an owner-only regular file" };
  let parsed: unknown; try { parsed = JSON.parse(raw); } catch { return { enabled: false, source: "file", invalid: "bypass state is not JSON" }; }
  if (!isRecord(parsed) || !hasOnlyKeys(parsed, ["schemaVersion", "enabled", "since", "expiresAtEpochMs", "reason"]) || parsed.schemaVersion !== 1 || typeof parsed.enabled !== "boolean" || !Number.isSafeInteger(parsed.since) || (parsed.expiresAtEpochMs !== null && !Number.isSafeInteger(parsed.expiresAtEpochMs)) || (parsed.reason !== undefined && typeof parsed.reason !== "string")) return { enabled: false, source: "file", invalid: "bypass state fields are invalid" };
  const expiresAtEpochMs = parsed.expiresAtEpochMs as number | null;
  const expired = expiresAtEpochMs !== null && now >= expiresAtEpochMs;
  return { enabled: parsed.enabled && !expired, source: "file", since: parsed.since as number, expiresAtEpochMs, reason: parsed.reason as string | undefined, expired };
}
export function writeBypassState(file: string, state: { since: number; expiresAtEpochMs: number | null; reason?: string }): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ schemaVersion: 1, enabled: true, since: state.since, expiresAtEpochMs: state.expiresAtEpochMs, ...(state.reason ? { reason: state.reason } : {}) });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${payload}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
export function clearBypassState(file: string): void { fs.rmSync(file, { force: true }); }
function describeBypass(state: BypassState): string {
  if (state.source === "environment") return "on for this process (CLAUDE_PERMIT_GATE_BYPASS=1)";
  if (state.invalid) return `off; ${state.invalid}`;
  if (state.expired) return "off; the bypass window expired";
  if (!state.enabled) return "off; this machine shares the authority pool";
  if (isAutomaticBypass(state)) return "on automatically because the main server stopped answering; this machine gates locally and rejoins the authority pool once the main server answers again";
  const expiry = state.expiresAtEpochMs ? ` until ${new Date(state.expiresAtEpochMs).toISOString()}` : " with no expiry";
  return `on${expiry}; this machine gates locally and does not share the authority pool`;
}
// Automatic bypass. On 2026-11-30 aviary could not reach the main server for 13 hours, and every
// Claude request there waited the whole time. Now a process that sees the authority stay unreachable
// writes the same bypass file with AUTO_BYPASS_REASON, which older gate versions and the lane
// monitor already read as an ordinary bypass. Every authority-client process then probes the
// authority's health and removes that file once every lane has answered for a sustained period.
// The file carries an expiry that probes extend while the authority stays down, so a machine with no
// live process to remove it rejoins the authority on its own. It never replaces or removes a bypass
// the operator set, and an operator who turns bypass on or off takes over from it.
export const AUTO_BYPASS_REASON = "automatic: main server unreachable";
export function isAutomaticBypass(state: BypassState): boolean { return state.source === "file" && state.enabled && state.reason === AUTO_BYPASS_REASON; }
export type AutoBypassOptions = {
  file: string;
  // One bounded health check per lane; true only for a valid answer from this authority.
  probe: () => Promise<boolean>;
  now?: () => number;
  // Unreachable this long, over at least two failures with no answer between them, detaches. 0 turns detaching off.
  afterMs?: number;
  ttlMs?: number;
  // Consecutive healthy probes needed to rejoin. On 2026-12-01 aviary's link came up for 5 to 10 s between outages.
  healthyProbes?: number;
  log?: (message: string) => void;
};
export function createAutoBypass(options: AutoBypassOptions) {
  const now = options.now ?? Date.now; const afterMs = options.afterMs ?? AUTO_BYPASS_AFTER_MS; const ttlMs = options.ttlMs ?? AUTO_BYPASS_TTL_MS; const needed = options.healthyProbes ?? AUTO_RETURN_HEALTHY_PROBES; const log = options.log ?? (() => {});
  let unreachableSince: number | undefined; let lastFailure = 0; let failures = 0; let healthy = 0; let lastProbe = 0; let probing = false;
  const write = (since: number, at: number) => writeBypassState(options.file, { since, expiresAtEpochMs: at + ttlMs, reason: AUTO_BYPASS_REASON });
  // Any answer from the authority resets the streak, so a lane restart or a wake from sleep, which
  // costs a few seconds or one reset connection, never detaches the machine.
  const observe = (reachable: boolean) => {
    if (reachable) { unreachableSince = undefined; failures = 0; return; }
    if (afterMs <= 0) return;
    const at = now(); if (at - lastFailure > AUTO_BYPASS_MAX_GAP_MS) { unreachableSince = undefined; failures = 0; } lastFailure = at; unreachableSince ??= at; failures++;
    if (failures < 2 || at - unreachableSince < afterMs) return;
    unreachableSince = undefined; failures = 0;
    try { if (readBypassState(options.file, at).enabled) return; write(at, at); healthy = 0; log("Claude permit gate: the main server stopped answering; this machine now gates Claude locally"); } catch {}
  };
  const tick = async () => {
    if (probing) return; const state = readBypassState(options.file, now());
    if (!isAutomaticBypass(state)) { healthy = 0; return; }
    probing = true; let ok = false; try { ok = await options.probe(); } catch {} finally { probing = false; }
    const at = now(); const current = readBypassState(options.file, at);
    // The file may have changed during the probe; act only on the same automatic bypass.
    if (!isAutomaticBypass(current) || current.since !== state.since) { healthy = 0; return; }
    // Healthy probes must be consecutive in time too; a gap such as a sleep starts the count over.
    if (at - lastProbe > AUTO_BYPASS_MAX_GAP_MS) healthy = 0; lastProbe = at;
    if (ok) { healthy++; if (healthy < needed) return; healthy = 0; try { clearBypassState(options.file); log("Claude permit gate: the main server answers again; this machine shares the authority pool again"); } catch {} return; }
    healthy = 0;
    if (current.expiresAtEpochMs != null && current.expiresAtEpochMs - at < ttlMs / 2) { try { write(current.since!, at); } catch {} }
  };
  return { observe, tick };
}
// Turning bypass on must reach requests that are already waiting on the authority. Each Pi session
// rereads the bypass file before a new request, but a request already queued or retrying against an
// unreachable host would otherwise keep waiting for the host to return. The watcher polls the same
// file while a shared acquisition or completion is in flight and aborts it with a distinct reason,
// so the caller can move the request to local gating instead of treating it as a cancelled turn.
const BYPASS_POLL_MS = 1_000;
class BypassDetachError extends Error { constructor() { super("bypass detached this machine from the authority"); this.name = "BypassDetach"; } }
function watchBypass(detached: (() => boolean) | undefined, signal?: AbortSignal) {
  const controller = new AbortController(); const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward(); else signal?.addEventListener("abort", forward, { once: true });
  const timer = detached ? setInterval(() => { if (!controller.signal.aborted && detached()) controller.abort(new BypassDetachError()); }, BYPASS_POLL_MS) : undefined; timer?.unref?.();
  return { signal: controller.signal, detachedByBypass: () => controller.signal.reason instanceof BypassDetachError, stop: () => { if (timer) clearInterval(timer); signal?.removeEventListener("abort", forward); } };
}
function abortError() { return Object.assign(new Error("permit acquisition aborted"), { name: "AbortError" }); }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function isAborted(signal?: AbortSignal) { return signal?.aborted === true; }
// A session reload or replacement makes Pi's ctx throw on every read. A request still waiting for a permit then counts as aborted.
function requestContext(ctx: any) { const ui = ctx.ui; const cwd = ctx.cwd; return { ui, cwd, get signal(): AbortSignal | undefined { try { return ctx.signal; } catch { return AbortSignal.abort(); } } }; }
function isUuid(value: unknown): value is string { return typeof value === "string" && INSTANCE_ID_PATTERN.test(value); }
function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (isAborted(signal)) { reject(abortError()); return; }
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); done(abortError()); };
    function done(error?: Error) { signal?.removeEventListener("abort", abort); error ? reject(error) : resolve(); }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// Local H1 transport and recovery remain deliberately separate from authority-client transport.
type DaemonRecovery = { failures: number; nextSpawnAt: number; lastError?: string };
const daemonRecovery = new Map<number, DaemonRecovery>();
function recoveryFor(port: number): DaemonRecovery { const state = daemonRecovery.get(port) ?? { failures: 0, nextSpawnAt: 0 }; daemonRecovery.set(port, state); return state; }
function recoveryMessage(port: number): string | undefined { return daemonRecovery.get(port)?.lastError; }
function clearRecovery(port: number) { daemonRecovery.delete(port); }
const COMPATIBILITIES = ["current", "legacy", "incompatible", "invalidOrUnavailable"] as const;
export type DaemonCompatibility = (typeof COMPATIBILITIES)[number];
type HealthRecord = Record<string, unknown>;
type DaemonProvenance = { instanceId: string; provider: string; protocolVersion: number };
export type DaemonHealthClassification = { compatibility: DaemonCompatibility; health?: HealthRecord; diagnostic: string };
export type EnsureDaemonResult = DaemonHealthClassification & { spawned: boolean };
type HealthProbe = (signal?: AbortSignal) => Promise<unknown>;
type SpawnedDaemon = { once(event: string, listener: (...args: any[]) => void): unknown; unref(): unknown };
type EnsureDaemonOptions = { signal?: AbortSignal; probe?: HealthProbe; spawnDaemon?: (directory: string, port: number, provider: string) => SpawnedDaemon };
function isHealthRecord(value: unknown): value is HealthRecord { return isRecord(value); }
function isCompatibleHealth(result: DaemonHealthClassification): boolean { return result.compatibility === "current" || result.compatibility === "legacy"; }
export function classifyDaemonHealth(health: unknown, expectedProvider: string): DaemonHealthClassification {
  if (!isHealthRecord(health)) return { compatibility: "invalidOrUnavailable", diagnostic: UNAVAILABLE_HEALTH };
  if (health.ok !== true) return { compatibility: "invalidOrUnavailable", health, diagnostic: UNAVAILABLE_HEALTH };
  const hasProvider = health.provider !== undefined; const hasProtocol = health.protocolVersion !== undefined; const hasInstanceId = health.instanceId !== undefined;
  if (hasProvider && typeof health.provider !== "string") return { compatibility: "invalidOrUnavailable", health, diagnostic: "health provider is invalid" };
  if (hasProtocol && typeof health.protocolVersion !== "number") return { compatibility: "invalidOrUnavailable", health, diagnostic: "health protocol version is invalid" };
  if (hasInstanceId && !isUuid(health.instanceId)) return { compatibility: "invalidOrUnavailable", health, diagnostic: "health instance identity is invalid" };
  if (hasProvider && health.provider !== expectedProvider) return { compatibility: "incompatible", health, diagnostic: `provider ${JSON.stringify(health.provider)} does not match expected ${JSON.stringify(expectedProvider)}` };
  if (hasProtocol && health.protocolVersion !== PROTOCOL_VERSION) return { compatibility: "incompatible", health, diagnostic: `protocol ${health.protocolVersion} is unsupported; expected ${PROTOCOL_VERSION}` };
  if (!hasProvider || !hasProtocol || !hasInstanceId) return { compatibility: "legacy", health, diagnostic: "health omits provider, protocol, or instance identity; restart when idle" };
  return { compatibility: "current", health, diagnostic: "provider, protocol, and instance identity match" };
}
function getJson<T = any>(port: number, pathname = "/health", timeoutMs = 1000, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false; let req: ReturnType<typeof http.get> | undefined;
    const finish = (value: T | undefined) => { if (settled) return; settled = true; signal?.removeEventListener("abort", abort); resolve(value); };
    const abort = () => { req?.destroy(); finish(undefined); };
    if (signal?.aborted) { finish(undefined); return; }
    signal?.addEventListener("abort", abort, { once: true });
    req = http.get(`http://${LOCAL_HOST}:${port}${pathname}`, { timeout: timeoutMs }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; }); res.on("error", () => finish(undefined)); res.on("end", () => { try { finish(text ? JSON.parse(text) : undefined); } catch { finish(undefined); } });
    });
    req.on("timeout", () => { req?.destroy(); finish(undefined); }); req.on("error", () => finish(undefined));
  });
}
function postJson<T = any>(port: number, pathname: string, body: any, timeoutMs = 7200000, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const payload = JSON.stringify(body ?? {});
    const authorization = localAuthorization();
    const req = http.request(`http://${LOCAL_HOST}:${port}${pathname}`, { method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...(authorization ? { authorization } : {}) } }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; }); res.on("end", () => { try { resolve(text ? JSON.parse(text) : {}); } catch (error) { reject(error); } });
    });
    req.on("error", reject); const abort = () => { reject(abortError()); req.destroy(); }; signal?.addEventListener("abort", abort, { once: true });
    req.on("timeout", () => req.destroy(new Error("permit acquire timed out"))); req.on("close", () => signal?.removeEventListener("abort", abort)); req.end(payload);
  });
}
function laneForProvider(provider: string): string | undefined { return provider.match(/^anthropic-([a-c])$/)?.[1]; }
function daemonEnv(port: number, provider: string): NodeJS.ProcessEnv {
  const lane = laneForProvider(provider)?.toUpperCase(); const laneValue = (suffix: string) => lane ? process.env[`CLAUDE_LANE_${lane}_${suffix}`] : undefined;
  return { ...process.env, CLAUDE_PERMIT_GATE_PORT: String(port), CLAUDE_PERMIT_GATE_PROVIDER: provider, CLAUDE_PERMIT_GATE_MAX: laneValue("MAX") ?? process.env.CLAUDE_PERMIT_GATE_MAX ?? process.env.ANTHROPIC_PERMIT_GATE_MAX ?? "2", CLAUDE_PERMIT_GATE_START: laneValue("START") ?? process.env.CLAUDE_PERMIT_GATE_START ?? process.env.ANTHROPIC_PERMIT_GATE_START ?? "2", CLAUDE_PERMIT_GATE_MIN: laneValue("MIN") ?? process.env.CLAUDE_PERMIT_GATE_MIN ?? process.env.ANTHROPIC_PERMIT_GATE_MIN ?? "1", CLAUDE_PERMIT_GATE_COOLDOWN_MS: laneValue("COOLDOWN_MS") ?? process.env.CLAUDE_PERMIT_GATE_COOLDOWN_MS ?? process.env.ANTHROPIC_PERMIT_GATE_COOLDOWN_MS ?? "20000", CLAUDE_PERMIT_GATE_MAX_COOLDOWN_MS: laneValue("MAX_COOLDOWN_MS") ?? process.env.CLAUDE_PERMIT_GATE_MAX_COOLDOWN_MS ?? process.env.ANTHROPIC_PERMIT_GATE_MAX_COOLDOWN_MS ?? "60000", CLAUDE_PERMIT_GATE_INCREASE_AFTER_MS: laneValue("INCREASE_AFTER_MS") ?? process.env.CLAUDE_PERMIT_GATE_INCREASE_AFTER_MS ?? process.env.ANTHROPIC_PERMIT_GATE_INCREASE_AFTER_MS ?? "120000", CLAUDE_PERMIT_GATE_PERMIT_TTL_MS: laneValue("PERMIT_TTL_MS") ?? process.env.CLAUDE_PERMIT_GATE_PERMIT_TTL_MS ?? process.env.ANTHROPIC_PERMIT_GATE_PERMIT_TTL_MS ?? "300000" };
}
// The daemon must run under Node. Inside a compiled host such as Pi-Bolt, process.execPath is the
// agent binary itself: spawning it with the daemon path starts a new agent session, which loads this
// gate and spawns again, without end. Use process.execPath only when it is Node, else Node from PATH.
export function resolveNodeBinary(execPath = process.execPath, searchPath = process.env.PATH ?? ""): string {
  const isNode = (file: string) => /^node(\.exe)?$/i.test(path.basename(file));
  if (isNode(execPath)) return execPath;
  for (const dir of searchPath.split(path.delimiter)) { if (!dir) continue; for (const name of process.platform === "win32" ? ["node.exe"] : ["node"]) { const candidate = path.join(dir, name); try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return candidate; } catch {} } }
  throw new Error(`cannot start the permit daemon: ${execPath} is not Node and no node binary is on PATH`);
}
function launchDaemon(directory: string, port: number, provider: string): SpawnedDaemon { return spawn(resolveNodeBinary(), [path.join(directory, "permit-daemon.mjs")], { detached: true, stdio: "ignore", env: daemonEnv(port, provider) }); }
async function probeHealth(probe: HealthProbe, provider: string, signal?: AbortSignal): Promise<DaemonHealthClassification> { let health: unknown; try { health = await probe(signal); } catch {} return classifyDaemonHealth(health, provider); }
async function occupiedPortRecovery(port: number, provider: string, probe: HealthProbe) { const result = await probeHealth(probe, provider); if (isCompatibleHealth(result)) { clearRecovery(port); return; } recoveryFor(port).lastError = `daemon launch found an occupied port: ${result.diagnostic}`; }
export async function ensureDaemon(directory: string, port: number, provider: string, options: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const signal = options.signal; const probe = options.probe ?? ((probeSignal?: AbortSignal) => getJson(port, "/health", 1000, probeSignal)); if (isAborted(signal)) throw abortError();
  const result = await probeHealth(probe, provider, signal); if (isAborted(signal)) throw abortError(); if (isCompatibleHealth(result)) { clearRecovery(port); return { ...result, spawned: false }; }
  const state = recoveryFor(port); if (result.compatibility === "incompatible") { state.lastError = result.diagnostic; return { ...result, spawned: false }; }
  const now = Date.now(); if (now < state.nextSpawnAt) return { ...result, diagnostic: state.lastError ?? result.diagnostic, spawned: false };
  state.failures++; const backoff = Math.min(MAX_SPAWN_BACKOFF_MS, SPAWN_BACKOFF_MS * 2 ** Math.min(state.failures - 1, 5)); state.nextSpawnAt = now + backoff; state.lastError = `daemon launch pending; retrying in ${Math.ceil(backoff / 1000)}s`;
  try { const child = (options.spawnDaemon ?? launchDaemon)(directory, port, provider); child.once("error", (error: Error) => { recoveryFor(port).lastError = `could not start daemon on port ${port}: ${error.message}`; }); child.once("exit", (code: number | null, signal: string | null) => { if (code === 3 && !signal) { void occupiedPortRecovery(port, provider, probe); return; } if (code === 0 && !signal) return; recoveryFor(port).lastError = `daemon on port ${port} exited${signal ? ` from ${signal}` : ` with code ${code}`}; retrying in ${Math.ceil(backoff / 1000)}s`; }); child.unref(); return { ...result, diagnostic: state.lastError, spawned: true }; } catch (error) { state.lastError = `could not start daemon on port ${port}: ${errorText(error)}`; return { ...result, diagnostic: state.lastError, spawned: false }; }
}
type LocalPermit = { kind: "local"; permitId: string; port: number; renewTimer?: ReturnType<typeof setInterval>; warm?: boolean };
let activePermit: LocalPermit | AuthorityPermit | undefined;
// Pi's cache warmer replays the last request with max_tokens 1 to keep the prompt cache warm. It
// takes a permit like any request, so it stays inside the lane's limits, but it ends without an
// assistant message, so the release on message_end never runs for it. Its permit is released when
// the response arrives instead (after_provider_response); without that, the next real request
// waited on it forever. A refresh whose response never arrives gives the permit back after a minute.
const WARM_RELEASE_TIMEOUT_MS = 60_000;
let releaseWarmPermit: ((reason: string) => Promise<void>) | undefined;
// The lane and model of the cache keep-alive in flight, so a 529 answer to it can be reported.
let warmRequest: { provider: string; model: string } | undefined;
function armWarmPermit(permit: LocalPermit | AuthorityPermit, warm: boolean) { if (!warm) return; permit.warm = true; const timer = setTimeout(() => { if (activePermit === permit) void releaseWarmPermit?.("cache-warm-timeout").catch(() => {}); }, WARM_RELEASE_TIMEOUT_MS); timer.unref?.(); }
function startRenewal(permit: LocalPermit, ttlMs: number) { if (!Number.isFinite(ttlMs) || ttlMs <= 0) return; const interval = Math.max(10, Math.min(60000, Math.floor(ttlMs / 3))); permit.renewTimer = setInterval(async () => { if (activePermit === permit) { try { await postJson(permit.port, "/renew", { permitId: permit.permitId }, 5000); } catch {} } }, interval); permit.renewTimer.unref?.(); }
type AcquirePermitOptions = { request?: (path: string, body: any, signal?: AbortSignal) => Promise<any>; release?: (body: any, signal?: AbortSignal) => Promise<unknown>; ensure?: (signal?: AbortSignal) => Promise<EnsureDaemonResult>; wait?: (ms: number, signal?: AbortSignal) => Promise<unknown>; onUnavailable?: (message: string) => void; warningAfterAttempts?: number; retryMs?: number; signal?: AbortSignal };
type ProvenanceValidation = { matches: boolean; diagnostic: string };
function unavailableEnsureResult(diagnostic: string): EnsureDaemonResult { return { compatibility: "invalidOrUnavailable", diagnostic, spawned: false }; }
function isEnsureDaemonResult(value: unknown): value is EnsureDaemonResult { return isHealthRecord(value) && typeof value.diagnostic === "string" && typeof value.spawned === "boolean" && (COMPATIBILITIES as readonly string[]).includes(String(value.compatibility)); }
function currentProvenance(result: EnsureDaemonResult): DaemonProvenance | undefined { const health = result.health; if (result.compatibility !== "current" || !health || !isUuid(health.instanceId) || typeof health.provider !== "string" || health.protocolVersion !== PROTOCOL_VERSION) return undefined; return { instanceId: health.instanceId, provider: health.provider, protocolVersion: health.protocolVersion }; }
function parseDaemonStartedAt(value: unknown): number | undefined { if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined; const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : undefined; }
function stableHealthIdentity(health?: HealthRecord): string | undefined { const startedAt = health?.startedAt; return parseDaemonStartedAt(startedAt) === undefined ? undefined : startedAt as string; }
function acquireRequestBody(body: any, provenance: DaemonProvenance | undefined): any { return provenance ? { ...body, expectedInstanceId: provenance.instanceId, expectedProvider: provenance.provider, expectedProtocolVersion: provenance.protocolVersion } : body; }
async function preflightDaemon(ensure: NonNullable<AcquirePermitOptions["ensure"]>, signal?: AbortSignal): Promise<EnsureDaemonResult> { try { const ensured = await ensure(signal); return isEnsureDaemonResult(ensured) ? ensured : unavailableEnsureResult(UNAVAILABLE_HEALTH); } catch (error) { if (isAborted(signal) || (error as Error)?.name === "AbortError") throw abortError(); return unavailableEnsureResult(errorText(error)); } }
async function validateAcquiredPermitProvenance(preflight: EnsureDaemonResult, response: unknown, ensure: NonNullable<AcquirePermitOptions["ensure"]>, signal?: AbortSignal): Promise<ProvenanceValidation> { const provenance = currentProvenance(preflight); if (preflight.compatibility === "current") { const matches = provenance !== undefined && isHealthRecord(response) && response.instanceId === provenance.instanceId && response.provider === provenance.provider && response.protocolVersion === provenance.protocolVersion; return { matches, diagnostic: matches ? "acquire response matches preflight provenance" : "acquire response does not match preflight daemon provenance" }; } const identity = stableHealthIdentity(preflight.health); if (!identity) return { matches: false, diagnostic: "legacy health has no stable startedAt identity" }; const postflight = await preflightDaemon(ensure, signal); const matches = isCompatibleHealth(postflight) && stableHealthIdentity(postflight.health) === identity; return { matches, diagnostic: matches ? "legacy health identity matches after acquire" : `legacy daemon identity changed during acquire: ${postflight.diagnostic}` }; }
export async function acquirePermitResponse(port: number, body: any, directory: string, options: AcquirePermitOptions = {}): Promise<any> {
  const signal = options.signal; const expectedProvider = String(body.provider ?? "anthropic"); const ensure = options.ensure ?? ((ensureSignal?: AbortSignal) => ensureDaemon(directory, port, expectedProvider, { signal: ensureSignal })); const request = options.request ?? ((pathname: string, payload: any, requestSignal?: AbortSignal) => postJson(port, pathname, payload, 7200000, requestSignal)); const releasePermit = options.release ?? ((payload: any, releaseSignal?: AbortSignal) => postJson(port, "/release", payload, 5000, releaseSignal)); const wait = options.wait ?? waitForRetry; const warningAfterAttempts = options.warningAfterAttempts ?? WARNING_ATTEMPTS; const retryMs = options.retryMs ?? RETRY_MS; const releaseAcquiredPermit = async (permitId: unknown) => { try { await releasePermit({ permitId }); } catch {} };
  let warning: "unavailable" | "refused" | undefined;
  let reportedIncompatibility = false; let lastDiagnostic = UNAVAILABLE_HEALTH;
  for (let attempt = 1; ; attempt++) {
    if (isAborted(signal)) throw abortError();
    const preflight = await preflightDaemon(ensure, signal); lastDiagnostic = preflight.diagnostic;
    if (isAborted(signal)) throw abortError();
    let response: any;
    if (isCompatibleHealth(preflight)) { try { response = await request("/acquire", acquireRequestBody(body, currentProvenance(preflight)), signal); } catch (error) { if (isAborted(signal) || (error as Error)?.name === "AbortError") throw abortError(); } }
    if (response?.permitId) {
      let validation: ProvenanceValidation;
      try { validation = await validateAcquiredPermitProvenance(preflight, response, ensure, signal); } catch (error) { await releaseAcquiredPermit(response.permitId); if (isAborted(signal) || (error as Error)?.name === "AbortError") throw abortError(); validation = { matches: false, diagnostic: errorText(error) }; }
      if (isAborted(signal)) { await releaseAcquiredPermit(response.permitId); throw abortError(); }
      if (validation.matches) return response;
      lastDiagnostic = validation.diagnostic; await releaseAcquiredPermit(response.permitId);
    } else if (!isAborted(signal) && warning !== "refused" && typeof response?.error === "string" && response.error) {
      warning = "refused";
      try { options.onUnavailable?.(`Claude permit gate on port ${port} refused acquisition: ${response.error}. Provider request remains blocked.`); } catch {}
    }
    if (preflight.compatibility === "incompatible" && !reportedIncompatibility) { reportedIncompatibility = true; options.onUnavailable?.(`Claude permit gate on port ${port} is incompatible: ${preflight.diagnostic}. Provider request remains blocked. Restart it only during approved idle maintenance.`); }
    if (!warning && attempt >= warningAfterAttempts) { warning = "unavailable"; const detail = recoveryMessage(port) ?? lastDiagnostic; options.onUnavailable?.(`Claude permit gate on port ${port} remains unavailable after ${attempt} attempts${detail ? `: ${detail}` : ""}. Provider request remains blocked.`); }
    await wait(retryMs, signal);
  }
}
async function acquire(ctx: any, directory: string, port: number, provider: string, warm = false) { ctx = requestContext(ctx); if (!warm && activePermit?.warm) await releaseWarmPermit?.("cache-warm-preempted").catch(() => {}); if (activePermit || isAborted(ctx.signal)) return; ctx.ui?.setStatus?.("claude-permit-gate", "Claude: waiting for permit..."); try { const response = await acquirePermitResponse(port, { session: sessionId, cwd: ctx.cwd, provider }, directory, { signal: ctx.signal, onUnavailable: (message) => { ctx.ui?.setStatus?.("claude-permit-gate", "Claude: blocked; permit gate unavailable"); ctx.ui?.notify?.(message, "error"); } }); if (isAborted(ctx.signal)) { await postJson(port, "/release", { permitId: response.permitId }, 5000).catch(() => {}); return; } const permit: LocalPermit = { kind: "local", permitId: String(response.permitId), port }; activePermit = permit; armWarmPermit(permit, warm); startRenewal(permit, Number(response.permitTtlMs || 0)); const waited = Number(response.waitedMs || 0); ctx.ui?.setStatus?.("claude-permit-gate", waited > 1000 ? `Claude: permit after ${Math.round(waited / 1000)}s` : "Claude: permit active"); if (VERBOSE) ctx.ui?.notify?.(`Claude permit granted after ${waited}ms`, "info"); } catch (error) { if (!isAborted(ctx.signal) && (error as Error)?.name !== "AbortError") throw error; } finally { if (isAborted(ctx.signal)) ctx.ui?.setStatus?.("claude-permit-gate", undefined); } }

// Authority client. This module owns HTTPS requests and a local retry ledger only; it has no local daemon recovery path.
type KeychainReference = { service: string; account: string };
type AuthorityLane = { port: number; accountBindingId: string };
export type AuthorityClientConfig = { mode: "authority-client"; origin: string; expectedAuthorityId: string; installationId: string; keychain: { permitMutate: KeychainReference; snapshotRead: KeychainReference; allowancePublish: KeychainReference }; monitorSource: "local" | "authority"; publisherEnabled: boolean; lanes: Record<(typeof AUTHORITY_PROVIDERS)[number], AuthorityLane>; statePath: string };
type Ticket = Record<string, any>;
type TicketOperation = { action: "claim" | "cancel" | "renew" | "complete"; operationId: string; additions: Record<string, unknown> };
type UnresolvedTicket = { provider: string; requestId: string; sessionId: string; createdAtEpochMs: number; ticket?: Ticket; operation?: TicketOperation; completed?: boolean };
type AuthorityLedger = { schemaVersion: 1; tickets: Record<string, UnresolvedTicket> };
type AuthorityResponse = { status: number; body: any; headers?: Record<string, string | undefined> };
type AuthorityRequest = (request: { method: string; provider: string; port: number; pathname: string; body?: any; authorization: string; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<AuthorityResponse>;
type LedgerMutation = (mutation: (ledger: AuthorityLedger) => void | Promise<void>) => Promise<void>;
// The client's own ledger is one file per session, so the session key picks the file.
type SessionLedgerMutation = (sessionKey: string, mutation: (ledger: AuthorityLedger) => void) => Promise<void>;
type AuthorityClientOptions = { request?: AuthorityRequest; token?: (reference: KeychainReference) => Promise<string>; readLedger?: () => Promise<AuthorityLedger>; writeLedger?: (ledger: AuthorityLedger) => Promise<void>; mutateLedger?: LedgerMutation; flushLedger?: (file: string) => void; sessionLedger?: boolean; sessionId?: string; wait?: (ms: number, signal?: AbortSignal) => Promise<void>; ticketAwait?: boolean; claimOnOffer?: boolean; awaitMs?: number; healthCacheMs?: number; reportTimeoutMs?: number; onReachability?: (reachable: boolean) => void };

function configError(message: string): never { throw new Error(`Claude permit authority configuration is invalid: ${message}`); }
function hasOnlyKeys(value: Record<string, any>, keys: readonly string[]) { return Object.keys(value).every((key) => keys.includes(key)); }
function validReference(value: unknown): value is KeychainReference { return isRecord(value) && hasOnlyKeys(value, ["service", "account"]) && typeof value.service === "string" && /^[ -~]{1,64}$/.test(value.service) && typeof value.account === "string" && /^[ -~]{1,64}$/.test(value.account); }
function validOrigin(value: unknown): value is string { if (typeof value !== "string") return false; try { const parsed = new URL(value); const host = parsed.hostname; const dnsHost = host.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host) && host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)); return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "" && parsed.port === "" && parsed.search === "" && parsed.hash === "" && dnsHost && value === `https://${host}`; } catch { return false; } }
export function authorityConfigFromFile(file: string): Omit<AuthorityClientConfig, "statePath"> {
  let stat: fs.Stats; let raw: string; try { stat = fs.statSync(file); raw = fs.readFileSync(file, "utf8"); } catch { configError("configuration cannot be read"); }
  if (!stat!.isFile() || (stat!.mode & 0o077) !== 0) configError("configuration must be an owner-only regular file");
  let parsed: unknown; try { parsed = JSON.parse(raw!); } catch { configError("configuration is not JSON"); }
  // `proberInstallationId` is the allowance prober's own per-machine publishing identity. The gate
  // never publishes under it and so never reads it, but an unrecognised key fails the whole
  // configuration, which takes every Pi session and every monitor lane down with it.
  if (!isRecord(parsed) || !hasOnlyKeys(parsed, ["schemaVersion", "mode", "origin", "expectedAuthorityId", "installationId", "proberInstallationId", "keychain", "monitorSource", "publisherEnabled", "lanes"])) configError("configuration fields are invalid");
  if (parsed.schemaVersion !== 1 || parsed.mode !== "authority-client" || !validOrigin(parsed.origin) || !isUuid(parsed.expectedAuthorityId) || !isUuid(parsed.installationId) || (parsed.proberInstallationId !== undefined && !isUuid(parsed.proberInstallationId)) || !isRecord(parsed.keychain) || !hasOnlyKeys(parsed.keychain, ["permitMutate", "snapshotRead", "allowancePublish"]) || !validReference(parsed.keychain.permitMutate) || !validReference(parsed.keychain.snapshotRead) || !validReference(parsed.keychain.allowancePublish) || !["local", "authority"].includes(String(parsed.monitorSource)) || typeof parsed.publisherEnabled !== "boolean" || !isRecord(parsed.lanes) || !hasOnlyKeys(parsed.lanes, [...AUTHORITY_PROVIDERS, RETIRED_PROVIDER])) configError("configuration fields are invalid");
  const readLane = (provider: string, port: number): AuthorityLane => {
    const lane = parsed.lanes[provider];
    if (!isRecord(lane) || !hasOnlyKeys(lane, ["port", "accountBindingId"]) || lane.port !== port || !isUuid(lane.accountBindingId)) configError(`lane ${provider} is invalid`);
    return { port: lane.port, accountBindingId: lane.accountBindingId };
  };
  if (Object.hasOwn(parsed.lanes, RETIRED_PROVIDER)) readLane(RETIRED_PROVIDER, RETIRED_PORT);
  const lanes = {} as AuthorityClientConfig["lanes"];
  for (const provider of AUTHORITY_PROVIDERS) lanes[provider] = readLane(provider, DEFAULT_PORTS[provider]);
  return { mode: "authority-client", origin: parsed.origin, expectedAuthorityId: parsed.expectedAuthorityId, installationId: parsed.installationId, keychain: parsed.keychain as AuthorityClientConfig["keychain"], monitorSource: parsed.monitorSource as "local" | "authority", publisherEnabled: parsed.publisherEnabled, lanes };
}
// The authority compares this override with the fixed active lanes. It never routes using this map.
function authorityPortOverrides(value: string): Record<string, number> {
  if (!value) return { ...DEFAULT_PORTS };
  const parsed: Record<string, number> = {};
  for (const entry of value.split(",")) {
    const parts = entry.split(":").map((part) => part.trim());
    const [provider, rawPort] = parts;
    if (provider === RETIRED_PROVIDER) {
      if (parts.length !== 2 || rawPort !== String(RETIRED_PORT)) configError("environment and configuration ports differ");
      continue;
    }
    const port = Number.parseInt(rawPort || "", 10);
    if (provider && Number.isInteger(port) && port > 0 && port < 65536) parsed[provider] = port;
  }
  return parsed;
}

export function resolveClientMode(environment: NodeJS.ProcessEnv = process.env): { mode: "local" } | AuthorityClientConfig {
  const mode = environment.CLAUDE_PERMIT_GATE_MODE ?? "local";
  if (mode !== "local" && mode !== "authority-client") configError("mode must be local or authority-client");
  const authorityEnvironment = Object.keys(environment).filter((name) => name === "CLAUDE_PERMIT_GATE_ORIGIN" || name === "CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG" || name === "CLAUDE_PERMIT_GATE_DAEMON_MODE" || name.startsWith("CLAUDE_PERMIT_GATE_AUTHORITY_"));
  if (mode === "local") { if (authorityEnvironment.length) configError("local mode cannot contain authority settings"); return { mode: "local" }; }
  const origin = environment.CLAUDE_PERMIT_GATE_ORIGIN; const file = environment.CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG;
  if (!validOrigin(origin) || !file || !path.isAbsolute(file) || environment.CLAUDE_PERMIT_GATE_DAEMON_MODE !== undefined) configError("authority mode requires an HTTPS origin, an absolute configuration path, and no daemon mode");
  const config = authorityConfigFromFile(file);
  if (config.origin !== origin) configError("environment and configuration origin differ");
  if (environment.CLAUDE_PERMIT_GATE_PROVIDER_PORTS !== undefined) { const ports = authorityPortOverrides(environment.CLAUDE_PERMIT_GATE_PROVIDER_PORTS); if (Object.keys(ports).length !== AUTHORITY_PROVIDERS.length || AUTHORITY_PROVIDERS.some((provider) => ports[provider] !== config.lanes[provider].port)) configError("environment and configuration ports differ"); }
  return { ...config, statePath: path.join(path.dirname(file), "authority-client-tickets-v1.json") };
}
function keychainToken(reference: KeychainReference): Promise<string> { return new Promise((resolve, reject) => { execFile("/usr/bin/security", ["find-generic-password", "-s", reference.service, "-a", reference.account, "-w"], { encoding: "utf8", maxBuffer: 1024 }, (error, stdout) => { if (error) { reject(new Error("authority token is unavailable")); return; } const token = stdout.trim(); if (!/^[A-Za-z0-9._:-]{1,64}\.[A-Za-z0-9_-]{43}$/.test(token)) { reject(new Error("authority token is invalid")); return; } resolve(token); }); }); }
function defaultLedgerReader(file: string): () => Promise<AuthorityLedger> { return async () => { try { const stat = await fsp.stat(file); if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(); const parsed = JSON.parse(await fsp.readFile(file, "utf8")); if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.tickets)) throw new Error(); return parsed as AuthorityLedger; } catch (error: any) { if (error?.code === "ENOENT") return { schemaVersion: 1, tickets: {} }; throw new Error("authority retry state is unavailable"); } }; }
export function defaultLedgerWriter(file: string): (ledger: AuthorityLedger) => Promise<void> { return async (ledger) => { const directory = path.dirname(file); const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`; const payload = JSON.stringify(ledger); let handle: fs.promises.FileHandle | undefined; try { await fsp.mkdir(directory, { recursive: true, mode: 0o700 }); handle = await fsp.open(temporary, "wx", 0o600); await handle.writeFile(payload, "utf8"); await handle.sync(); await handle.close(); handle = undefined; await fsp.rename(temporary, file); const directoryHandle = await fsp.open(directory, "r"); try { await directoryHandle.sync(); } finally { await directoryHandle.close(); } } catch (error) { await handle?.close().catch(() => {}); await fsp.unlink(temporary).catch(() => {}); throw error; } }; }
// A session killed mid-write leaves its lock directory behind, and nothing else ever removes it, so
// every later acquire in that session would fail with "authority retry state is locked". No holder can
// outlive this window by legitimate means: the lock is held only across one synchronous read, mutate,
// and write of a small local file. A lock older than the window is therefore an orphan and is broken.
const LEDGER_LOCK_STALE_MS = 30_000;
const CREATE_REFRESH_MS = 15_000;
// The shared v1 ledger of v0.4.30 and earlier, kept only as the CLAUDE_PERMIT_GATE_SESSION_LEDGER=0 fallback.
function defaultLedgerMutator(file: string): LedgerMutation { const read = defaultLedgerReader(file); const write = defaultLedgerWriter(file); const lock = `${file}.lock`; return async (mutation) => { await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); for (let attempt = 0; attempt < 500; attempt++) { try { await fsp.mkdir(lock, { mode: 0o700 }); break; } catch (error: any) { if (error?.code !== "EEXIST") throw error; const orphaned = await fsp.stat(lock).then((stat) => Date.now() - stat.mtimeMs > LEDGER_LOCK_STALE_MS).catch(() => false); if (orphaned) { await fsp.rmdir(lock).catch(() => {}); continue; } if (attempt === 499) throw new Error("authority retry state is locked"); await sleep(10); } } try { const ledger = await read(); await mutation(ledger); await write(ledger); } finally { await fsp.rmdir(lock).catch(() => {}); } }; }
// Retry state v2: one small file per session. Through v0.4.30 every session on a machine shared one file under one lock,
// and the holder kept the lock across about a dozen awaits, two of them fsync. A holder slowed by memory pressure (paging,
// a busy event loop, fsync behind swap writes) therefore stalled every other session's permit: 28.5 s and five failed
// acquisitions on albot on 2026-11-21. Records were never shared between sessions, so splitting the file by session takes
// the lock out of the cross-session path. The critical section is synchronous, so it holds the lock for a few system calls
// and never across an event-loop turn. Durability is unchanged in kind: the write is an atomic rename at once, and the
// file and directory are fsynced right after in the background, off the permit path. An OS crash inside that flush can
// lose the newest record, which costs at most one lease the authority reclaims or an operator reconciles.
const SESSION_LEDGER_DIRECTORY = "authority-client-tickets-v2";
const SESSION_LEDGER_PRUNE_MS = 24 * 60 * 60_000;
export function sessionLedgerDirectory(statePath: string): string { return path.join(path.dirname(statePath), SESSION_LEDGER_DIRECTORY); }
export function sessionLedgerPath(statePath: string, sessionKey: string): string { return path.join(sessionLedgerDirectory(statePath), `${crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 32)}.json`); }
const emptyLedger = (): AuthorityLedger => ({ schemaVersion: 1, tickets: {} });
function readSessionLedgerSync(file: string): AuthorityLedger {
  let raw: string; try { const stat = fs.statSync(file); if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw Object.assign(new Error(), { code: "EPERM" }); raw = fs.readFileSync(file, "utf8"); } catch (error: any) { if (error?.code === "ENOENT") return emptyLedger(); throw new Error("authority retry state is unavailable"); }
  // A file torn by an OS crash during the background flush holds nothing usable, and failing on it would fail every
  // later acquire in the session. It is treated as empty; the authority reclaims whatever lease it named.
  try { const parsed = JSON.parse(raw); if (isRecord(parsed) && parsed.schemaVersion === 1 && isRecord(parsed.tickets)) return parsed as AuthorityLedger; } catch {}
  return emptyLedger();
}
async function syncPath(target: string) { let handle: fs.promises.FileHandle | undefined; try { handle = await fsp.open(target, "r"); await handle.sync(); } catch {} finally { await handle?.close().catch(() => {}); } }
function backgroundLedgerFlush(directory: string): (file: string) => void { const pending = new Set<string>(); let running = false; const run = async () => { running = true; try { while (pending.size) { const files = [...pending]; pending.clear(); for (const file of files) await syncPath(file); await syncPath(directory); } } finally { running = false; } }; return (file) => { pending.add(file); if (!running) void run(); }; }
export function sessionLedgerMutator(statePath: string, options: { flush?: (file: string) => void; onWait?: (ms: number) => void; lockWaitMs?: number } = {}): SessionLedgerMutation {
  const directory = sessionLedgerDirectory(statePath); const flush = options.flush ?? backgroundLedgerFlush(directory); const lockWaitMs = options.lockWaitMs ?? LEDGER_LOCK_STALE_MS + 5_000; let directoryReady = false;
  const queues = new Map<string, Promise<void>>();
  const run = async (sessionKey: string, mutation: (ledger: AuthorityLedger) => void) => {
    const file = sessionLedgerPath(statePath, sessionKey); const lock = `${file}.lock`;
    if (!directoryReady) { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); directoryReady = true; }
    // Only a second process on the same session contends for this lock, so the first attempt nearly always wins.
    const started = performance.now(); let waited = false;
    for (let pause = 1; ; pause = Math.min(pause * 2, 50)) {
      try { fs.mkdirSync(lock, { mode: 0o700 }); break; } catch (error: any) {
        if (error?.code === "ENOENT") { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); continue; }
        if (error?.code !== "EEXIST") throw error;
        if (performance.now() - started > lockWaitMs) throw new Error("authority retry state is locked");
        let age: number | undefined; try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch {}
        // A lock that vanished, or an orphan that could be removed, is retried at once. Anything else waits, so a lock path
        // that cannot be removed (a file, a non-empty directory) never becomes a busy loop.
        if (age === undefined) continue;
        if (age > LEDGER_LOCK_STALE_MS) { try { fs.rmdirSync(lock); continue; } catch {} }
        waited = true; await sleep(pause);
      }
    }
    let wrote = false;
    try {
      if (waited) options.onWait?.(performance.now() - started);
      const ledger = readSessionLedgerSync(file);
      const result: unknown = mutation(ledger); if (result && typeof (result as any).then === "function") throw new Error("authority retry state mutation must be synchronous");
      if (Object.keys(ledger.tickets).length === 0) { try { fs.unlinkSync(file); } catch (error: any) { if (error?.code !== "ENOENT") throw error; } }
      else { const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`; fs.writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600, flag: "wx" }); try { fs.renameSync(temporary, file); } catch (error) { try { fs.unlinkSync(temporary); } catch {} throw error; } }
      wrote = true;
    } finally { try { fs.rmdirSync(lock); } catch {} }
    if (wrote) flush(file);
  };
  // Mutations of one session run in call order, so a removal is never overtaken by an earlier save still waiting.
  return (sessionKey, mutation) => { const prior = queues.get(sessionKey); const next = prior ? prior.then(() => run(sessionKey, mutation)) : run(sessionKey, mutation); const tail = next.catch(() => {}); queues.set(sessionKey, tail); void tail.then(() => { if (queues.get(sessionKey) === tail) queues.delete(sessionKey); }); return next; };
}
// A session that ended without completing its record (killed, crashed) leaves its file behind. Live records are rewritten
// on every renewal and ticket change, so a file untouched for a day is dead. Runs once per process, off the permit path.
export async function pruneSessionLedgers(statePath: string, now = Date.now()): Promise<number> {
  const directory = sessionLedgerDirectory(statePath); let removed = 0; let names: string[];
  try { names = await fsp.readdir(directory); } catch { return 0; }
  for (const name of names) { if (!/^[0-9a-f]{32}\.json(\.lock|\..+\.tmp)?$/.test(name)) continue; const target = path.join(directory, name); try { const stat = await fsp.stat(target); const limit = name.endsWith(".json") ? SESSION_LEDGER_PRUNE_MS : name.endsWith(".lock") ? LEDGER_LOCK_STALE_MS * 4 : 60 * 60_000; if (now - stat.mtimeMs <= limit) continue; if (stat.isDirectory()) { await fsp.rmdir(target); removed++; continue; } if (!name.endsWith(".json")) { await fsp.unlink(target); removed++; continue; }
      // A session file is removed under its own lock, after a second look, so a write landing meanwhile is never deleted.
      const lock = `${target}.lock`; try { fs.mkdirSync(lock, { mode: 0o700 }); } catch { continue; }
      try { if (now - fs.statSync(target).mtimeMs > limit) { fs.unlinkSync(target); removed++; } } finally { try { fs.rmdirSync(lock); } catch {} } } catch {} }
  return removed;
}
// A request has two deadlines. The connection, including DNS and the TLS handshake, must finish within
// connectTimeoutMs; Node's socket timeout starts only after connecting, so a host the tailnet cannot route
// to otherwise waits for the operating system's connect timeout. The whole request must finish within
// totalTimeoutMs, which leaves room for the 20 s ticket await. Each missed deadline is an unanswered request.
export function defaultAuthorityRequest(origin: string, { connectTimeoutMs = 10_000, totalTimeoutMs = 45_000 } = {}): AuthorityRequest { return async ({ method, port, pathname, body, authorization, signal, headers: extraHeaders }) => new Promise((resolve, reject) => { const base = new URL(origin); const payload = body === undefined ? undefined : JSON.stringify(body); const request = https.request({ protocol: "https:", hostname: base.hostname, servername: base.hostname, port, method, path: pathname, headers: { ...(extraHeaders ?? {}), accept: "application/json", authorization, "cache-control": "no-store", "content-type": "application/json", ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }) } }, (response) => { let text = ""; response.setEncoding("utf8"); response.on("data", (chunk) => { text += chunk; if (Buffer.byteLength(text) > 65_536) request.destroy(new Error("authority response exceeds limit")); }); response.on("end", () => { let parsed: any = {}; try { parsed = text ? JSON.parse(text) : {}; } catch { reject(new Error("authority response is invalid")); return; } resolve({ status: response.statusCode ?? 0, body: parsed, headers: Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value])) }); }); }); request.on("error", reject); const abort = () => { reject(abortError()); request.destroy(); }; if (signal?.aborted) { abort(); return; } signal?.addEventListener("abort", abort, { once: true }); const connectTimer = setTimeout(() => request.destroy(new Error("authority connection timed out")), connectTimeoutMs); const totalTimer = setTimeout(() => request.destroy(new Error("authority request timed out")), totalTimeoutMs); request.on("socket", (socket) => { if (!socket.connecting && !(socket as any).pending) clearTimeout(connectTimer); else socket.once("secureConnect", () => clearTimeout(connectTimer)); }); request.on("close", () => { clearTimeout(connectTimer); clearTimeout(totalTimer); signal?.removeEventListener("abort", abort); }); request.setTimeout(30_000, () => request.destroy(new Error("authority request timed out"))); if (payload !== undefined) request.write(payload); request.end(); }); }
// Every 503 is retried. A degraded lane answers a non-retryable 503 and then exits so launchd
// restarts it within seconds; failing on that answer dropped a held permit with "request rejected".
// The authority answers every refusal with "request rejected". A 401 means it no longer accepts this
// machine's Keychain token, which happened when every token issued for 90 days expired at once, so
// that refusal names the token instead.
export const TOKEN_REFUSED_MESSAGE = "authority refused this machine's token: it has expired or been revoked; rotate it with scripts/authority-admin.mjs on the authority host";
class AuthorityResponseError extends Error { response?: AuthorityResponse; constructor(response?: AuthorityResponse) { super(!response ? "authority request failed" : response.status === 401 ? TOKEN_REFUSED_MESSAGE : String(response.body?.error?.message ?? "authority request failed")); this.response = response; } get retryable() { const status = this.response?.status ?? 0; return !this.response || status === 429 || status === 503 || ([502, 504].includes(status) && !isRecord(this.response.body?.error)); } get retryAfterMs() { const value = this.response?.body?.error?.retryAfterMs; return Number.isSafeInteger(value) && value >= 1000 ? value : RETRY_MS; } }
function retryDelay(error: AuthorityResponseError, attempt: number) { return Math.min(30_000, Math.max(error.retryAfterMs, RETRY_MS) + Math.floor(Math.random() * Math.min(500, 25 * attempt))); }
function validAuthorityHealth(value: unknown, config: AuthorityClientConfig, provider: string): boolean { const lane = config.lanes[provider as keyof AuthorityClientConfig["lanes"]]; return isRecord(value) && value.schemaVersion === 1 && value.protocolVersion === AUTHORITY_PROTOCOL_VERSION && value.authorityId === config.expectedAuthorityId && isUuid(value.instanceId) && value.provider === provider && value.port === lane.port && value.stateSchemaVersion === 2 && value.status === "ready"; }
const TICKET_STATES = new Set(["queued", "offered", "active", "uncertain", "cancelled", "released", "throttled", "offerExpired"]);
const TICKET_KEYS = ["schemaVersion", "ticketId", "requestId", "provider", "state", "revision", "createdAtEpochMs", "enqueuedAtEpochMs", "offeredAtEpochMs", "offerExpiresAtEpochMs", "terminalAtEpochMs", "terminalReason", "queueAhead", "lease"];
const LEASE_KEYS = ["leaseId", "generation", "claimedAtEpochMs", "renewSequence", "renewByEpochMs", "serverDeadlineEpochMs"];
function safeInteger(value: unknown, minimum = 0) { return Number.isSafeInteger(value) && (value as number) >= minimum; }
function epochMs(value: unknown) { return safeInteger(value); }
function validLease(value: unknown): boolean { return isRecord(value) && hasOnlyKeys(value, LEASE_KEYS) && isUuid(value.leaseId) && safeInteger(value.generation, 1) && epochMs(value.claimedAtEpochMs) && safeInteger(value.renewSequence) && epochMs(value.renewByEpochMs) && epochMs(value.serverDeadlineEpochMs) && value.renewByEpochMs >= value.claimedAtEpochMs && value.serverDeadlineEpochMs >= value.renewByEpochMs; }
// createdAtEpochMs comes from the client clock (echoed back) and enqueuedAtEpochMs from the
// authority clock, so their ordering is not a client-side invariant: an authority host running
// slightly behind the client legitimately returns enqueuedAtEpochMs < createdAtEpochMs within the
// authority's accepted skew window. Requiring the ordering rejected every create on a skewed host
// forever, since it is not stale state the discard-and-retry recovery can clear.
function validTicket(value: unknown, record: UnresolvedTicket): value is Ticket { if (!isRecord(value) || !hasOnlyKeys(value, TICKET_KEYS) || value.schemaVersion !== 1 || !isUuid(value.ticketId) || value.requestId !== record.requestId || value.provider !== record.provider || !TICKET_STATES.has(value.state) || !safeInteger(value.revision, 1) || !epochMs(value.createdAtEpochMs) || !epochMs(value.enqueuedAtEpochMs) || !safeInteger(value.queueAhead) || value.queueAhead > 4096 || !Object.hasOwn(value, "lease")) return false; const offered = value.offeredAtEpochMs; const expiry = value.offerExpiresAtEpochMs; const terminal = value.terminalAtEpochMs; if ((offered !== null && !epochMs(offered)) || (expiry !== null && !epochMs(expiry)) || (terminal !== null && !epochMs(terminal)) || (offered === null) !== (expiry === null) || (offered !== null && expiry < offered)) return false; const previous = record.ticket; if (previous && (value.ticketId !== previous.ticketId || value.createdAtEpochMs !== previous.createdAtEpochMs || value.enqueuedAtEpochMs !== previous.enqueuedAtEpochMs || value.revision < previous.revision)) return false; if (value.state === "queued") return offered === null && expiry === null && terminal === null && value.terminalReason === null && value.lease === null; if (value.state === "offered") return offered !== null && expiry !== null && terminal === null && value.terminalReason === null && value.lease === null; if (value.state === "active" || value.state === "uncertain") return offered !== null && expiry !== null && terminal === null && value.terminalReason === null && validLease(value.lease); const reasons = value.state === "cancelled" ? ["client_cancelled", "authority_draining"] : value.state === "released" ? ["released", "operator_reconciled"] : value.state === "throttled" ? ["assistant_rate_limit", "assistant_overloaded"] : ["offer_expired"]; return terminal !== null && value.lease === null && reasons.includes(value.terminalReason); }
// Acquire timing. An operator turns it on by creating `acquire-timing.on` beside the client ledger;
// each acquisition then appends one line to `acquire-timing.jsonl` there, saying where its time went:
// Keychain lookups, authority requests, ledger writes, poll waits, and timers that fired late. The
// flag is read once per acquisition, so it needs no reload, and a failed append is ignored.
type AcquireTrace = { ledger?: "v1" | "v2"; startedAt: number; spans: Record<string, { n: number; ms: number; max: number }>; polls: number; timerLateMaxMs: number; sawOfferAt?: number };
const TIMING_LOG_MAX_BYTES = 20 * 1024 * 1024;
function spanAdd(trace: AcquireTrace | undefined, kind: string, started: number) { if (!trace) return; const ms = performance.now() - started; const span = (trace.spans[kind] ??= { n: 0, ms: 0, max: 0 }); span.n++; span.ms += ms; if (ms > span.max) span.max = ms; }
function spanTook(trace: AcquireTrace | undefined, kind: string, ms: number) { if (!trace) return; const span = (trace.spans[kind] ??= { n: 0, ms: 0, max: 0 }); span.n++; span.ms += ms; if (ms > span.max) span.max = ms; }
async function spanned<T>(trace: AcquireTrace | undefined, kind: string, work: () => Promise<T>): Promise<T> { if (!trace) return work(); const started = performance.now(); try { return await work(); } finally { spanAdd(trace, kind, started); } }
export function acquireTimingPaths(statePath: string) { const directory = path.dirname(statePath); return { flag: path.join(directory, "acquire-timing.on"), log: path.join(directory, "acquire-timing.jsonl") }; }
function writeAcquireTrace(log: string, trace: AcquireTrace, provider: string, record: UnresolvedTicket | undefined, outcome: string) {
  const round = (value: number) => Math.round(value * 10) / 10; const ticket = record?.ticket; const lease = ticket?.lease;
  const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, provider, outcome, ledger: trace.ledger, totalMs: Date.now() - trace.startedAt, polls: trace.polls, timerLateMaxMs: round(trace.timerLateMaxMs),
    // Authority clock: how long the offer waited for this client's claim.
    offerToClaimMs: ticket?.offeredAtEpochMs != null && lease ? lease.claimedAtEpochMs - ticket.offeredAtEpochMs : null,
    // Mixed clocks, so clock skew is included: authority offer time to the moment this client first read the offer.
    offerToSeenMs: ticket?.offeredAtEpochMs != null && trace.sawOfferAt !== undefined ? trace.sawOfferAt - ticket.offeredAtEpochMs : null,
    seenToDoneMs: trace.sawOfferAt !== undefined ? Date.now() - trace.sawOfferAt : null,
    spans: Object.fromEntries(Object.entries(trace.spans).map(([kind, span]) => [kind, { n: span.n, ms: round(span.ms), max: round(span.max) }])) }) + "\n";
  void fsp.stat(log).then((stat) => stat.size, () => 0).then((size) => size < TIMING_LOG_MAX_BYTES ? fsp.appendFile(log, line, { mode: 0o600 }) : undefined).catch(() => {});
}
export type AuthorityPermit = { kind: "authority"; client: ReturnType<typeof createAuthorityClient>; record: UnresolvedTicket; renewTimer?: ReturnType<typeof setInterval>; warm?: boolean };
export function createAuthorityClient(config: AuthorityClientConfig, options: AuthorityClientOptions = {}) {
  // Every request outcome tells the automatic bypass whether the authority answered. No answer at all, or a proxy error
  // without an authority body (Tailscale serve answers 502 when the lane behind it is down), counts as unreachable;
  // any authority answer, including a refusal, counts as reachable. A cancelled request says nothing.
  const rawRequest = options.request ?? defaultAuthorityRequest(config.origin); const onReachability = options.onReachability;
  const baseRequest: AuthorityRequest = !onReachability ? rawRequest : async (input) => { let response: AuthorityResponse; try { response = await rawRequest(input); } catch (error) { if (!isAborted(input.signal) && (error as Error)?.name !== "AbortError") onReachability(false); throw error; } onReachability(!([502, 504].includes(response.status) && !isRecord(response.body?.error))); return response; };
  const baseToken = options.token ?? keychainToken; const readLedger = options.readLedger ?? defaultLedgerReader(config.statePath); const writeLedger = options.writeLedger ?? defaultLedgerWriter(config.statePath);
  // Injected ledgers (tests) keep one whole ledger; the default is one file per session.
  const injected: LedgerMutation | undefined = options.mutateLedger ?? (options.readLedger || options.writeLedger ? async (mutation: (ledger: AuthorityLedger) => void | Promise<void>) => { const ledger = await readLedger(); await mutation(ledger); await writeLedger(ledger); } : (options.sessionLedger ?? SESSION_LEDGER) ? undefined : defaultLedgerMutator(config.statePath));
  const baseMutateLedger: SessionLedgerMutation = injected ? (_sessionKey, mutation) => injected(mutation) : sessionLedgerMutator(config.statePath, { flush: options.flushLedger, onWait: (ms) => spanTook(trace, "ledgerWait", ms) });
  if (!injected) { const prune = setTimeout(() => { void pruneSessionLedgers(config.statePath).catch(() => {}); }, 60_000 + Math.floor(Math.random() * 60_000)); prune.unref?.(); } const baseWait = options.wait ?? waitForRetry; const acquisitions = new Map<string, Promise<UnresolvedTicket>>();
  // Timing wrappers do nothing unless an acquisition is being traced.
  let trace: AcquireTrace | undefined; const timing = acquireTimingPaths(config.statePath);
  const request: AuthorityRequest = (input) => spanned(trace, `${input.method} ${input.pathname.split("/").map((part, index) => index === 3 ? "*" : part).join("/")}`, () => baseRequest(input));
  // The Keychain read runs /usr/bin/security, about 70 ms, and it ran before every request. Measured 2026-11-18 on 4,000
  // acquisitions: 9.4 reads and 687 ms per acquisition, since each poll for a slot read it again. The token is kept in
  // memory for a minute. When the authority refuses it (401), send() drops it and reads the Keychain once more, so a
  // rotated token costs one extra request. A read that fails is never kept.
  // One read per reference is in flight at a time, so concurrent requests and a background refresh share it.
  // A refused token starts a new generation: reads begun before it neither answer the retry nor refill the cache.
  const tokens = new Map<string, { value: string; at: number }>(); const tokenReads = new Map<string, Promise<string>>(); let tokenGeneration = 0;
  const tokenKey = (reference: KeychainReference) => `${reference.service}\n${reference.account}`;
  const readToken = (reference: KeychainReference, key: string, background: boolean) => { const existing = tokenReads.get(key); if (existing) return existing; const generation = tokenGeneration; const read = background ? baseToken(reference) : spanned(trace, "token", () => baseToken(reference)); const pending: Promise<string> = read.then((value) => { if (generation === tokenGeneration) tokens.set(key, { value, at: Date.now() }); return value; }).finally(() => { if (tokenReads.get(key) === pending) tokenReads.delete(key); }); tokenReads.set(key, pending); return pending; };
  const freshToken = (reference: KeychainReference) => { tokens.clear(); tokenReads.clear(); tokenGeneration++; return readToken(reference, tokenKey(reference), false); };
  const token = async (reference: KeychainReference) => { const key = tokenKey(reference); const kept = tokens.get(key); const age = kept ? Date.now() - kept.at : Infinity; if (kept && age < TOKEN_CACHE_MS) { if (age > TOKEN_CACHE_MS / 2) void readToken(reference, key, true).catch(() => {}); return kept.value; } return readToken(reference, key, false); };
  const mutateLedger = (sessionKey: string, mutation: (ledger: AuthorityLedger) => void) => spanned(trace, "ledger", () => baseMutateLedger(sessionKey, mutation));
  const wait = async (ms: number, signal?: AbortSignal) => { const active = trace; const started = performance.now(); try { await baseWait(ms, signal); } finally { if (active) { spanAdd(active, "wait", started); active.timerLateMaxMs = Math.max(active.timerLateMaxMs, performance.now() - started - ms); } } }; const completions = new Map<string, Promise<void>>(); const unboundSessionId = crypto.randomUUID();
  // A renewal still in flight when its lease completes used to save the record back after
  // completion removed it, leaving a pending renew against a released ticket. The next acquire in
  // that session replayed it, the authority refused it, and the session failed with "request
  // rejected". A removed record is retired, so no late writer can resurrect it.
  const retired = new WeakSet<UnresolvedTicket>();
  const recordKey = (record: UnresolvedTicket) => `${record.sessionId}:${record.requestId}`;
  const save = async (record: UnresolvedTicket) => { if (retired.has(record)) return; await mutateLedger(record.sessionId, (ledger) => { if (retired.has(record)) return; for (const [key, candidate] of Object.entries(ledger.tickets)) if (candidate.sessionId === record.sessionId && candidate.requestId === record.requestId) delete ledger.tickets[key]; ledger.tickets[recordKey(record)] = record; }); };
  const remove = async (record: UnresolvedTicket) => { retired.add(record); await mutateLedger(record.sessionId, (ledger) => { for (const [key, candidate] of Object.entries(ledger.tickets)) if (candidate.sessionId === record.sessionId && candidate.requestId === record.requestId) delete ledger.tickets[key]; }); };
  // Whether the record came from disk decides if it can be discarded on failure: a freshly minted
  // record cannot be the cause, so only a persisted one is ever thrown away.
  const loadOrCreate = async (provider: string): Promise<{ record: UnresolvedTicket; persisted: boolean }> => { const ownerSessionId = options.sessionId ?? (isUuid(sessionId) ? sessionId : unboundSessionId); let record!: UnresolvedTicket; let persisted = false; await mutateLedger(ownerSessionId, (ledger) => { const existing = Object.values(ledger.tickets).find((candidate) => candidate.provider === provider && candidate.sessionId === ownerSessionId); persisted = !!existing; record = existing ?? { provider, requestId: crypto.randomUUID(), sessionId: ownerSessionId, createdAtEpochMs: Date.now() }; ledger.tickets[recordKey(record)] = record; }); return { record, persisted }; };
  const send = async (method: string, provider: string, pathname: string, body?: any, signal?: AbortSignal, headers?: Record<string, string>): Promise<any> => { for (let reread = false; ; reread = true) { const authorization = `Bearer ${await token(config.keychain.permitMutate)}`; const response = await request({ method, provider, port: config.lanes[provider as keyof AuthorityClientConfig["lanes"]].port, pathname, body, authorization, signal, ...(headers ? { headers } : {}) }); if (response.status >= 200 && response.status < 300) return response.body; if (response.status === 401 && !reread && TOKEN_CACHE_MS > 0) { const again = await freshToken(config.keychain.permitMutate).catch(() => undefined); if (again !== undefined && `Bearer ${again}` !== authorization) continue; } throw new AuthorityResponseError(response); } };
  const sendRetry = async (method: string, provider: string, pathname: string, body?: any, signal?: AbortSignal): Promise<any> => { for (let attempt = 1; ; attempt++) { if (isAborted(signal)) throw abortError(); try { return await send(method, provider, pathname, body, signal); } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") throw abortError(); const failure = error instanceof AuthorityResponseError ? error : new AuthorityResponseError(); if (!failure.retryable) throw failure; await wait(retryDelay(failure, attempt), signal); } } };
  const sendOperation = async (provider: string, pathname: string, body: any, signal?: AbortSignal): Promise<any> => { for (let attempt = 1; ; attempt++) { if (isAborted(signal)) throw abortError(); try { return await send("POST", provider, pathname, body, signal); } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") throw abortError(); const failure = error instanceof AuthorityResponseError ? error : new AuthorityResponseError(); if (!failure.response || !failure.retryable) throw failure; await wait(retryDelay(failure, attempt), signal); } } };
  // The health answer proves the lane is this authority and names what it supports. Neither changes between lane
  // restarts, so a valid answer is kept per lane for healthCacheMs. An acquisition that fails drops it, and the next one
  // asks again. A create that fails under a kept answer asks again before it retries, and an await the lane no longer supports falls back to polling.
  const healthCacheMs = options.healthCacheMs ?? HEALTH_CACHE_MS; const healths = new Map<string, { value: { capabilities?: unknown }; at: number }>();
  const health = async (provider: string, signal?: AbortSignal) => { const kept = healths.get(provider); if (kept && Date.now() - kept.at < healthCacheMs) return kept.value; const result = await sendRetry("GET", provider, "/v1/health", undefined, signal); if (!validAuthorityHealth(result, config, provider)) throw new Error("authority health identity is invalid"); healths.set(provider, { value: result, at: Date.now() }); return result as { capabilities?: unknown }; };
  const ticketAwait = options.ticketAwait ?? TICKET_AWAIT; const claimOnOffer = options.claimOnOffer ?? CLAIM_ON_OFFER; const awaitMs = options.awaitMs ?? AWAIT_MS;
  // The record is saved only when the ticket moved: a poll that finds the same revision rewrote the shared ledger for nothing,
  // and every session on the machine waits on that ledger's lock.
  const adopt = async (record: UnresolvedTicket, result: Ticket) => { const previous = record.ticket; record.ticket = result; if (!previous || previous.revision !== result.revision || previous.state !== result.state) await save(record); return result; };
  // Held open by the authority until the ticket changes or awaitMs passes; an offer made meanwhile comes back claimed.
  const awaitChange = async (provider: string, record: UnresolvedTicket, signal?: AbortSignal): Promise<Ticket> => { const ticket = record.ticket!; const result = await send("POST", provider, `/v1/tickets/${ticket.ticketId}/await`, { schemaVersion: 1, installationId: config.installationId, provider, accountBindingId: config.lanes[provider as keyof AuthorityClientConfig["lanes"]].accountBindingId, afterRevision: ticket.revision, waitMs: awaitMs, claim: claimOnOffer }, signal); if (!validTicket(result, record)) throw new Error("authority ticket identity is invalid"); return adopt(record, result); };
  const get = async (provider: string, record: UnresolvedTicket, signal?: AbortSignal): Promise<Ticket> => { const result = await sendRetry("GET", provider, `/v1/tickets/${record.ticket!.ticketId}`, undefined, signal); if (!validTicket(result, record)) throw new Error("authority ticket identity is invalid"); return adopt(record, result); };
  const operation = async (provider: string, record: UnresolvedTicket, action: TicketOperation["action"], additions: Record<string, unknown>, signal?: AbortSignal): Promise<Ticket> => { if (!record.ticket || !validTicket(record.ticket, record)) throw new Error("authority retry state is invalid"); const prior = record.operation?.action === action ? record.operation : undefined; const operationId = prior?.operationId ?? crypto.randomUUID(); const retryAdditions = prior?.additions ?? additions; record.operation = { action, operationId, additions: retryAdditions }; await save(record); const body = () => ({ schemaVersion: 1, operationId, expectedRevision: record.ticket!.revision, installationId: config.installationId, provider, accountBindingId: config.lanes[provider as keyof AuthorityClientConfig["lanes"]].accountBindingId, ...retryAdditions });
    try { const result = await sendOperation(provider, `/v1/tickets/${record.ticket.ticketId}/${action}`, body(), signal); if (!validTicket(result, record)) throw new Error("authority ticket response is invalid"); record.ticket = result; record.operation = undefined; await save(record); return result; } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") throw abortError(); if (error instanceof AuthorityResponseError && error.response?.status === 409 && error.response.body?.error?.code === "stale_revision") { const current = await get(provider, record, signal); const completed = action === "complete" && ["released", "throttled"].includes(current.state); const claimed = action === "claim" && ["active", "uncertain"].includes(current.state); const cancelled = action === "cancel" && current.state === "cancelled"; const renewed = action === "renew" && current.lease?.renewSequence === retryAdditions.renewSequence; if (completed || claimed || cancelled || renewed || !operationPossible(action, current, retryAdditions)) { record.operation = undefined; await save(record); return current; } record.operation = { action, operationId, additions: retryAdditions }; await save(record); return operation(provider, record, action, retryAdditions, signal); }
      if (error instanceof AuthorityResponseError && error.response && !error.retryable) throw error;
      // Lost mutation replies are resolved from the authoritative ticket before the exact operation is retried.
      const current = await get(provider, record, signal).catch(() => undefined); const completed = action === "complete" && ["released", "throttled"].includes(current?.state); const claimed = action === "claim" && ["active", "uncertain"].includes(current?.state); const cancelled = action === "cancel" && current?.state === "cancelled"; const renewed = action === "renew" && current?.lease?.renewSequence === retryAdditions.renewSequence; if (completed || claimed || cancelled || renewed || (current && !operationPossible(action, current, retryAdditions))) { record.operation = undefined; await save(record); return current!; } return operation(provider, record, action, additions, signal); }
  };
  const operationAcknowledged = (action: TicketOperation["action"], ticket: Ticket, additions: Record<string, unknown>) => (action === "complete" && ["released", "throttled"].includes(ticket.state)) || (action === "claim" && ["active", "uncertain"].includes(ticket.state)) || (action === "cancel" && ticket.state === "cancelled") || (action === "renew" && ticket.lease?.renewSequence === additions.renewSequence);
  // A pending operation the ticket can no longer accept is dropped rather than replayed: the
  // authority would refuse it, and the acquire loop already replaces a terminal ticket.
  const operationPossible = (action: TicketOperation["action"], ticket: Ticket, additions: Record<string, unknown>) => action === "claim" ? ticket.state === "offered" : action === "cancel" ? ["queued", "offered"].includes(ticket.state) : ["active", "uncertain"].includes(ticket.state) && ticket.lease?.leaseId === additions.leaseId && ticket.lease?.generation === additions.generation;
  const reconcileOperation = async (provider: string, record: UnresolvedTicket, signal?: AbortSignal) => { const pending = record.operation; if (!pending) return; if (!isRecord(pending.additions)) throw new Error("authority retry state is invalid"); const current = await get(provider, record, signal); if (operationAcknowledged(pending.action, current, pending.additions) || !operationPossible(pending.action, current, pending.additions)) { record.operation = undefined; await save(record); return; } await operation(provider, record, pending.action, pending.additions, signal); };
  // A create cut off by an abort may still have reached the authority, which with claim-on-offer holds a lease for it until
  // two renew deadlines pass. Replaying the same create returns that ticket, or makes a fresh one, so either is released.
  const createsSent = new WeakSet<UnresolvedTicket>();
  const cleanupAbortedAcquire = async (provider: string, record: UnresolvedTicket | undefined) => { if (!record || (!record.ticket && !createsSent.has(record))) return; const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 5_000); timeout.unref?.(); try { if (!record.ticket) { const replayed = await send("POST", provider, "/v1/tickets", createBody(provider, record), controller.signal); if (!validTicket(replayed, record)) return; record.ticket = replayed; await save(record); } if (["complete", "cancel"].includes(record.operation?.action ?? "")) await reconcileOperation(provider, record, controller.signal); const current = await get(provider, record, controller.signal); let settled = current; if (["queued", "offered"].includes(current.state)) { settled = await operation(provider, record, "cancel", {}, controller.signal); if (settled.state === "cancelled") await remove(record); } if (["active", "uncertain"].includes(settled.state)) { const lease = settled.lease; if (!validLease(lease)) throw new Error("authority lease is invalid"); const completed = await operation(provider, record, "complete", { leaseId: lease.leaseId, generation: lease.generation, outcome: "released", reason: null }, controller.signal); if (["released", "throttled"].includes(completed.state)) await remove(record); } } catch {} finally { clearTimeout(timeout); } };
  // The authority refuses a create while this machine already has its full share of sessions on
  // the lane, and it rejects any create whose timestamp is more than 30 seconds old. Retrying a
  // refused create with the same identity turned a busy lane into a hard "request rejected" error
  // after 30 seconds. An authority refusal proves no ticket exists under the request id, so the
  // next attempt carries a fresh id and timestamp once the old one nears that window; refreshing
  // only then keeps hundreds of waiting sessions from rewriting the shared ledger every second. A lost reply keeps its identity, because the
  // authority may have created that ticket and replays it for the same id.
  const createBody = (provider: string, record: UnresolvedTicket) => ({ schemaVersion: 1, provider, accountBindingId: config.lanes[provider as keyof AuthorityClientConfig["lanes"]].accountBindingId, installationId: config.installationId, sessionId: record.sessionId, requestId: record.requestId, createdAtEpochMs: record.createdAtEpochMs });
  const refreshCreate = async (record: UnresolvedTicket) => { const refusedRequestId = record.requestId; record.requestId = crypto.randomUUID(); record.createdAtEpochMs = Date.now(); await mutateLedger(record.sessionId, (ledger) => { for (const [key, candidate] of Object.entries(ledger.tickets)) if (candidate.sessionId === record.sessionId && candidate.requestId === refusedRequestId) delete ledger.tickets[key]; ledger.tickets[recordKey(record)] = record; }); };
  // A create that got no answer keeps its identity, so its timestamp ages while the lane is unreachable. When the lane then
  // refuses that create as invalid, no ticket exists under the request id: the authority replays an existing ticket before
  // it checks the timestamp. The create is then sent once more with a fresh id and timestamp instead of failing the request.
  // recheck runs once, on the first failure that is not a refusal by a ready lane (429): the caller passes it when the health
  // answer was a kept one, so a lane that is down, draining or degraded is handled as it was when every acquisition asked first.
  const createTicket = async (provider: string, record: UnresolvedTicket, signal?: AbortSignal, recheck?: () => Promise<unknown>) => { let unanswered = false; for (let attempt = 1; ; attempt++) { if (isAborted(signal)) throw abortError(); let created: unknown; try { createsSent.add(record); created = await send("POST", provider, "/v1/tickets", createBody(provider, record), signal, claimOnOffer ? { "x-permit-claim-on-offer": "1" } : undefined); } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") throw abortError(); const failure = error instanceof AuthorityResponseError ? error : new AuthorityResponseError(); if (!failure.retryable) { if (unanswered && failure.response?.status === 400 && failure.response.body?.error?.code === "invalid_request" && Date.now() - record.createdAtEpochMs > CREATE_REFRESH_MS) { unanswered = false; await refreshCreate(record); continue; } throw failure; } if (!failure.response) unanswered = true; if (recheck && failure.response?.status !== 429) { const once = recheck; recheck = undefined; await once(); } await wait(retryDelay(failure, attempt), signal); if (isRecord(failure.response?.body?.error) && Date.now() - record.createdAtEpochMs > CREATE_REFRESH_MS) await refreshCreate(record); continue; } if (!validTicket(created, record)) throw new Error("authority create response is invalid"); record.ticket = created; await save(record); return; } };
  // Persisted retry state can outlive the ticket it names: an authority reinstall bumps the lane
  // term and a reclaimed ticket eventually compacts away. The record is then unusable, and every
  // later acquire rebuilds from it and fails the same way, so a session waits for a permit forever.
  // Discarding the stale record and retrying once from a clean one recovers without operator help.
  // Only one retry is allowed, so a genuine authority fault still surfaces instead of looping.
  const acquireOne = async (provider: string, signal?: AbortSignal, staleRecordDiscarded = false): Promise<UnresolvedTicket> => { let record: UnresolvedTicket | undefined; let recordWasPersisted = false; try { const keptLane = healths.get(provider)?.value; const lane = await health(provider, signal); const loaded = await loadOrCreate(provider); record = loaded.record; recordWasPersisted = loaded.persisted; const persistedTicket = record.ticket;
      let awaitable = ticketAwait && Array.isArray(lane?.capabilities) && lane.capabilities.includes("ticket-await");
      await reconcileOperation(provider, record, signal);
      if (persistedTicket && !record.operation && ["active", "uncertain"].includes(record.ticket?.state)) await get(provider, record, signal);
      if (!record.ticket) await createTicket(provider, record, signal, lane === keptLane ? () => { healths.delete(provider); return health(provider, signal); } : undefined);
      for (;;) { if (isAborted(signal)) throw abortError(); const ticket = record.ticket!; if (ticket.state === "active" || ticket.state === "uncertain") return record; if (ticket.state === "offered") { if (trace && trace.sawOfferAt === undefined) trace.sawOfferAt = Date.now(); const claimed = await operation(provider, record, "claim", {}, signal); if (isAborted(signal)) throw abortError(); if (claimed.state === "active" || claimed.state === "uncertain") return record; } else if (["cancelled", "released", "throttled", "offerExpired"].includes(ticket.state)) { await remove(record); return acquireOne(provider, signal, staleRecordDiscarded); } else { if (trace) trace.polls++; if (awaitable) { try { const before = record.ticket!.revision; const started = Date.now(); const after = await awaitChange(provider, record, signal); if (after.revision === before && Date.now() - started < RETRY_MS) await wait(RETRY_MS, signal); continue; } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") throw abortError(); awaitable = false; } } await wait(RETRY_MS, signal); await get(provider, record, signal); } }
    } catch (error) { if (isAborted(signal) || (error as Error).name === "AbortError") { if (signal?.reason instanceof BypassDetachError) void cleanupAbortedAcquire(provider, record); else await cleanupAbortedAcquire(provider, record); throw abortError(); }
      healths.delete(provider);
      // A persisted record can be unusable in ways that only surface on the create path, where it
      // holds no ticket and no pending operation: a reused request id whose original ticket the
      // authority has since compacted still fails validation against the response it returns.
      // A ticket this acquisition created can also become unknown to the authority while it waits:
      // a machine that sleeps with a queued ticket loses it to expiry, and the authority forgets a
      // finished ticket two minutes later. A 404 for the ticket means the authority holds nothing
      // under it, so the record is dropped and one fresh acquisition is made instead of failing
      // the request with "request rejected".
      const forgottenTicket = !!record?.ticket && error instanceof AuthorityResponseError && error.response?.status === 404 && error.response.body?.error?.code === "not_found";
      const unusableRecord = !staleRecordDiscarded && !!record && (forgottenTicket || recordWasPersisted && (error instanceof AuthorityResponseError ? !error.retryable : error instanceof Error && ["authority create response is invalid", "authority ticket identity is invalid", "authority retry state is invalid"].includes(error.message)));
      if (unusableRecord) { await remove(record!); return acquireOne(provider, signal, true); }
      // A record that never received a ticket holds no authority state, so leaving it would only grow the ledger.
      if (record && !record.ticket) await remove(record).catch(() => {});
      throw error; } };
  const tracedAcquire = async (provider: string, signal?: AbortSignal): Promise<UnresolvedTicket> => { if (!fs.existsSync(timing.flag)) return acquireOne(provider, signal); const active: AcquireTrace = { ledger: injected ? "v1" : "v2", startedAt: Date.now(), spans: {}, polls: 0, timerLateMaxMs: 0 }; trace = active; let record: UnresolvedTicket | undefined; let outcome = "acquired"; try { record = await acquireOne(provider, signal); return record; } catch (error) { outcome = isAborted(signal) || (error as Error)?.name === "AbortError" ? "aborted" : "failed"; throw error; } finally { if (trace === active) trace = undefined; writeAcquireTrace(timing.log, active, provider, record, outcome); } };
  const acquire = async (provider: string, signal?: AbortSignal): Promise<UnresolvedTicket> => { if (!(AUTHORITY_PROVIDERS as readonly string[]).includes(provider)) throw new Error("provider is not configured for authority mode"); const completion = completions.get(provider); if (completion) { await completion; if (completions.get(provider) === completion) completions.delete(provider); return acquire(provider, signal); } const existing = acquisitions.get(provider); if (existing) return existing; const pending = tracedAcquire(provider, signal); acquisitions.set(provider, pending); void pending.catch(() => { if (acquisitions.get(provider) === pending) acquisitions.delete(provider); }); return pending; };
  // A renewal and a completion on one lease once ran at the same time. A renewal that landed first made the completion
  // stale; the completion then read the ticket while a later renewal was answered first, so the read came back a
  // revision behind and ended the turn with "authority ticket identity is invalid". Renewals now run one at a time,
  // none starts once completion begins, and completion waits for the one in flight.
  const renewals = new WeakMap<UnresolvedTicket, Promise<Ticket>>(); const finishing = new WeakSet<UnresolvedTicket>();
  const renew = async (record: UnresolvedTicket): Promise<Ticket> => { if (finishing.has(record)) return record.ticket!; const existing = renewals.get(record); if (existing) return existing; const lease = record.ticket?.lease; if (!lease || !isUuid(lease.leaseId)) throw new Error("authority lease is invalid"); const pending = operation(record.provider, record, "renew", { leaseId: lease.leaseId, generation: lease.generation, renewSequence: lease.renewSequence + 1 }); renewals.set(record, pending); try { return await pending; } finally { if (renewals.get(record) === pending) renewals.delete(record); } };
  // A lease can be retired by the authority while a slow request is still finishing: the client
  // stops renewing, the lease is reclaimed, and the slot returns to the queue. When that request
  // finally ends there is nothing left to complete, so drop the record instead of raising. Failing
  // here surfaces as a session-ending error for work that actually succeeded.
  const complete = async (record: UnresolvedTicket, failure?: "rate-limit" | "overloaded", signal?: AbortSignal) => { finishing.add(record); const renewing = renewals.get(record); if (renewing) await new Promise<void>((resolve, reject) => { if (isAborted(signal)) { reject(abortError()); return; } const onAbort = () => reject(abortError()); signal?.addEventListener("abort", onAbort, { once: true }); void renewing.catch(() => {}).then(() => { signal?.removeEventListener("abort", onAbort); resolve(); }); }); const lease = record.ticket?.lease; if (!lease || !isUuid(lease.leaseId)) { if (record.ticket && ["released", "throttled", "cancelled", "offerExpired"].includes(record.ticket.state)) { await remove(record); acquisitions.delete(record.provider); return; } if (!record.ticket?.lease) { await remove(record); acquisitions.delete(record.provider); return; } throw new Error("authority lease is invalid"); } const additions = failure ? { leaseId: lease.leaseId, generation: lease.generation, outcome: "throttled", reason: failure === "rate-limit" ? "assistant_rate_limit" : "assistant_overloaded", cooldownMs: cooldown(failure) } : { leaseId: lease.leaseId, generation: lease.generation, outcome: "released", reason: null }; const existing = completions.get(record.provider); if (existing) return existing; // The authority compacts a finished ticket two minutes after it ends. A completion that arrives
    // later, such as after this machine slept through its lease, finds no ticket. Nothing is left
    // to complete, so the record is dropped instead of ending the session with "request rejected".
    const completion = (async () => { let completed: Ticket; try { completed = await operation(record.provider, record, "complete", additions, signal); } catch (error) { if (error instanceof AuthorityResponseError && error.response?.status === 404 && error.response.body?.error?.code === "not_found") { await remove(record); acquisitions.delete(record.provider); return; } throw error; } if (!["released", "throttled"].includes(completed.state)) throw new Error("authority completion was not acknowledged"); await remove(record); acquisitions.delete(record.provider); })(); completions.set(record.provider, completion); try { await completion; } finally { if (completions.get(record.provider) === completion) completions.delete(record.provider); } };
  // Offline abandonment. Bypass exists for a machine that has already lost the authority network,
  // so completing the lease is impossible; every mutation would retry until the link returns. The
  // record is dropped locally instead, and the authority reclaims or quarantines the lease on its
  // own renewal deadline. It performs no request and never rejects.
  const abandon = async (record: UnresolvedTicket) => { acquisitions.delete(record.provider); completions.delete(record.provider); await remove(record).catch(() => {}); };
  const cancel = async (record: UnresolvedTicket) => { const cancelled = await operation(record.provider, record, "cancel", {}); if (cancelled.state === "cancelled") { await remove(record); acquisitions.delete(record.provider); } return cancelled; };
  // Reads the token in the background when a session starts, so its first request does not wait on the Keychain.
  const prefetch = () => { if (TOKEN_CACHE_MS > 0) void token(config.keychain.permitMutate).catch(() => {}); };
  // Tells the lane that Anthropic answered one request for this model as overloaded, so the lane monitor can
  // show it. Advisory: sent once, only to a lane whose last health answer offers it, outside any acquire trace,
  // and it never throws or touches the ledger. An overload never pauses the lane.
  const reportTimeoutMs = options.reportTimeoutMs ?? 5_000;
  const reportOverload = async (provider: string, model: string, source: "message" | "warm") => { try { const capabilities = healths.get(provider)?.value?.capabilities; if (!Array.isArray(capabilities) || !capabilities.includes("model-overloads") || !MODEL_ID.test(model)) return; const lane = config.lanes[provider as keyof AuthorityClientConfig["lanes"]]; const authorization = `Bearer ${await token(config.keychain.permitMutate)}`; await baseRequest({ method: "POST", provider, port: lane.port, pathname: "/v1/model-overloads", body: { schemaVersion: 1, installationId: config.installationId, provider, accountBindingId: lane.accountBindingId, model, source }, authorization, signal: AbortSignal.timeout(reportTimeoutMs) }); } catch {} };
  // One health request per lane, bounded in time and never retried, for the automatic bypass to decide whether to rejoin.
  // It is true only when every lane answers as this authority, so one lane that stays down keeps the machine local.
  const probe = async (timeoutMs = AUTO_RETURN_PROBE_TIMEOUT_MS): Promise<boolean> => { const answers = await Promise.all(AUTHORITY_PROVIDERS.map(async (provider) => { try { return validAuthorityHealth(await send("GET", provider, "/v1/health", undefined, AbortSignal.timeout(timeoutMs)), config, provider); } catch { return false; } })); return answers.every(Boolean); };
  return { abandon, acquire, renew, complete, cancel, health, prefetch, probe, reportOverload };
}
let authorityLifecycle: Promise<void> | undefined;
let settleAuthorityLifecycle: (() => void) | undefined;
let authorityCompletion: Promise<void> | undefined;
// Pi cancels a pending cache refresh when the next real request starts. A cancelled refresh gets
// no response and no assistant message, so nothing would release its permit. A real request that
// finds a refresh holding or acquiring the lifecycle preempts it instead of waiting behind it.
let lifecycleIsWarm = false;
let realRequestsWaiting = 0;
function waitForLifecycle(signal?: AbortSignal): Promise<void> { const lifecycle = authorityLifecycle!; if (!signal) return lifecycle; return new Promise((resolve) => { const done = () => { signal.removeEventListener("abort", done); resolve(); }; if (signal.aborted) { resolve(); return; } signal.addEventListener("abort", done, { once: true }); void lifecycle.then(done); }); }
function beginAuthorityLifecycle() { let settle!: () => void; authorityLifecycle = new Promise<void>((resolve) => { settle = resolve; }); settleAuthorityLifecycle = () => { const finish = settle; authorityLifecycle = undefined; settleAuthorityLifecycle = undefined; finish(); }; }
function endAuthorityLifecycle() { settleAuthorityLifecycle?.(); }
// Cancelling a turn is an ordinary outcome, not a gate fault. The abort rejection that ends an
// in-flight acquisition must stay inside the gate: surfacing it from the provider hook printed an
// extension error with a stack, and left the "waiting for shared permit" status on screen forever,
// so an aborted turn looked like a hung gate. The ticket is already cancelled or completed by the
// client's own abort cleanup, so the only work left here is to clear the waiting status.
// A request waiting on the authority moves to local gating as soon as bypass turns on. The ticket is
// cancelled in the background when the host is reachable, and otherwise expires on the authority.
export async function acquireAuthority(ctx: any, client: ReturnType<typeof createAuthorityClient>, provider: string, detached?: () => boolean, warm = false): Promise<"acquired" | "aborted" | "bypassed"> { ctx = requestContext(ctx); if (isAborted(ctx.signal)) return "aborted"; while (authorityLifecycle) { if (warm || !lifecycleIsWarm) { await waitForLifecycle(ctx.signal); } else { realRequestsWaiting++; try { if (activePermit?.warm) await release(false, "cache-warm-preempted", undefined, detached).catch(() => {}); else await waitForLifecycle(ctx.signal); } finally { realRequestsWaiting--; } } if (isAborted(ctx.signal)) return "aborted"; } if (detached?.()) return "bypassed"; beginAuthorityLifecycle(); lifecycleIsWarm = warm; ctx.ui?.setStatus?.("claude-permit-gate", "Claude: waiting for shared permit..."); const watch = watchBypass(detached, ctx.signal); try { const record = await client.acquire(provider, watch.signal); if (isAborted(ctx.signal)) { await client.cancel(record).catch(() => {}); endAuthorityLifecycle(); ctx.ui?.setStatus?.("claude-permit-gate", undefined); return "aborted"; } const permit: AuthorityPermit = { kind: "authority", client, record }; activePermit = permit; armWarmPermit(permit, warm); if (warm && realRequestsWaiting > 0) void release(false, "cache-warm-preempted", undefined, detached).catch(() => {}); const interval = Math.max(5_000, Math.min(60_000, Math.floor(Number(record.ticket?.lease?.renewByEpochMs ?? Date.now() + 15_000) - Date.now()) / 2)); permit.renewTimer = setInterval(() => { if (activePermit !== permit) return; void client.renew(record).catch((error) => { if (error?.response && error.retryable === false && permit.renewTimer) clearInterval(permit.renewTimer); }); }, interval); permit.renewTimer.unref?.(); ctx.ui?.setStatus?.("claude-permit-gate", "Claude: shared permit active"); return "acquired"; } catch (error) { endAuthorityLifecycle(); if (watch.detachedByBypass()) { ctx.ui?.setStatus?.("claude-permit-gate", "Claude gate: ready (bypass)"); return "bypassed"; } if (isAborted(ctx.signal) || (error as Error)?.name === "AbortError") { ctx.ui?.setStatus?.("claude-permit-gate", undefined); return "aborted"; } throw error; } finally { watch.stop(); } }

// An overload is Anthropic's capacity for one model, not this account's quota. Pausing the lane for it
// stalls every other model on the account, and Pi already backs off the failed request, so only a
// rate limit throttles the lane.
// The model id rule shared with the authority (authority-state.mjs) and protocol/authority-v1.schema.json.
export const MODEL_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const MODEL_ID = new RegExp(MODEL_ID_PATTERN);
// The model Anthropic reported overloaded on this reply, for the advisory report to the lane.
export function providerOverload(message: any): string | undefined { if (message?.role !== "assistant" || message?.stopReason !== "error" || !/overloaded/i.test(String(message?.errorMessage ?? ""))) return undefined; const model = message.model; return typeof model === "string" && MODEL_ID.test(model) ? model : undefined; }
// A 429 that asks for a wait longer than this means an allowance ran out, such as one model's weekly
// allowance. Fewer concurrent requests cannot help, so it must not shrink the lane for other models.
const ALLOWANCE_WAIT_SECONDS = 300;
export function warmFailure(status: number, headers: Record<string, string> | undefined): "rate-limit" | undefined { if (status !== 429) return undefined; const wait = Number(headers?.["retry-after"]); return Number.isFinite(wait) && wait > ALLOWANCE_WAIT_SECONDS ? undefined : "rate-limit"; }
export function providerFailure(message: any): "rate-limit" | undefined { if (message?.stopReason !== "error" || !message?.errorMessage) return undefined; const text = String(message.errorMessage); if (/overloaded/i.test(text)) return undefined; const wait = /^Server requested (\d+)s retry delay/.exec(text); if (wait && Number(wait[1]) > ALLOWANCE_WAIT_SECONDS) return undefined; return /rate.?limit|rate_limit_error|too many requests|429/i.test(text) && !/quota|billing|balance|insufficient/i.test(text) ? "rate-limit" : undefined; }
function cooldown() { return Number(process.env.CLAUDE_PERMIT_GATE_RATE_LIMIT_COOLDOWN_MS || 20000); }
// Completing a shared lease retries until the authority answers, so a host that went down would
// hold this session's lane forever. Once bypass is on, the completion gives way and the lease is
// dropped locally for the authority to reclaim on its renewal deadline.
// A completion that fails outright also drops the lease locally: keeping it would leave the
// session lifecycle open, and every later request would wait on it forever.
async function release(throttle: boolean, reason: string, cooldownMs?: number, detached?: () => boolean) { const permit = activePermit; if (!permit) return; if (permit.kind === "authority") { if (authorityCompletion) return authorityCompletion; const failure = throttle ? "rate-limit" : undefined; authorityCompletion = (async () => { const watch = watchBypass(detached); let failed: unknown; try { await permit.client.complete(permit.record, failure, watch.signal); } catch (error) { if (!watch.detachedByBypass()) failed = error; await permit.client.abandon(permit.record); } finally { watch.stop(); } if (permit.renewTimer) clearInterval(permit.renewTimer); activePermit = undefined; endAuthorityLifecycle(); if (failed) throw failed; })(); try { await authorityCompletion; } finally { authorityCompletion = undefined; } return; } activePermit = undefined; if (permit.renewTimer) clearInterval(permit.renewTimer); try { await postJson(permit.port, throttle ? "/throttle" : "/release", { permitId: permit.permitId, reason, cooldownMs }, 5000); } catch {} }
function formatDaemonAge(startedAt: unknown): string { const timestamp = parseDaemonStartedAt(startedAt); if (timestamp === undefined) return "unknown"; const seconds = Math.floor(Math.max(0, Date.now() - timestamp) / 1000); if (seconds < 60) return `${seconds}s`; const minutes = Math.floor(seconds / 60); if (minutes < 60) return `${minutes}m`; return `${Math.floor(minutes / 60)}h ${minutes % 60}m`; }
function doctorLine(provider: string, port: number, rawHealth: unknown, unavailable?: string): string { const result = classifyDaemonHealth(rawHealth, provider); const health = result.health; const schema = typeof health?.version === "number" ? `v${health.version}` : "unknown"; const protocol = typeof health?.protocolVersion === "number" ? String(health.protocolVersion) : "absent"; const owner = typeof health?.provider === "string" ? health.provider : "absent"; const compatibility = result.compatibility === "legacy" ? "legacy (restart when idle)" : result.compatibility; const count = (field: string) => typeof health?.[field] === "number" ? String(health[field]) : "unknown"; const state = health?.ok === true ? `; active ${count("active")}, queued ${count("queued")}, concurrency ${count("current")}/${count("max")}, throttles ${count("throttles")}` : `; ${unavailable ?? result.diagnostic}`; return `  ${provider} (${port}): compatibility ${compatibility}; schema ${schema}; protocol ${protocol}; provider ${owner}; daemon age ${formatDaemonAge(health?.startedAt)}${state}`; }
let sessionId = "unknown";
export default function (pi: ExtensionAPI) {
  if (DISABLED) return;
  const mode = resolveClientMode(); // Configuration is complete before the first hook is registered.
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const bypassFile = mode.mode === "authority-client" ? bypassStatePath(process.env.CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG as string) : undefined;
  let autoBypass: ReturnType<typeof createAutoBypass> | undefined;
  const authorityClient = mode.mode === "authority-client" ? createAuthorityClient(mode, { onReachability: (reachable) => autoBypass?.observe(reachable) }) : undefined;
  if (authorityClient && bypassFile && !isAuthorityHost()) { const client = authorityClient; autoBypass = createAutoBypass({ file: bypassFile, probe: () => client.probe(), log: VERBOSE ? (message) => process.stderr.write(`${message}\n`) : undefined }); const returnTimer = setInterval(() => { void autoBypass!.tick(); }, AUTO_RETURN_PROBE_MS); returnTimer.unref?.(); }
  if (authorityClient && !readBypassState(bypassStatePath(process.env.CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG as string)).enabled) authorityClient.prefetch();
  const bypassState = (): BypassState => bypassFile ? readBypassState(bypassFile) : { enabled: false, source: "none" };
  const detached = bypassFile ? () => bypassState().enabled : undefined;
  const localConfig = mode.mode === "local" ? parseProviderPorts(process.env.CLAUDE_PERMIT_GATE_PROVIDER_PORTS) : undefined;
  const localPorts = localConfig?.kind === "valid" ? localConfig.ports : undefined;
  const gatedPort = (provider: string | undefined, bypassed: boolean): number | undefined => !provider ? undefined : mode.mode === "local" ? localPorts?.get(provider) : bypassed && (AUTHORITY_PROVIDERS as readonly string[]).includes(provider) ? mode.lanes[provider as keyof AuthorityClientConfig["lanes"]].port : undefined;
  let invalidConfigReported = false;
  const blockProviderRequest = async (ctx: ExtensionContext, reason: string) => {
    try { ctx.ui.setStatus("claude-permit-gate", "Claude gate: blocked; invalid CLAUDE_PERMIT_GATE_PROVIDER_PORTS"); } catch {}
    if (!invalidConfigReported) {
      invalidConfigReported = true;
      const message = invalidLocalConfigMessage(reason);
      try { if (ctx.hasUI) ctx.ui.notify(message, "error"); else process.stderr.write(`${message}\n`); } catch {}
    }
    // Pi logs and swallows provider-hook exceptions. Stay pending until the turn is cancelled.
    let signal: AbortSignal | undefined;
    try { signal = ctx.signal; } catch {}
    if (!signal?.aborted) await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    try { ctx.ui.setStatus("claude-permit-gate", undefined); } catch {}
  };
  // Switching to bypass drops the shared lease locally rather than completing it, because the
  // machine reaching for bypass has usually already lost the authority network.
  const abandonAuthorityPermit = async () => { const permit = activePermit; if (permit?.kind !== "authority") return false; activePermit = undefined; if (permit.renewTimer) clearInterval(permit.renewTimer); await permit.client.abandon(permit.record); endAuthorityLifecycle(); return true; };
  // Pi updates the package files, not the machine's LaunchAgent. Never reconfigure jobs silently
  // on session startup: doing so can interrupt an OAuth refresh. Report a stale prober path so the
  // operator can inspect and move the job explicitly, even when the new package has the same version.
  const proberInstallCommand = `node "${path.join(directory, "scripts/bootstrap-client.mjs")}" --prober-only --check`;
  const proberPathNeedsUpdate = () => {
    const plist = path.join(os.homedir(), "Library/LaunchAgents/com.longweekendprojects.claude-allowance-prober.plist");
    try { return !fs.readFileSync(plist, "utf8").includes(path.join(directory, "scripts/allowance-prober.mjs")); }
    catch { return true; }
  };

  pi.on("session_start", async (_event, ctx) => { sessionId = ctx.sessionManager.getSessionId(); const provider = ctx.model?.provider; const bypassed = bypassState().enabled; const port = provider ? gatedPort(provider, bypassed) : undefined; if (port) { try { await ensureDaemon(directory, port, provider!); } catch {} } if (ctx.hasUI) { ctx.ui.setStatus("claude-permit-gate", bypassed ? "Claude gate: ready (bypass)" : undefined); if (mode.mode === "authority-client" && proberPathNeedsUpdate()) ctx.ui.notify(`Claude allowance prober does not point to this package. Inspect with ${proberInstallCommand}; then run without --check when the job is idle.`, "warn"); } });
  pi.on("model_select", async (event: any, ctx: any) => { if (!ctx.hasUI) return; const provider = event.model?.provider; const bypassed = bypassState().enabled; ctx.ui.setStatus("claude-permit-gate", bypassed && gatedPort(provider, true) ? "Claude gate: ready (bypass)" : undefined); });
  pi.on("before_provider_request", async (event: any, ctx) => {
    const provider = ctx.model?.provider;
    if (!provider) return undefined;
    if (localConfig?.kind === "invalid" && localConfig.blockedProviders.has(provider)) {
      await blockProviderRequest(ctx, localConfig.reason);
      return undefined;
    }
    const warm = event?.payload?.max_tokens === 1; if (warm) warmRequest = { provider, model: String(ctx.model?.id ?? event?.payload?.model ?? "") }; let bypassed = bypassState().enabled; if (mode.mode === "authority-client" && !bypassed) { if (!(AUTHORITY_PROVIDERS as readonly string[]).includes(provider)) return undefined; if (await acquireAuthority(ctx, authorityClient!, provider, detached, warm) !== "bypassed") return undefined; bypassed = true; } const port = gatedPort(provider, bypassed); if (!port) return undefined; try { await ensureDaemon(directory, port, provider); } catch {} await acquire(ctx, directory, port, provider, warm); return undefined; });
  releaseWarmPermit = (reason) => release(false, reason, undefined, detached);
  pi.on("after_provider_response", async (event: any) => { if (!activePermit?.warm) return undefined; const status = Number(event?.status); const warmed = warmRequest; warmRequest = undefined; if (status === 529 && warmed && authorityClient && activePermit.kind === "authority") void authorityClient.reportOverload(warmed.provider, warmed.model, "warm"); const failure = warmFailure(status, event?.headers); await release(!!failure, failure ? `assistant-${failure}` : "cache-warm", failure ? cooldown() : undefined, detached).catch(() => {}); return undefined; });
  pi.on("message_end", async (event, ctx) => { const overloaded = authorityClient ? providerOverload(event.message) : undefined; if (overloaded && (AUTHORITY_PROVIDERS as readonly string[]).includes((event.message as any).provider) && !bypassState().enabled) void authorityClient!.reportOverload((event.message as any).provider, overloaded, "message"); if (!activePermit || event.message.role !== "assistant") return undefined; const failure = providerFailure(event.message); await release(!!failure, failure ? `assistant-${failure}` : "assistant-end", failure ? cooldown() : undefined, detached); const bypassed = bypassState().enabled; const provider = ctx.model?.provider; if (ctx.hasUI && (mode.mode === "authority-client" ? (bypassed ? !!gatedPort(provider, true) : (AUTHORITY_PROVIDERS as readonly string[]).includes(provider ?? "")) : localPorts?.has(provider ?? ""))) ctx.ui.setStatus("claude-permit-gate", bypassed ? "Claude gate: ready (bypass)" : undefined); return undefined; });
  pi.on("agent_end", async () => { await release(false, "agent-end", undefined, detached); }); pi.on("session_shutdown", async () => { await release(false, "session-shutdown", undefined, detached); });
  pi.registerCommand("claude-permit", { description: "Show Claude permit gate status: /claude-permit", handler: async (_args, ctx) => { if (localConfig?.kind === "invalid") { ctx.ui.notify(invalidLocalConfigMessage(localConfig.reason), "error"); return; } const state = bypassState(); if (mode.mode === "authority-client" && !state.enabled) { ctx.ui.notify(`Claude permit authority client is configured. Bypass is ${describeBypass(state)}.`, "info"); return; } const lines = mode.mode === "authority-client" ? [`Claude permit gate doctor (bypass is ${describeBypass(state)}):`] : ["Claude permit gate doctor:"]; const pools = mode.mode === "authority-client" ? AUTHORITY_PROVIDERS.map((provider) => [provider, mode.lanes[provider].port] as const) : localPorts ?? []; for (const [provider, port] of pools) { const health = await getJson<unknown>(port); lines.push(doctorLine(provider, port, health, recoveryMessage(port))); } ctx.ui.notify(lines.join("\n"), "info"); } });
  pi.registerCommand("claude-permit-bypass", { description: "Gate Claude locally while off the authority network: /claude-permit-bypass [on [hours]|off|status]", handler: async (args, ctx) => {
    if (mode.mode !== "authority-client" || !bypassFile) { ctx.ui.notify("Claude permit bypass applies only to an authority client. This session already gates locally.", "warn"); return; }
    const [action = "status", duration] = String(args ?? "").trim().split(/\s+/).filter(Boolean);
    const current = bypassState();
    if (action === "status") { ctx.ui.notify(`Claude permit bypass is ${describeBypass(current)}.`, "info"); return; }
    if (current.source === "environment") { ctx.ui.notify("Claude permit bypass is pinned on by CLAUDE_PERMIT_GATE_BYPASS=1. Unset it and restart this session to change the toggle.", "warn"); return; }
    if (action === "on") {
      const hours = duration === undefined ? undefined : Number.parseFloat(duration);
      if (hours !== undefined && (!Number.isFinite(hours) || hours <= 0 || hours > 720)) { ctx.ui.notify("Claude permit bypass duration must be a positive number of hours no greater than 720.", "error"); return; }
      const now = Date.now(); const abandoned = await abandonAuthorityPermit();
      try { writeBypassState(bypassFile, { since: now, expiresAtEpochMs: hours === undefined ? null : Math.round(now + hours * 3_600_000) }); } catch (error) { ctx.ui.notify(`Claude permit bypass could not be written: ${errorText(error)}`, "error"); return; }
      ctx.ui.setStatus("claude-permit-gate", "Claude gate: ready (bypass)");
      ctx.ui.notify(`Claude permit bypass is ${describeBypass(bypassState())}.${abandoned ? " The held shared lease was dropped locally and the authority reclaims it on its own deadline." : ""} Other machines on this account no longer see this machine's usage, so avoid running them at the same time.`, "warn");
      return;
    }
    if (action === "off") {
      if (activePermit?.kind === "local") await release(false, "bypass-off");
      try { clearBypassState(bypassFile); } catch (error) { ctx.ui.notify(`Claude permit bypass could not be cleared: ${errorText(error)}`, "error"); return; }
      ctx.ui.setStatus("claude-permit-gate", undefined);
      ctx.ui.notify("Claude permit bypass is off. This machine shares the authority pool again; local lane daemons stay running until you stop them.", "info");
      return;
    }
    ctx.ui.notify("Usage: /claude-permit-bypass [on [hours]|off|status]", "error");
  } });
}
