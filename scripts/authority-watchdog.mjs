#!/usr/bin/env node
// Machine-wide automatic bypass. Each Pi session detects an unreachable authority on its own, but
// only with the gate version it loaded at startup. On 2026-12-02 a session on aviary that had run
// since before v0.4.39 waited ten minutes on a Tailscale outage, because nothing in it could detach.
// This LaunchAgent watches the authority for the whole machine, independent of any session's
// version, and writes or clears the same bypass file. Every gate version since v0.4.37 rereads that
// file while a request waits, so a waiting request moves to local gating within a second.
//
// It probes /v1/health on every lane without credentials. The lane answers 401 with its own JSON
// error, which proves the lane is reachable; Tailscale serve answers 502 with no such body when the
// lane behind it is down. Skipping the Keychain keeps the job working when it is installed over SSH.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ATTACHED_PROBE_MS = 5_000;
const DETACHED_PROBE_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

// True only when the lane itself answered: any JSON body with schemaVersion 1, whatever the status.
export function probeLane(origin, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const base = new URL(origin); const transport = base.protocol === "http:" ? http : https;
    let settled = false; let timer; const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    let request;
    try { request = transport.request({ hostname: base.hostname, ...(net.isIP(base.hostname) ? {} : { servername: base.hostname }), port, method: "GET", path: "/v1/health", headers: { accept: "application/json", "cache-control": "no-store" } }, (response) => {
      let text = ""; response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; if (text.length > 65_536) request.destroy(); });
      response.on("end", () => { try { const body = JSON.parse(text); done(typeof body === "object" && body !== null && body.schemaVersion === 1); } catch { done(false); } });
      response.on("error", () => done(false));
    }); } catch { done(false); return; }
    // One deadline covers DNS, connect, TLS and the response: a dropped Tailscale link can hold a socket open for minutes.
    timer = setTimeout(() => { request.destroy(); done(false); }, timeoutMs);
    request.on("error", () => done(false)); request.on("close", () => done(false)); request.end();
  });
}

export function createWatchdog({ gate, file, origin, ports, probeLane: probe = probeLane, log = () => {} }) {
  let lastSilent = "";
  const probeRound = async () => {
    const results = await Promise.all(ports.map((port) => probe(origin, port)));
    const silent = ports.filter((_, i) => !results[i]).join(", ");
    if (silent !== lastSilent) log(silent ? `no answer from port ${silent}` : "every lane answers");
    lastSilent = silent; return results;
  };
  // Rejoining needs every lane, as in each session. Detaching needs every lane silent: one lane down on
  // the authority host is that lane's problem, and must not take the whole machine off the shared pool.
  const auto = gate.createAutoBypass({ file, probe: async () => (await probeRound()).every(Boolean), log });
  // One round; returns the delay before the next. A manual bypass is left alone and not probed.
  const step = async () => {
    const state = gate.readBypassState(file, Date.now(), false);
    if (gate.isAutomaticBypass(state)) await auto.tick();
    else if (!state.enabled) auto.observe((await probeRound()).some(Boolean));
    return gate.isAutomaticBypass(gate.readBypassState(file, Date.now(), false)) ? DETACHED_PROBE_MS : ATTACHED_PROBE_MS;
  };
  return { step };
}

async function main() {
  const log = (message) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);
  let gate;
  // Node 22.18 and later load the gate's TypeScript directly. Exit 0 so launchd does not restart a job that cannot run.
  try { gate = await import("../index.ts"); } catch (error) { process.stderr.write(`${new Date().toISOString()} cannot load the gate: ${error?.message ?? error}\n`); return; }
  if (gate.isAuthorityHost()) { log("this Mac is the authority host; it never detaches, so the watchdog exits"); return; }
  const configFile = process.env.CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG || path.join(os.homedir(), ".pi/agent/claude-permit-gate/authority-client.json");
  let config;
  try { config = JSON.parse(fs.readFileSync(configFile, "utf8")); } catch (error) { process.stderr.write(`${new Date().toISOString()} cannot read ${configFile}: ${error?.message ?? error}\n`); return; }
  const ports = Object.values(config.lanes ?? {}).map((lane) => lane?.port).filter(Number.isInteger);
  if (config.mode !== "authority-client" || typeof config.origin !== "string" || !ports.length) { process.stderr.write(`${new Date().toISOString()} ${configFile} is not an authority client configuration\n`); return; }
  const watchdog = createWatchdog({ gate, file: gate.bypassStatePath(configFile), origin: config.origin, ports, log });
  log(`watching ${config.origin} on ports ${ports.join(", ")}`);
  for (;;) { let delay = ATTACHED_PROBE_MS; try { delay = await watchdog.step(); } catch (error) { log(`probe round failed: ${error?.message ?? error}`); } await new Promise((resolve) => setTimeout(resolve, delay)); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
