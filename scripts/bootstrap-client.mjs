#!/usr/bin/env node
// Idempotent installer for everything `pi update --extensions` cannot carry.
//
// Pi reconciles package files but not LaunchAgents. A working install also needs a per-machine client
// configuration, three Keychain credentials, environment variables that survive a reboot for both
// terminal- and GUI-launched processes, background jobs, and the absence of local A-D daemons that
// would double-spend account capacity. Those lived in operator memory, so every machine drifted.
//
// Run this after an installation or update that changes the package location. The prober-only
// mode moves its scheduled job without touching client configuration or other jobs.
//
//   node scripts/bootstrap-client.mjs --prober-only --check   inspect the prober job
//   node scripts/bootstrap-client.mjs --prober-only           move it when idle
//   node scripts/bootstrap-client.mjs --jobs-only              repair jobs without stopping local lanes
//   node scripts/bootstrap-client.mjs --jobs-only --check      inspect only those jobs
//   node scripts/bootstrap-client.mjs                         apply all client setup
//   node scripts/bootstrap-client.mjs --check                 inspect all client setup
//
// Secret enrolment is deliberately excluded: the authority derives a verifier from the secret, so
// credentials must be minted on the authority host. This reports which are missing and stops short
// of inventing them.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { resolveLaunchdNode } from "./launchd-node.mjs";

const CHECK_ONLY = process.argv.includes("--check");
const PROBER_ONLY = process.argv.includes("--prober-only");
const JOBS_ONLY = process.argv.includes("--jobs-only");
const HOME = os.homedir();
const USER = os.userInfo().username;
const NODE = resolveLaunchdNode();
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const GATE_DIR = path.join(HOME, ".pi/agent/claude-permit-gate");
const CONFIG_FILE = path.join(GATE_DIR, "authority-client.json");
const AGENTS_DIR = path.join(HOME, "Library/LaunchAgents");
const LOG_DIR = path.join(HOME, "Library/Logs/Claude Permit Authority");
const ORIGIN = process.env.CLAUDE_PERMIT_GATE_ORIGIN ?? "https://ruminaider.tail252378.ts.net";
const AUTHORITY_ID = process.env.CLAUDE_PERMIT_AUTHORITY_ID ?? "ce298942-e550-44f2-8566-b45ea813d01c";
// The Keychain account names credentials already enrolled with the authority, so an existing
// configuration is authoritative. Deriving it from the hostname would silently point a working
// machine at credentials that do not exist.
const existingAccount = (() => { try { return JSON.parse(fs.readFileSync(path.join(HOME, ".pi/agent/claude-permit-gate/authority-client.json"), "utf8")).keychain?.snapshotRead?.account; } catch { return undefined; } })();
const KEYCHAIN_ACCOUNT = process.env.CLAUDE_PERMIT_KEYCHAIN_ACCOUNT ?? existingAccount ?? os.hostname().split(".")[0].replace(/[^A-Za-z0-9_-]/g, "");
const PROBER_KEYCHAIN_ACCOUNT = "prober";
// The identity the first machine's prober already publishes under. A machine holding that machine's
// prober credential keeps it; any other machine mints its own, because the authority rejects a
// repeated (installation, scope) enrolment and orders publications per installation.
const ENROLLED_PROBER_INSTALLATION_ID = "e478e53b-3ed3-48a0-9932-cda84c889e8f";
const PROBER_INSTALLATION_ID = process.env.CLAUDE_PERMIT_PROBER_INSTALLATION_ID;
const LANES = {
  "anthropic-a": { port: 8791, accountBindingId: "6da67cea-ef88-4093-94b8-54b39c1b1ea2" },
  "anthropic-b": { port: 8792, accountBindingId: "49c0e5bf-478c-4752-ab23-89f7e8b64626" },
  "anthropic-c": { port: 8793, accountBindingId: "417c2d6d-edce-4811-bcb2-5567e6fbb683" },
  "anthropic-d": { port: 8794, accountBindingId: "5f612820-7146-4757-abd0-3cbab41732ee" },
};
const SCOPES = [["permit:mutate", "claude-permit-authority-permit-mutate"], ["snapshot:read", "claude-permit-authority-snapshot-read"], ["allowance:publish", "claude-permit-authority-allowance-publish"]];

const results = [];
const record = (step, state, detail) => results.push({ step, state, detail });
const wouldChange = () => results.some((r) => r.state === "changed" || r.state === "missing");

function ensureConfig() {
  fs.mkdirSync(GATE_DIR, { recursive: true, mode: 0o700 });
  let config;
  try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { config = undefined; }
  // The installation id identifies this machine to the authority and must never be shared or reused:
  // enrolment rejects a repeated installation and scope pair, even after revocation.
  const installationId = config?.installationId && /^[0-9a-f-]{36}$/i.test(config.installationId) ? config.installationId : crypto.randomUUID();
  // The allowance prober publishes under its own identity, and the authority orders publications by
  // (installation, lane), so a second machine's prober needs an id of its own or the two machines
  // invalidate each other's sequences. The first machine keeps the identity already enrolled.
  const proberCredentialPresent = spawnSync("/usr/bin/security", ["find-generic-password", "-s", "claude-permit-authority-allowance-publish", "-a", PROBER_KEYCHAIN_ACCOUNT], { stdio: "ignore" }).status === 0;
  const proberInstallationId = config?.proberInstallationId && /^[0-9a-f-]{36}$/i.test(config.proberInstallationId)
    ? config.proberInstallationId
    : PROBER_INSTALLATION_ID ?? (proberCredentialPresent ? ENROLLED_PROBER_INSTALLATION_ID : crypto.randomUUID());
  const desired = { schemaVersion: 1, mode: "authority-client", origin: ORIGIN, expectedAuthorityId: AUTHORITY_ID, installationId, proberInstallationId, keychain: Object.fromEntries(SCOPES.map(([scope, service]) => [scope === "permit:mutate" ? "permitMutate" : scope === "snapshot:read" ? "snapshotRead" : "allowancePublish", { service, account: KEYCHAIN_ACCOUNT }])), monitorSource: "authority", publisherEnabled: true, lanes: LANES };
  const current = config ? JSON.stringify(config) : "";
  if (current === JSON.stringify(desired) && (fs.statSync(CONFIG_FILE).mode & 0o077) === 0) { record("client config", "ok", installationId); return desired; }
  if (CHECK_ONLY) { record("client config", config ? "changed" : "missing", installationId); return desired; }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(desired, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
  record("client config", "changed", `${config ? "updated" : "created"} ${installationId}`);
  return desired;
}

function ensureShellEnvironment() {
  const file = path.join(HOME, ".zshenv");
  const block = `\n# Claude permit authority client mode (managed by bootstrap-client.mjs)\nexport CLAUDE_PERMIT_GATE_MODE=authority-client\nexport CLAUDE_PERMIT_GATE_ORIGIN=${ORIGIN}\nexport CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG="$HOME/.pi/agent/claude-permit-gate/authority-client.json"\n`;
  let contents = "";
  try { contents = fs.readFileSync(file, "utf8"); } catch {}
  if (contents.includes("CLAUDE_PERMIT_GATE_MODE=authority-client")) { record("shell environment", "ok", "~/.zshenv"); return; }
  if (CHECK_ONLY) { record("shell environment", "missing", "~/.zshenv"); return; }
  fs.appendFileSync(file, block);
  record("shell environment", "changed", "appended to ~/.zshenv");
}

// A plist is rewritten only when its content differs, so re-running does not churn launchd.
function ensureAgent(label, plist, { optional = false } = {}) {
  const file = path.join(AGENTS_DIR, `${label}.plist`);
  if (!CHECK_ONLY) {
    fs.mkdirSync(AGENTS_DIR, { recursive: true });
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
  let existing = "";
  try { existing = fs.readFileSync(file, "utf8"); } catch {}
  const loaded = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/${label}`], { stdio: "ignore" }).status === 0;
  if (existing === plist && loaded) { record(label, "ok", optional ? "optional" : "required"); return; }
  if (CHECK_ONLY) { record(label, existing ? "changed" : "missing", optional ? "optional" : "required"); return; }
  // A running prober may be in the middle of an OAuth refresh. Never boot it out: retry when idle.
  if (label === "com.longweekendprojects.claude-allowance-prober" && loaded) {
    const status = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/${label}`], { encoding: "utf8" });
    if (status.status !== 0 || /\bpid\s*=\s*\d+\b/.test(status.stdout ?? "")) {
      record(label, "error", "job may be running; retry when idle");
      return;
    }
  }
  if (label === "com.longweekendprojects.claude-allowance-prober") {
    // Validate before stopping the old job; a malformed new path must not take polling offline.
    const candidate = `${file}.candidate.${process.pid}`;
    try {
      fs.writeFileSync(candidate, plist, { mode: 0o600 });
      if (spawnSync("/usr/bin/plutil", ["-lint", candidate], { stdio: "ignore" }).status !== 0) {
        record(label, "error", "plist failed lint; previous job unchanged");
        return;
      }
      if (loaded && spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" }).status !== 0) {
        record(label, "error", "could not unload idle job; previous job unchanged");
        return;
      }
      fs.renameSync(candidate, file);
    } finally { fs.rmSync(candidate, { force: true }); }
  } else {
    fs.writeFileSync(file, plist);
    if (spawnSync("/usr/bin/plutil", ["-lint", file], { stdio: "ignore" }).status !== 0) { record(label, "error", "plist failed lint"); return; }
    spawnSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
  }
  // launchd unloads asynchronously; bootstrapping a label still tearing down fails with EIO.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/${label}`], { stdio: "ignore" }).status !== 0) break;
    spawnSync("/bin/sleep", ["0.1"], { stdio: "ignore" });
  }
  const boot = spawnSync("/bin/launchctl", ["bootstrap", `gui/${process.getuid()}`, file], { stdio: "ignore" });
  if (boot.status !== 0 && label === "com.longweekendprojects.claude-allowance-prober") {
    // Do not leave an updated plist that looks current while launchd still has the old job (or none).
    if (existing) fs.writeFileSync(file, existing);
    else fs.rmSync(file, { force: true });
    const restored = existing && loaded ? spawnSync("/bin/launchctl", ["bootstrap", `gui/${process.getuid()}`, file], { stdio: "ignore" }).status === 0 : !loaded;
    record(label, "error", restored ? "bootstrap failed; previous job restored" : "bootstrap failed; check previous job manually");
    return;
  }
  record(label, boot.status === 0 ? "changed" : "error", boot.status === 0 ? "installed" : "bootstrap failed");
}

// `keepAlive: "crash"` restarts a job that fails but respects a deliberate Quit. Plain `true` makes
// the menu bar app unquittable: it reappears seconds after the operator quits it, which is what
// turned a broken launch into something nobody could stop.
const plist = (label, args, { env = {}, keepAlive = true, interval } = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `\n    <string>${a}</string>`).join("")}
  </array>${Object.keys(env).length ? `
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env).map(([k, v]) => `\n    <key>${k}</key><string>${v}</string>`).join("")}
  </dict>` : ""}
  <key>RunAtLoad</key><true/>${interval ? `
  <key>StartInterval</key><integer>${interval}</integer>` : ""}${keepAlive === "crash" ? `
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>` : keepAlive ? `
  <key>KeepAlive</key><true/>` : ""}
  <key>StandardOutPath</key><string>${LOG_DIR}/${label.split(".").pop()}.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/${label.split(".").pop()}.err.log</string>
</dict>
</plist>
`;

// The exporter was installed separately on some machines. Repair its interpreter without changing
// its bind address, port, script location, or other settings, and do not opt new machines into it.
function ensureExporter() {
  const label = "com.longweekendprojects.claude-authority-exporter";
  const file = path.join(AGENTS_DIR, `${label}.plist`);
  if (!fs.existsSync(file)) { record(label, "ok", "not installed, skipped"); return; }
  try {
    const definition = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    if (definition.Label !== label || !Array.isArray(definition.ProgramArguments) || definition.ProgramArguments.length < 2) throw new Error("invalid exporter plist");
    definition.ProgramArguments[0] = NODE;
    const contents = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(definition), encoding: "utf8" });
    ensureAgent(label, contents, { optional: true });
  } catch { record(label, "error", "could not repair exporter plist"); }
}

function checkCredentials() {
  const missing = SCOPES.filter(([, service]) => spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT], { stdio: "ignore" }).status !== 0).map(([scope]) => scope);
  if (!missing.length) record("keychain credentials", "ok", `account ${KEYCHAIN_ACCOUNT}`);
  else record("keychain credentials", "missing", `enrol on the authority host: ${missing.join(", ")}`);
}

// Without this credential the prober still polls, refreshes tokens, and reports dead sign-ins; it
// writes its readings to this machine's usage files instead of publishing them to the shared pool.
function checkProberCredential(config) {
  const present = spawnSync("/usr/bin/security", ["find-generic-password", "-s", config.keychain.allowancePublish.service, "-a", PROBER_KEYCHAIN_ACCOUNT], { stdio: "ignore" }).status === 0;
  if (present) record("prober publish credential", "ok", `account ${PROBER_KEYCHAIN_ACCOUNT}`);
  else record("prober publish credential", "ok", `optional; local readings only until allowance:publish is enrolled for installation ${config.proberInstallationId}`);
}

// A local daemon on an A-D port means this machine is scheduling permits by itself, which spends the
// shared account's capacity without the authority knowing. Only stop one that is provably idle.
function stopLocalLaneDaemons() {
  const stopped = [];
  for (const [, lane] of Object.entries(LANES)) {
    const pid = spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${lane.port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout?.trim().split("\n")[0];
    if (!pid) continue;
    const managed = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/com.longweekendprojects.claude-permit-lane.${Object.keys(LANES).find((k) => LANES[k].port === lane.port)}`], { stdio: "ignore" }).status === 0;
    if (managed) continue;   // this machine is the authority host; its lane jobs own these ports
    const health = spawnSync("/usr/bin/curl", ["-sS", "--max-time", "2", `http://127.0.0.1:${lane.port}/health`], { encoding: "utf8" }).stdout ?? "";
    let idle = false;
    try { const parsed = JSON.parse(health); idle = parsed.active === 0 && parsed.queued === 0; } catch {}
    if (!idle) { record("local lane daemons", "error", `port ${lane.port} is busy; rerun when idle`); return; }
    if (CHECK_ONLY) { stopped.push(lane.port); continue; }
    process.kill(Number(pid));
    stopped.push(lane.port);
  }
  if (!stopped.length) record("local lane daemons", "ok", "none listening");
  else record("local lane daemons", CHECK_ONLY ? "changed" : "changed", `${CHECK_ONLY ? "would stop" : "stopped"} ${stopped.join(", ")}`);
}

function verifyAuthority(config) {
  let token;
  try { token = execFileSync("/usr/bin/security", ["find-generic-password", "-s", config.keychain.snapshotRead.service, "-a", config.keychain.snapshotRead.account, "-w"], { encoding: "utf8" }).trim(); }
  catch { record("authority reachability", "missing", "no snapshot:read credential yet"); return; }
  const out = spawnSync("/usr/bin/curl", ["-sS", "--max-time", "5", "-H", `authorization: Bearer ${token}`, `${config.origin}:${LANES["anthropic-a"].port}/v1/health`], { encoding: "utf8" }).stdout ?? "";
  try {
    const health = JSON.parse(out);
    if (health.status === "ready" && health.authorityId === config.expectedAuthorityId) record("authority reachability", "ok", `lane A ready, term ${health.laneTerm}`);
    else record("authority reachability", "error", health.error?.code ?? "unexpected health response");
  } catch { record("authority reachability", "error", "no response"); }
}

const proberLabel = "com.longweekendprojects.claude-allowance-prober";
const ensureProber = () => ensureAgent(proberLabel, plist(proberLabel, [NODE, path.join(REPO, "scripts/allowance-prober.mjs")], { keepAlive: false, interval: 90 }));
const ensureClientJobs = () => {
  ensureExporter();
  ensureAgent("com.longweekendprojects.claude-lane-sampler", plist("com.longweekendprojects.claude-lane-sampler", [NODE, path.join(REPO, "scripts/lane-sampler.mjs")]), { optional: true });
  // The prober keeps idle lanes' allowance current; the syncer feeds shared readings to this machine.
  ensureProber();
  ensureAgent("com.longweekendprojects.claude-allowance-syncer", plist("com.longweekendprojects.claude-allowance-syncer", [NODE, path.join(REPO, "scripts/allowance-syncer.mjs")], { keepAlive: false, interval: 60 }));
  // The watchdog turns automatic bypass on and off for the whole machine, whatever gate version each
  // session loaded. The authority host never detaches: its lane jobs own the ports a bypass would use.
  const watchdogLabel = "com.longweekendprojects.claude-authority-watchdog";
  const authorityHost = Object.keys(LANES).some((provider) => fs.existsSync(path.join(AGENTS_DIR, `com.longweekendprojects.claude-permit-lane.${provider}.plist`)));
  if (authorityHost) record(watchdogLabel, "ok", "authority host, skipped");
  else ensureAgent(watchdogLabel, plist(watchdogLabel, [NODE, path.join(REPO, "scripts/authority-watchdog.mjs")], { keepAlive: "crash" }));
};
const report = () => {
  const width = Math.max(...results.map((r) => r.step.length));
  for (const { step, state, detail } of results) process.stdout.write(`${state.padEnd(8)} ${step.padEnd(width)}  ${detail}\n`);
  if (results.some((r) => r.state === "error")) process.exitCode = 2;
  else if (CHECK_ONLY && wouldChange()) process.exitCode = 1;
};
if (PROBER_ONLY) {
  ensureProber();
  report();
} else if (JOBS_ONLY) {
  ensureClientJobs();
  report();
} else {
const config = ensureConfig();
ensureShellEnvironment();
ensureAgent("com.longweekendprojects.claude-permit-env", plist("com.longweekendprojects.claude-permit-env", ["/bin/sh", "-c", `launchctl setenv CLAUDE_PERMIT_GATE_MODE authority-client; launchctl setenv CLAUDE_PERMIT_GATE_ORIGIN ${ORIGIN}; launchctl setenv CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG ${CONFIG_FILE}`], { keepAlive: false }));
ensureClientJobs();
const monitorApp = path.join(HOME, "Applications/Claude Lane Monitor.app/Contents/MacOS/ClaudeLaneMonitor");
// The monitor is the one job that must run in the login session: it reads its bearer from the
// Keychain, which a job bootstrapped from a remote shell can never reach. Leaving it alone here
// keeps a remote run from silently replacing a working job with an unreachable one.
const remoteShell = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
if (remoteShell && fs.existsSync(monitorApp)) record("com.longweekendprojects.claude-lane-monitor", "ok", "left alone; run from Terminal at the machine");
else if (fs.existsSync(monitorApp)) ensureAgent("com.longweekendprojects.claude-lane-monitor", plist("com.longweekendprojects.claude-lane-monitor", [monitorApp], { keepAlive: "crash", env: { CLAUDE_PERMIT_GATE_MODE: "authority-client", CLAUDE_PERMIT_GATE_ORIGIN: ORIGIN, CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG: CONFIG_FILE } }), { optional: true });
else record("com.longweekendprojects.claude-lane-monitor", "ok", "monitor app not installed, skipped");
checkCredentials();
checkProberCredential(config);
stopLocalLaneDaemons();
verifyAuthority(config);

report();
}
