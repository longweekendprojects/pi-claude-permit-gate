# Automatic bypass and automatic return

## Request

On 2026-12-02 the operator reported that an authority client does not continue on its own when the main server (ruminaider) or Tailscale is unreachable, and does not return to the shared authority when the link recovers. The operator wants both directions to happen automatically. This has caused many failures on albot and albot-on-the-fly.

This reverses the lesson "A fail-closed remote client needs an operator-owned detach switch, not an automatic fallback". The operator accepted the trade-off on 2026-09-03 ("i won't be coding on multiple machines at once most likely") and now asks for automation. During a partition, a detached machine and the other machines can together run more requests on one account than the authority allows.

## Evidence (lane sampler logs, read 2026-12-02)

The lane sampler on each client checks lane health every 5 s and logs `lane-samples.jsonl`.

- **albot-on-the-fly (aviary):** anthropic-a was unreachable from 2026-11-30T11:23:58Z to 2026-12-01T00:16:54Z, 8,760 samples in a row, all "The operation was aborted due to timeout". Sessions there had no path forward for 13 hours.
- **albot-on-the-fly, 2026-12-01T04:48Z to 05:10Z:** the link flapped. Outages of 1 to 4 minutes alternated with single healthy samples, so the link was up for 5 to 10 s at a time.
- **albot.local, 2026-12-01T09:10Z to 2026-12-02T21:22Z:** only isolated single-sample timeouts, 5 s each. No outage long enough to need a bypass.

Consequences for the design: one healthy probe proves nothing during flapping, so return needs sustained health, and isolated 5 s timeouts must never detach.

## Current behavior (index.ts)

- An authority client retries every unanswered request forever (`sendRetry`, `createTicket`, `sendOperation`). A request waits in `before_provider_request` until the network returns.
- Bypass is a machine-wide owner-only file, `authority-client-bypass-v1.json`. Every session rereads it before each request. A 1 s watcher aborts waiting acquisitions and completions when it turns on, and the request moves to the local lane daemon on the same port.
- Only the operator writes the file: `/claude-permit-bypass on|off` or the monitor's "Bypass main server" switch. An expiry is optional.
- The authority releases a lease that stops renewing after two renew deadlines (`expireAndQuarantine`), so an abandoned lease frees itself.

## Design

1. **Detect.** The authority client reports each request outcome. An outcome counts as unreachable when no HTTP answer arrived, or when the answer is a 502 or 504 without an authority error body, which is a proxy that cannot reach the lane. Any other answer counts as reachable, including refusals and a 401. Aborts and Keychain failures are ignored.
2. **Bound each request.** The connection, including DNS and the TLS handshake, must finish within 10 s, and the whole request within 45 s. Node's socket timeout starts only after connecting, so before this change a host the tailnet could not route to waited for the system connect timeout of about 75 s.
3. **Engage.** When a process has seen unreachable outcomes for at least 20 s (`CLAUDE_PERMIT_GATE_AUTO_BYPASS_AFTER_MS`, 0 turns the feature off) with at least two failures and no reachable outcome in between, it writes an automatic bypass. Failures more than 90 s apart start a new streak, so a failure before a sleep and one after it never detach. It writes only when no bypass is on, so a manual bypass is never replaced.
4. **Record.** An automatic bypass is the same file with `reason: "automatic: main server unreachable"` and an expiry 10 minutes out. Older gate versions and the monitor already accept this file as an ordinary bypass, so no schema change is needed.
5. **Return.** Every authority-client process runs a 10 s timer. While the bypass on disk is automatic, it sends one uncached, single-attempt health request to each of the four lanes with a 5 s timeout. After three consecutive rounds in which every lane answers as this authority, it removes the file if the file is still the same automatic bypass. Probe rounds more than 90 s apart start the count over. While probes fail, it pushes the expiry out again once less than half remains.
6. **Fallback for idle machines.** If no process is alive to renew, the automatic bypass expires on its own. The next request tries the authority again and re-engages if it is still unreachable.
7. **Authority host.** The authority host never detaches on its own. Its lane jobs own the loopback ports that a bypass would give to local daemons. A local daemon there would either queue against the authority with the wrong protocol or take a port the authority needs to restart. The gate recognizes the host by the `com.longweekendprojects.claude-permit-lane.*` LaunchAgents, as `bootstrap-client.mjs` does.
8. **Monitor.** The menu shows an automatic bypass as on, with a note that the main server is unreachable. Turning the switch off clears it. Turning it on makes it a manual bypass, which never ends on its own.

## Falsification

- A brief blip must not detach: a lane restart (seconds of connection refused) or a wake from sleep (one reset) must keep the machine attached. A test drives two failures under 20 s apart and expects no file.
- A manual bypass must never be cleared or replaced by the automatic path. A test covers both.
- A request already waiting on an unreachable authority must reach the local lane without operator action. A test drives the client with a request function that never answers and expects the acquisition to end as bypassed.
- Return must happen without operator action once health answers. A test expects the file removed after three good probes.
- A failure before a sleep and one after it must not detach, and healthy probes across a sleep must not rejoin. A test covers both.
- A host that accepts TCP but never completes TLS must fail at the connection deadline. A test covers it.
- The authority host must never detach on its own. A test covers the detection.

## Risks

- Double-spend during a partition, accepted by the operator.
- Flapping on a link that alternates. The 20 s engage threshold, 30 s minimum hold, and two good probes damp it.
- Many sessions probing at once. Four 5 s health GETs per process every 10 s, only while automatic bypass is on.
- A lane that stays down on the authority keeps a detached client local until that lane recovers. All four lanes answered on 2026-12-02.
- A probe can read the automatic file, then the operator can write a manual one, and then the probe can remove it. The window is between one read and one unlink. A lock would not help, because older gate versions and the monitor do not take it. Accepted.
- Permits granted before a switch finish on the pool that granted them, as they already do for a manual switch.

## Status

- An oracle critique on 2026-12-02 raised eight findings. Adopted: the authority-host guard, the connection and total deadlines, and the sleep-gap resets. Already handled by the implementation: uncached single-attempt probes, every lane required, Keychain failures and aborts ignored, and a 401 not counted as unreachable. Not adopted as out of proportion: a shared writer lock, which older readers ignore; per-lane bypass files; verifying recovery with a mutation; and a single per-machine probe owner.
- Implemented with tests in `test/auto-bypass.test.mjs`. Released in v0.4.39.
- 2026-12-02 23:47 to 23:57 UTC: a Tailscale outage on aviary did not detach it. The one session sending Claude requests (pid 28252) had run since Nov 29 on v0.4.37 and never reloaded. Its acquire-timing line shows 19 health requests over 620 s, one of them 68.8 s long, which the 0.4.39 deadlines would have cut to 45 s. Session-side detection only reaches sessions that loaded 0.4.39, so the per-machine probe owner the oracle suggested is needed after all.
- Fix in v0.4.40: `scripts/authority-watchdog.mjs`, a LaunchAgent on each client, runs the same `createAutoBypass` rules against unauthenticated lane health checks. It detaches only when every lane is silent, so one lane down on the authority host does not detach the machine; rejoining still needs every lane. v0.4.37 already accepts the `reason` key and aborts a waiting request when the file appears, so old sessions move too. Unauthenticated checks keep it working when installed over SSH, where the Keychain is out of reach. Tests: `test/authority-watchdog.test.mjs`; live probe against the authority answered on all four lanes, a blackholed address failed in 5 s, and an unknown host failed at once.
