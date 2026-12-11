#!/usr/bin/env node
// Keeps every lane's allowance observation fresh without spending any inference.
//
// `anthropic-ratelimit-unified-5h/7d` headers only arrive on real completions, so a lane that
// nobody is actively using goes stale and its menu shows nothing. Anthropic exposes the same
// numbers through GET /api/oauth/usage, the endpoint Claude Code itself calls. That request runs
// no inference and costs no tokens, so polling it keeps all four lanes current whether or not
// anyone is working on them.
//
// The endpoint rate limits aggressively without a claude-code User-Agent, so one is always sent.
//
// Measured budget per account: five requests, then HTTP 429 with `retry-after: 300`. That is a
// sustained rate of one per 60 seconds, so a flat 60-second poll sits exactly at the refill rate
// and trips intermittently. Each trip costs five minutes of staleness, which is worse than simply
// polling a little slower, so the job runs every 90 seconds and honours `retry-after` per lane.
//
// Each lane's OAuth access token comes from Pi's auth store. Pi refreshes a token when it makes a
// request, but an account at 100% utilisation is never used, so its token expires and stays expired
// exactly when its numbers matter most. The prober uses Pi's own OAuth resolver for every lane,
// including its locked refresh transaction, before polling usage.
//
// The prober publishes under its own installation identity. The authority orders publications by
// (installation, lane), and the menu bar app publishes on the same lanes with a plain incrementing
// counter, so sharing an identity would make the two publishers invalidate each other's sequence.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createAllowanceAuth } from "./allowance-prober-auth.mjs";

const PROVIDERS = ["anthropic-a", "anthropic-b", "anthropic-c", "anthropic-d"];
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const USER_AGENT = "claude-code/2.1.80";
const AUTH_FILE = path.join(os.homedir(), ".pi/agent/auth.json");
const CONFIG_FILE = path.join(os.homedir(), ".pi/agent/claude-permit-gate/authority-client.json");
const SEQUENCE_FILE = path.join(os.homedir(), ".pi/agent/claude-permit-gate/allowance-publisher-sequence.json");
const BACKOFF_FILE = path.join(os.homedir(), ".pi/agent/claude-permit-gate/allowance-prober-backoff.json");
const CREDENTIAL_FILE = path.join(os.homedir(), ".pi/agent/claude-permit-gate/allowance-prober-credentials-v1.json");
const BYPASS_FILE = path.join(os.homedir(), ".pi/agent/claude-permit-gate/authority-client-bypass-v1.json");
const STORE_DIR = path.join(os.homedir(), ".pi/agent/usage-windows");
// The authority orders publications by (installation, lane), so every machine running this job needs
// its own prober identity: a shared one would make two machines invalidate each other's sequences.
// The first machine's identity stays the default because it is already enrolled with the authority;
// a second machine sets `proberInstallationId` in its client configuration.
const DEFAULT_PROBER_INSTALLATION_ID = "e478e53b-3ed3-48a0-9932-cda84c889e8f";
const PROBER_KEYCHAIN_ACCOUNT = "prober";

const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
const PROBER_INSTALLATION_ID = config.proberInstallationId ?? DEFAULT_PROBER_INSTALLATION_ID;
const resolveToken = await createAllowanceAuth(AUTH_FILE).catch(() => {
  console.error("allowance prober: Pi OAuth resolver is unavailable; install a supported Pi release or set PI_CLI_PATH to its CLI.");
  process.exit(1);
});
// While this machine is bypassed, the authority is unreachable by design, so poll results are
// written into the lane's local usage file instead of published, and no publish token is needed.
// Mirrors readBypassState in index.ts.
function bypassed() {
  if (process.env.CLAUDE_PERMIT_GATE_BYPASS === "1") return true;
  try {
    const stat = fs.statSync(BYPASS_FILE);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return false;
    const state = JSON.parse(fs.readFileSync(BYPASS_FILE, "utf8"));
    if (state.schemaVersion !== 1 || state.enabled !== true) return false;
    return state.expiresAtEpochMs === null || Date.now() < state.expiresAtEpochMs;
  } catch {
    return false;
  }
}
const isBypassed = bypassed();
// Reading a bearer from a locked keychain puts up an unlock dialog. This job has no window, so the
// dialog cannot be answered, and the next run replaces it with another: the operator sees a password
// prompt that keeps vanishing. The lock state is checked with a call that reports it rather than
// asking for it, and a locked keychain falls through to the local usage file like a missing one.
const keychainIsUnlocked = () => {
  try {
    execFileSync("/usr/bin/security", ["show-keychain-info", path.join(os.homedir(), "Library/Keychains/login.keychain-db")], { stdio: ["ignore", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  }
};
// A machine without an enrolled prober credential still benefits from polling: the poll is what
// keeps its own lanes fresh and what discovers a dead sign-in. Only the shared publication needs
// the credential, so its absence falls back to the local usage file rather than disabling the job.
const readPublishBearer = () => {
  if (!keychainIsUnlocked()) return undefined;
  try {
    return execFileSync("/usr/bin/security", ["find-generic-password", "-s", config.keychain.allowancePublish.service, "-a", PROBER_KEYCHAIN_ACCOUNT, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
};
const bearer = isBypassed ? undefined : readPublishBearer();
const publishesToAuthority = !isBypassed && bearer !== undefined;

// Sequences are tracked per lane because the authority orders publications by (installation, lane).
const readSequences = () => { try { return JSON.parse(fs.readFileSync(SEQUENCE_FILE, "utf8")); } catch { return {}; } };
const sequences = readSequences();
const writeSequences = () => fs.writeFileSync(SEQUENCE_FILE, JSON.stringify(sequences) + "\n", { mode: 0o600 });

// A rate-limited lane stays skipped until its retry-after elapses, so a trip costs one lane rather
// than pushing the whole account deeper into the limit.
const readBackoff = () => { try { return JSON.parse(fs.readFileSync(BACKOFF_FILE, "utf8")); } catch { return {}; } };
const backoff = readBackoff();
const writeBackoff = () => fs.writeFileSync(BACKOFF_FILE, JSON.stringify(backoff) + "\n", { mode: 0o600 });

// A lane whose OAuth credential is dead never recovers on its own: the token is expired, the
// refresh is rejected, and no amount of polling or waiting brings the lane back. That is a
// different condition from an ageing observation, but the only place it is visible is this
// script's log, which nothing reads, so the lane silently freezes at its last value and the menu
// shows it as merely stale. The condition is recorded here, per lane, so the monitor can present
// it as a sign-in problem an operator must resolve rather than as data that will refresh itself.
// Only an interactive `/login` in Pi can clear it, so the record carries no retry schedule.
const CREDENTIAL_SCHEMA_VERSION = 1;
const RESOLVER_UNAVAILABLE_REASON = "Pi OAuth resolver unavailable";
const readCredentialFailures = () => {
  try {
    const stored = JSON.parse(fs.readFileSync(CREDENTIAL_FILE, "utf8"));
    return stored?.schemaVersion === CREDENTIAL_SCHEMA_VERSION && stored.lanes && typeof stored.lanes === "object" ? stored.lanes : {};
  } catch { return {}; }
};
const credentialFailures = readCredentialFailures();
let credentialFailuresChanged = false;
const writeCredentialFailures = () => {
  if (!credentialFailuresChanged) return;
  const payload = { schemaVersion: CREDENTIAL_SCHEMA_VERSION, lanes: credentialFailures };
  const temporary = `${CREDENTIAL_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(payload) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, CREDENTIAL_FILE);
  credentialFailuresChanged = false;
};
// The first failure instant is preserved across runs so the monitor can say how long a lane has
// been signed out rather than resetting the clock every 90 seconds.
function recordCredentialFailure(provider, reason) {
  const existing = credentialFailures[provider];
  if (existing?.reason === reason) return;
  credentialFailures[provider] = { failedAtEpochMs: existing?.failedAtEpochMs ?? Date.now(), reason };
  credentialFailuresChanged = true;
}
function clearCredentialFailure(provider) {
  if (!credentialFailures[provider]) return;
  delete credentialFailures[provider];
  credentialFailuresChanged = true;
}

// Anthropic reports utilization as a percentage (24 means 24%). The wire format and the menu use
// a 0-1 fraction, matching what the `anthropic-ratelimit-unified-*` headers produce, so publishing
// the raw percentage renders as 2400%.
// Anthropic returns `resets_at: null` for an idle window that has already reset, typically an
// account whose weekly limit just rolled over and reports 0% again. That is a real, publishable
// observation, not a malformed one, so a null reset must not discard the whole window: dropping it
// froze the lane at its last non-zero reading and the menu bar went stale two hours later. When the
// reset instant is genuinely unknown, synthesize one a full window ahead of now. The lane reads 0%,
// so the exact countdown does not matter, and both the authority and the monitor require a non-null
// reset, so a plausible upper bound keeps the observation fresh without a wire-protocol change.
function windowFrom(raw, windowSeconds) {
  if (!raw || typeof raw.utilization !== "number") return null;
  const utilization = raw.utilization / 100;
  const status = utilization >= 1 ? "rejected" : utilization >= 0.8 ? "allowed_warning" : "allowed";
  const resetEpochSeconds = raw.resets_at ? Math.floor(new Date(raw.resets_at).getTime() / 1000) : Math.floor(Date.now() / 1000) + windowSeconds;
  if (!Number.isSafeInteger(resetEpochSeconds)) return null;
  return { utilization, status, resetEpochSeconds };
}

// Some accounts carry a weekly allowance scoped to Fable models. The usage endpoint reports it only
// in `limits`, as a `weekly_scoped` entry whose model scope is named Fable, with a whole percent.
function fableWindowFrom(limits) {
  if (!Array.isArray(limits)) return null;
  const limit = limits.find((entry) => entry?.kind === "weekly_scoped" && /^fable$/i.test(entry?.scope?.model?.display_name ?? ""));
  return limit && typeof limit.percent === "number" ? windowFrom({ utilization: limit.percent, resets_at: limit.resets_at }, 7 * 24 * 60 * 60) : null;
}

const results = [];

// The Fable window gets its own local file in every mode. The authority protocol carries only the
// 5-hour and weekly windows, and Pi sessions replace the shared usage file without the Fable window.
// An account that stops reporting the window loses the file, so the monitor drops the row.
function writeFableUsage(provider, fable, observedAtEpochMs) {
  const file = path.join(STORE_DIR, `${provider.replace(/[^a-zA-Z0-9_.-]/g, "_")}.fable.json`);
  if (!fable) { fs.rmSync(file, { force: true }); return; }
  const snapshot = { provider, fable: { utilization: fable.utilization, status: fable.status, reset: fable.resetEpochSeconds }, at: observedAtEpochMs };
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(snapshot));
  fs.renameSync(temporary, file);
}

function writeLocalUsage(provider, fiveHour, sevenDay, fable, observedAtEpochMs) {
  const file = path.join(STORE_DIR, `${provider.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
  let existing;
  try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (existing && typeof existing.at === "number" && existing.at >= observedAtEpochMs) return false;
  const windowFor = (w) => w ? { utilization: w.utilization, status: w.status, reset: w.resetEpochSeconds } : undefined;
  const representative = existing?.representative ?? (fiveHour && sevenDay ? (fiveHour.utilization >= sevenDay.utilization ? "five_hour" : "seven_day") : fiveHour ? "five_hour" : "seven_day");
  const snapshot = { provider, ...(fiveHour ? { fiveHour: windowFor(fiveHour) } : {}), ...(sevenDay ? { sevenDay: windowFor(sevenDay) } : {}), ...(fable ? { fable: windowFor(fable) } : {}), representative, at: observedAtEpochMs };
  fs.mkdirSync(STORE_DIR, { recursive: true });
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(snapshot));
  fs.renameSync(temporary, file);
  return true;
}

for (const provider of PROVIDERS) {
  // A resolver load failure is operational, not evidence that this lane's sign-in expired.
  if (credentialFailures[provider]?.reason === RESOLVER_UNAVAILABLE_REASON) clearCredentialFailure(provider);
  let token;
  try { token = await resolveToken(provider); }
  catch {
    recordCredentialFailure(provider, "OAuth credential resolution failed");
    results.push(`${provider}: OAuth credential resolution failed`);
    continue;
  }
  if (!token) {
    recordCredentialFailure(provider, "OAuth credential unavailable");
    results.push(`${provider}: OAuth credential unavailable`);
    continue;
  }
  if (typeof backoff[provider] === "number" && backoff[provider] > Date.now()) { results.push(`${provider}: backing off ${Math.ceil((backoff[provider] - Date.now()) / 1000)}s`); continue; }
  try {
    const response = await fetch(USAGE_URL, { headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": USER_AGENT } });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      backoff[provider] = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 300) * 1000;
      writeBackoff();
      results.push(`${provider}: rate limited, backing off ${Math.ceil((backoff[provider] - Date.now()) / 1000)}s`);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      recordCredentialFailure(provider, `usage HTTP ${response.status}`);
      results.push(`${provider}: usage HTTP ${response.status}`);
      continue;
    }
    if (!response.ok) { results.push(`${provider}: usage HTTP ${response.status}`); continue; }
    clearCredentialFailure(provider);
    if (backoff[provider]) { delete backoff[provider]; writeBackoff(); }
    const usage = await response.json();
    const fiveHour = windowFrom(usage.five_hour, 5 * 60 * 60);
    const sevenDay = windowFrom(usage.seven_day, 7 * 24 * 60 * 60);
    const fable = fableWindowFrom(usage.limits);
    writeFableUsage(provider, fable, Date.now());
    if (!fiveHour && !sevenDay) { results.push(`${provider}: no windows reported`); continue; }

    const sequence = (sequences[provider] ?? 0) + 1;
    sequences[provider] = sequence;
    writeSequences();
    if (!publishesToAuthority) {
      const written = writeLocalUsage(provider, fiveHour, sevenDay, fable, Date.now());
      const asPercent = (window) => window ? `${(window.utilization * 100).toFixed(1)}%` : "-";
      const destination = written ? "local file" : "local file already newer";
      results.push(`${provider}: usage 5h=${asPercent(fiveHour)} 7d=${asPercent(sevenDay)}${fable ? ` fable=${asPercent(fable)}` : ""} -> ${destination}${isBypassed ? "" : " (no prober publish credential)"}`);
      continue;
    }
    const lane = config.lanes[provider];
    const publish = await fetch(`${config.origin}:${lane.port}/v1/allowance`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ schemaVersion: 1, installationId: PROBER_INSTALLATION_ID, provider, accountBindingId: lane.accountBindingId, publishId: crypto.randomUUID(), publisherSequence: sequence, observedAtEpochMs: Date.now(), fiveHour, sevenDay }),
    });
    const body = await publish.json().catch(() => ({}));
    const asPercent = (window) => window ? `${(window.utilization * 100).toFixed(1)}%` : "-";
    results.push(`${provider}: usage 5h=${asPercent(fiveHour)} 7d=${asPercent(sevenDay)}${fable ? ` fable=${asPercent(fable)}` : ""} -> publish HTTP ${publish.status}${body?.error?.code ? ` (${body.error.code})` : ""}`);
  } catch {
    results.push(`${provider}: usage or publication request failed`);
  }
}

writeCredentialFailures();

process.stdout.write(`[${new Date().toISOString()}] ${results.join(" | ")}\n`);
