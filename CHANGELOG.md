# Changelog

## 0.4.42 - 2026-12-26

- Remove retired Claude Account D (`anthropic-d`, port `8794`) from the permit client, authority scripts, prober, syncer, watchdog, and protocol schema; active Claude lanes are now A, B, and C.
- Continue accepting legacy four-lane `authority-client.json` configs and verifier stores that still name `anthropic-d` without polling or enabling Lane D.

## 0.4.41 - 2026-12-11

- Accept any stable Pi 1.x release (>= 1.3.0) with a matching `pi-ai` package and verified locked `AuthStorage`/`createModels` contract in the allowance prober, so routine Pi upgrades no longer break allowance polling and Fable weekly windows.
- Preserve unexpired Fable weekly readings in local usage files written by the allowance prober and allowance syncer, and log Fable percentages in authority-publish mode.

## 0.4.40 - 2026-12-02

- Add a background watchdog that bypasses the main server for the whole machine. Automatic bypass in 0.4.39 ran only inside sessions started on 0.4.39 or later, so a long-running session on aviary waited ten minutes through a Tailscale outage. The watchdog needs no session and moves waiting requests in sessions on 0.4.37 or later. `bootstrap-client.mjs --jobs-only` installs it on client machines.

## 0.4.39 - 2026-12-02

- Bypass the main server automatically. When the authority gives no answer for 20 seconds, the machine gates Claude on its own, and requests already waiting move over. It rejoins the authority after three healthy checks of all four lanes, 10 seconds apart. A bypass the operator set is never replaced or removed.
- Give each authority request a 10 second connection deadline and a 45 second total deadline. An unreachable host used to hold a request for the system connect timeout.
- The authority host never bypasses on its own, because its lane jobs hold the lane ports.

## 0.4.35 - 2026-11-25

- Show recent model overloads in the Claude Lane Monitor. Sessions report each overloaded reply to their lane, and the lane counts them per model for five minutes. A report never pauses the lane.
- The authority no longer pauses a lane when an older client (v0.4.33 or earlier) reports an overload. Deploying the authority ends overload pauses from every Mac, including sessions that have not reloaded.

## 0.4.34 - 2026-11-25

- Stop pausing a whole lane after an overload. An overload affects one model, so one overloaded model no longer stalls every other model on the account. Rate limits still pause the lane.
- Remove the `CLAUDE_PERMIT_GATE_OVERLOADED_COOLDOWN_MS` setting.

## 0.4.33 - 2026-11-24

- Reject unexpected Host and Origin headers on local requests and require JSON on control POSTs.
- Let operators require a local token after upgrading daemons and reloading clients.
- Block Claude requests when a local provider-port map is invalid and report the bad entry.
- Use the default local port map for empty or whitespace-only overrides.
- Report why a local permit request was refused without interrupting its wait.
- Count local admission rejections and control POSTs without a valid token in `/health`.
- Write rate-limited rejection messages and token creation failures to the daemon log.
- Show the resolved token directory when a local daemon starts listening.
