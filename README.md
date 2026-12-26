# pi-claude-permit-gate

A shared concurrency gate for native Anthropic Claude requests in [Pi](https://github.com/badlogic/pi-mono).

When several Pi sessions use the same Claude account, this extension queues direct provider requests before they reach Anthropic. Each configured provider has a local permit pool, so account lanes remain independent while requests on the same account stay within its shared concurrency limit.

## Install

Install an immutable release tag:

```bash
pi install git:github.com/longweekendprojects/pi-claude-permit-gate@v0.4.11
```

Pinned Git packages stay on their configured release when `pi update --extensions` runs. To upgrade, change the pinned source in Pi settings and any package lockfile together, then reconcile the installed package with `pi update --extension git:github.com/longweekendprojects/pi-claude-permit-gate@<version>`. If a managed dotfiles setup owns Pi settings and its lockfile, make that change through the dotfiles workflow instead of running `pi install` separately. The existing scheduled allowance prober reads its script from the Pi installation. Updates within the same package source take effect on its next run; switching from Git to npm requires a one-time LaunchAgent path migration. From the newly installed package, run `node scripts/bootstrap-client.mjs --prober-only --check`, then `node scripts/bootstrap-client.mjs --prober-only` when the prober is idle. Verify the new path and a successful scheduled run before removing the old Git package. The command changes only the prober job, not credentials or other jobs; Pi warns on startup if the prober points to another package location. The separate Claude Lane Monitor app has its own installer.

Client LaunchAgents use a working `/opt/homebrew/bin/node`, then `/usr/local/bin/node`, then the current Node interpreter.
Run `node scripts/bootstrap-client.mjs --jobs-only` to repair background jobs without changing client settings or stopping local lanes.
Add `--check` to inspect those jobs without changing them.
The allowance prober locates Pi separately through `PI_CLI_PATH`, `PATH`, a mise shim, or a global Node installation.
It reports an error when Pi is missing or unsupported, rather than silently skipping allowance polls.

Start a new Pi session or run `/reload`, then inspect the local pools:

```text
/claude-permit
```

The extension starts each daemon on demand. It gates only configured Anthropic-family providers and leaves all other providers unchanged.

## What it does

- Binds current permit acquisition to the preflighted daemon instance and blocks provenance, provider, or protocol mismatches.
- Acquires one local permit before each mapped Anthropic provider request.
- Shares a fair, round-robin queue among local Pi sessions that use the same provider.
- Releases permits after a response, an agent exit, or session shutdown.
- Renews live permits and reclaims abandoned permits after the configured lease timeout.
- Backs off after Anthropic rate limits, then gradually restores concurrency. An overload affects one model, not the account, so it does not pause the pool; Pi's own retry backs off the failed request.
- In shared-authority mode, reports each overloaded reply to its lane. The Claude Lane Monitor then shows which models were overloaded on which lanes in the last five minutes.
- Keeps waiting if its daemon is unavailable, rather than sending an ungated request.

It does not proxy provider traffic, read credentials, register providers, select accounts, or modify provider payloads.

## Shared-authority protocol

The future authenticated, cross-machine authority has one normative owner: [Authority Protocol v1](docs/authority-protocol-v1.md) and its [machine-validatable schema](protocol/authority-v1.schema.json). This README intentionally does not duplicate authority DTOs, error codes, or retry rules.

The protocol is build-only until its documented H1, deployment, identity, timing, and approval gates are met. Validate its canonical fixtures without dependencies:

```bash
node scripts/validate-authority-contract.mjs
```

### Authority administration

`authority-admin.mjs` is a local-only operator tool. It creates lane state, changes a lane's concurrency ceiling, enrolls or rotates verifier records, revokes one token or installation, drains or resumes a stopped lane, and reconciles one uncertain lease only after explicit approval. It never exposes these actions as HTTP routes.

A lane keeps its concurrency in persisted state, so `CLAUDE_PERMIT_GATE_MAX` applies only at bootstrap. Changing the ceiling afterwards is an offline action against a stopped lane, and it refuses any reduction below the capacity already leased:

```bash
node scripts/authority-admin.mjs capacity \\
  --provider anthropic-a --maximum-concurrency 4 \\
  --backup-path ~/lane-8791.backup.json
```

Raising the ceiling does not raise live concurrency by itself. The scheduler climbs into the new headroom one step per renew interval, and backs off again after a rate limit.

Authority mode reads the shared owner-only verifier store at `~/Library/Application Support/Claude Permit Authority/verifiers-v1.json`. Each lane also requires its non-secret `CLAUDE_PERMIT_GATE_ACCOUNT_BINDING_ID`; every request body must match that lane binding.

Bearer secrets are accepted only from standard input. The tool stores the bearer clients read, `<token-id>.<secret>`, in macOS Keychain by sending the `add-generic-password` command to `security -i` on standard input. It reads the item back to confirm the write, writes only SHA-256 verifiers to disk, and emits no secret value. Keychain writes fail in a non-interactive SSH session. Do not pass a bearer value through an argument, environment variable, file, log, or fixture.

A token stops working at its expiry time, and clients then fail with "authority refused this machine's token". Rotate an expired token the same way as a live one. A revoked token cannot be rotated.

```bash
# The generator and admin process exchange the bearer only through a pipe.
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' | \
  node scripts/authority-admin.mjs enroll \
    --installation-id <installation-uuid> \
    --scope permit:mutate \
    --lanes anthropic-a,anthropic-b,anthropic-c \
    --token-id <opaque-token-id> \
    --keychain-service <keychain-service> \
    --keychain-account <keychain-account> \
    --expires-at-epoch-ms <expiry-epoch-ms>

# Rotation retains one predecessor/successor verifier overlap with the same owner, role, and lanes.
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' | \
  node scripts/authority-admin.mjs rotate \
    --old-token-id <old-opaque-token-id> \
    --new-token-id <new-opaque-token-id> \
    --keychain-service <keychain-service> \
    --keychain-account <keychain-account> \
    --expires-at-epoch-ms <expiry-epoch-ms>
```

The lane-state commands require the four explicit authority timing variables from the normative protocol. They refuse a running listener or launchd-owned lane and reserve the loopback port while they operate. `bootstrap` only creates a missing state file. `reconcile` requires a state backup, one uncertain ticket ID, and `--approve-uncertain-reconciliation`; it is the only path that can emit `operator_reconciled`.

```bash
node scripts/authority-admin.mjs bootstrap --provider anthropic-a
node scripts/authority-admin.mjs drain --provider anthropic-a
node scripts/authority-admin.mjs resume --provider anthropic-a
node scripts/authority-admin.mjs revoke --installation-id <installation-uuid>
node scripts/authority-admin.mjs reconcile --provider anthropic-a --ticket-id <uncertain-ticket-uuid> --backup-path <new-backup-path> --approve-uncertain-reconciliation
```

These commands are build artifacts, not authorization to access a live Keychain, state store, daemon, or launchd job. Follow the protocol's deployment and maintenance gates before using them outside a temporary test home.

## Provider pools

The default mapping supports Pi's built-in Anthropic provider and three account-lane aliases:

| Provider | Port |
| --- | ---: |
| `anthropic` | 8790 |
| `anthropic-a` | 8791 |
| `anthropic-b` | 8792 |
| `anthropic-c` | 8793 |

Override the complete provider map when your provider names or ports differ:

```bash
export CLAUDE_PERMIT_GATE_PROVIDER_PORTS='anthropic:8790,anthropic-a:8791,work-claude:8900'
```

An unset, empty, or whitespace-only override uses the default map in local mode. A valid nonblank override gates only the providers it lists. Every Pi process that shares a pool must use the same mapping.

Each entry needs a unique provider name and a port from 1 through 65535. A malformed override blocks built-in Claude providers and names in the override. The gate reports the bad entry instead of using part of the map.

Fix or unset the override and restart Pi. To turn off the gate, restart Pi with `CLAUDE_PERMIT_GATE_DISABLE=1`.

## Configuration

`CLAUDE_PERMIT_GATE_MODE=local` is the default and preserves the local H1 daemon workflow. In local mode, `CLAUDE_PERMIT_GATE_ORIGIN`, `CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG`, `CLAUDE_PERMIT_GATE_DAEMON_MODE`, and every `CLAUDE_PERMIT_GATE_AUTHORITY_*` setting must be absent.

`CLAUDE_PERMIT_GATE_MODE=authority-client` is an explicit shared-authority client. It requires `CLAUDE_PERMIT_GATE_ORIGIN=https://<dns-host>` and an absolute `CLAUDE_PERMIT_GATE_AUTHORITY_CONFIG` path before Pi registers hooks. The owner-only (`0600`) non-secret JSON configuration must conform to `AuthorityClientConfigV1` in the [normative protocol](docs/authority-protocol-v1.md), including its matching origin, authority UUID, stable installation UUID, three Keychain references, monitor fields, and fixed A-C ports/account bindings. If you set `CLAUDE_PERMIT_GATE_PROVIDER_PORTS`, use the same A-C ports. The client accepts and ignores a valid `anthropic-d` entry in older files or `anthropic-d:8794` in older port overrides.

Authority-client requests append each configured lane port to the HTTPS origin. They retrieve only the `permit:mutate` bearer from the configured Keychain reference, verify authority/provider/port/protocol identity before ticket creation, and persist unresolved tickets beside the configuration with owner-only permissions. While attached to the authority they never probe loopback, start a daemon, use a local fallback, or include a working directory in authority payloads; only the explicit operator bypass below detaches a machine to local gating. A lost mutation response reads the ticket before retrying its operation ID, and Pi does not begin another provider request until the previous completion is acknowledged.

### Working off the authority network

When a machine cannot reach the authority host, bypass switches it to its own local daemon pools on the same lane ports, so requests are still gated, but only against local concurrency. The gate does this on its own, and the operator can also do it by hand.

**Automatically.** When the authority gives no answer for 20 seconds, over at least two failed requests in a row, the gate turns bypass on for the whole machine. A request that fails without any answer, or a 502 or 504 from the Tailscale proxy with no authority body, counts as no answer. Any answer from the authority, including a refusal, resets the count, so a lane restart or a single dropped connection never detaches the machine. While this automatic bypass is on, every Pi session checks the health of all three lanes every 10 seconds. After three healthy checks in a row it removes the bypass, and the machine shares the authority pool again. An automatic bypass expires 10 minutes after it was last renewed, and the checks renew it while the authority stays down, so a machine with no running session rejoins on its own. The gate never replaces or removes a bypass the operator set. The authority host never bypasses automatically, because its own lane jobs hold the lane ports. Each authority request must connect within 10 seconds and finish within 45, so an unreachable host is noticed in about 20 seconds. Set `CLAUDE_PERMIT_GATE_AUTO_BYPASS_AFTER_MS=0` to turn automatic bypass off.

A background job, `com.longweekendprojects.claude-authority-watchdog`, applies the same rules for the whole machine. It checks every lane's health without credentials every 5 seconds, and every 10 seconds while bypassed. It turns bypass on only when no lane answers, so one lane down on the authority host does not detach the machine. It works whatever gate version each running session loaded, and needs no Pi session at all. Any gate since v0.4.37 rereads the bypass file while a request waits, so a waiting request in an older session also moves to local gating within a second. `node scripts/bootstrap-client.mjs --jobs-only` installs it on client machines and skips the authority host. Its log is `~/Library/Logs/Claude Permit Authority/claude-authority-watchdog.log`.

**By hand.**

```text
/claude-permit-bypass status
/claude-permit-bypass on          # no expiry
/claude-permit-bypass on 6        # lapses after six hours
/claude-permit-bypass off
```

The toggle takes effect within about a second; no restart is needed. A request already waiting for a shared permit, or still trying to hand one back to an unreachable authority, stops waiting and continues through the local gate instead. Its queued ticket is cancelled in the background when the authority answers, and otherwise expires there. Turning it on drops any shared lease this machine holds without contacting the authority, because the network is usually already gone, and the authority reclaims that lease on its own renewal deadline. Turning it off releases the local permit and returns the machine to the shared pool.

Bypass trades the shared invariant for availability. While it is on, other machines on the same account no longer see this machine's usage, so running them at the same time can over-subscribe the account. The operator accepted that trade for automatic bypass on 2026-12-02.

State lives in an owner-only `authority-client-bypass-v1.json` beside the authority configuration. An automatic bypass is the same file with `reason` set to `automatic: main server unreachable`. Unreadable, malformed, group-readable, or expired state counts as off, so the machine returns to the shared pool rather than silently staying detached. `CLAUDE_PERMIT_GATE_BYPASS=1` pins bypass on for one process and outranks the file; the slash command refuses to fight it.

The daemon reads its settings when it first starts. Each pool defaults to two concurrent requests, starts at two, backs off no lower than one, caps a throttle cooldown at one minute, and reclaims unrenewed permits after five minutes.

| Variable | Default | Purpose |
| --- | ---: | --- |
| `CLAUDE_PERMIT_GATE_DISABLE` | `0` | Set to `1` to bypass the extension for one process. |
| `CLAUDE_PERMIT_GATE_BYPASS` | `0` | Set to `1` to pin an authority client to local gating for one process. |
| `CLAUDE_PERMIT_GATE_AUTO_BYPASS_AFTER_MS` | `20000` | How long the authority must give no answer before an authority client bypasses it automatically. `0` turns automatic bypass off. |
| `CLAUDE_PERMIT_GATE_PROVIDER_PORTS` | default map above | Comma-separated `provider:port` entries. |
| `CLAUDE_PERMIT_GATE_MAX` | `2` | Maximum concurrent requests in a pool. |
| `CLAUDE_PERMIT_GATE_START` | `2` | Initial pool concurrency. |
| `CLAUDE_PERMIT_GATE_MIN` | `1` | Minimum concurrency after a throttle. |
| `CLAUDE_PERMIT_GATE_COOLDOWN_MS` | `20000` | Default throttle cooldown. |
| `CLAUDE_PERMIT_GATE_MAX_COOLDOWN_MS` | `60000` | Hard cooldown ceiling. |
| `CLAUDE_PERMIT_GATE_INCREASE_AFTER_MS` | `120000` | Quiet period before concurrency rises. |
| `CLAUDE_PERMIT_GATE_PERMIT_TTL_MS` | `300000` | Time without a renewal before a permit is reclaimed. Set to `0` to disable reclaiming. |
| `CLAUDE_PERMIT_GATE_RATE_LIMIT_COOLDOWN_MS` | `20000` | Cooldown requested after a rate-limit response. |
| `CLAUDE_PERMIT_GATE_ACQUIRE_RETRY_MS` | `500` | Delay between failed acquire attempts. |
| `CLAUDE_PERMIT_GATE_TOKEN_CACHE_MS` | `900000` | How long the shared-authority client keeps the Keychain token in memory. Past half this age it is read again in the background, so a request never waits on the Keychain once the process has a token; the first read starts when the session starts. A token the authority refuses is read again once. `0`, or a value that is not a number, reads the Keychain before every request. |
| `CLAUDE_PERMIT_GATE_SESSION_LEDGER` | `1` | The shared-authority client keeps its retry state in one small file per session under `authority-client-tickets-v2/`, so a session slowed by memory pressure never holds up another session's permit. Each write is an atomic rename at once, fsynced in the background. `0` returns to the one shared `authority-client-tickets-v1.json` file of v0.4.30. |
| `CLAUDE_PERMIT_GATE_TICKET_AWAIT` | `1` | A shared-authority client waiting for a slot holds one await call open on a lane that advertises `ticket-await`, instead of polling every half second. `0` polls as before. |
| `CLAUDE_PERMIT_GATE_CLAIM_ON_OFFER` | `1` | The client asks the authority to claim its offer on its behalf, in the create and in the await call, so a granted slot never waits for a separate claim. `0` claims separately as before. |
| `CLAUDE_PERMIT_GATE_ACQUIRE_WARNING_ATTEMPTS` | `600` | Failed attempts before the blocked request reports a diagnostic. |
| `CLAUDE_PERMIT_GATE_SPAWN_BACKOFF_MS` | `1000` | Initial delay before retrying a failed daemon launch. |
| `CLAUDE_PERMIT_GATE_MAX_SPAWN_BACKOFF_MS` | `30000` | Maximum retry delay for a failed daemon launch. |
| `CLAUDE_PERMIT_GATE_VERBOSE` | `0` | Set to `1` for permit-grant notifications. |

Account-lane installations can retain `CLAUDE_LANE_A_*` through `CLAUDE_LANE_C_*` settings for each lane's `MIN`, `MAX`, `START`, `COOLDOWN_MS`, `MAX_COOLDOWN_MS`, `INCREASE_AFTER_MS`, and `PERMIT_TTL_MS` values. The initial release also honors matching legacy `ANTHROPIC_PERMIT_GATE_*` names while migrating to `CLAUDE_PERMIT_GATE_*`.

`CLAUDE_PERMIT_GATE_PROVIDER_PORTS`, `CLAUDE_PERMIT_GATE_DISABLE`, `CLAUDE_PERMIT_GATE_BYPASS`, retry settings, and throttle settings are read when Pi loads the extension. Restart Pi after changing them. The `/claude-permit-bypass` toggle is read per request and needs no restart. The daemon reads its own concurrency settings when it starts. Normal request handling and this package's commands never terminate a daemon.

### Approved idle replacement

A legacy daemon may remain usable until a separately approved maintenance window. During that window, an operator handles one daemon at a time: confirm that its health is legacy, observe `active === 0` and `queued === 0` twice at least two seconds apart, restart only that eligible daemon, then verify that its replacement reports the expected provider, protocol `1`, and schema version `3`. If work or queueing returns, defer that daemon. This package intentionally provides no termination command.

## Operations

`/claude-permit-bypass` toggles this machine between shared and local gating, as described under [Working off the authority network](#working-off-the-authority-network).

`/claude-permit` is the doctor surface for every configured pool. It reports health schema, protocol, reported provider, daemon age, and a compatibility status alongside occupancy. Raw health is also available locally:

```bash
curl http://127.0.0.1:8791/health
```

The local daemon accepts only its own `127.0.0.1:<port>` Host and rejects any `Origin` header. Control POSTs require `Content-Type: application/json`.

New daemons retain `version: 3` and add `protocolVersion: 1`, the provider supplied through `CLAUDE_PERMIT_GATE_PROVIDER`, and a random UUID `instanceId`. Health and successful `/acquire` responses report the same instance identity. `startedAt` is an ISO-8601 timestamp with fractional seconds, such as `2026-01-02T03:04:05.678Z`; the doctor parses it to report daemon age.

Compatibility is fail closed at the acquire boundary:

- `current` means `ok: true`, the expected provider, protocol `1`, and a valid `instanceId`.
- `legacy` means `ok: true` but a provider, protocol, or instance identity field is absent. It remains usable when it has a stable `startedAt`, and is labeled “restart when idle.”
- `incompatible` means an explicit provider differs or an explicit protocol is unsupported. It never receives `/acquire`.
- `invalidOrUnavailable` means malformed, unavailable, or non-OK health. It never receives `/acquire` and acquisition retries until Esc cancels it.

For current health, the client sends the expected instance identity, provider, and protocol with `/acquire`. The daemon rejects a different expectation, and the client accepts a permit only when the response matches its preflight. For legacy health, the client re-probes after a grant and accepts it only when the stable `startedAt` is unchanged; otherwise it releases the permit and retries.

To see where a shared-authority acquisition spends its time, create the flag file `~/.pi/agent/claude-permit-gate/acquire-timing.on`. Each acquisition then appends one line to `acquire-timing.jsonl` beside it. The line gives the time spent in Keychain lookups, authority requests, ledger writes, and poll waits, plus how late timers fired and how long the offer waited for the claim. The flag is read per acquisition, so it needs no reload. Delete the flag file to stop; the log stops growing at 20 MB.

The daemon writes its log under:

```text
~/.pi/agent/claude-permit-gate/permit-daemon.log
```

### Local control authentication

Local daemons share a mode-`0600` `local-token` file under `<agent dir>/claude-permit-gate/`. The agent directory is `PI_CODING_AGENT_DIR` when set, or `~/.pi/agent` by default. The listening log line names the resolved token directory.

Leave `require-local-token.on` absent while replacing local daemons and reloading sessions. Confirm all local clients and daemons use the same agent directory and the token exists with mode `0600`.

Before enabling enforcement, watch `localControlPostsWithoutValidToken` in `GET /health`. It starts at zero and counts missing or invalid tokens on control POSTs that pass the header checks. Exercise each client and confirm the counter does not increase.

After the reloads, create an empty `require-local-token.on` beside `local-token` to require a token on control POSTs. Remove the switch file to restore old client access without removing the header checks. Neither action requires a restart.

`localRejectionsByStatus` counts admission rejections by HTTP status. Both counters reset on daemon restart. The daemon logs the first rejection per status, then logs repeats at most once per minute per status.

The switch does not affect `GET /health` or the shared authority's `/v1` API. An updated client reads the token before each local control POST.

## Limitations

Local mode cannot enforce a limit across machines or prevent Anthropic-side outages. Until the switch is enabled, local programs can still send control POSTs. Token enforcement does not protect against other programs running as the same user. Queue fairness is per Pi session in this release; subagent fanout can therefore gain additional scheduling turns.

The gate persists active leases and cooldown state before a graceful daemon restart. A replacement daemon conservatively counts restored leases until clients renew or release them, so it does not grant overlapping permits. An unclean machine crash remains bounded only by the five-minute lease timeout. Legacy compatibility requires a valid, stable `startedAt`; a legacy owner without one remains blocked because a grant cannot be safely tied to its preflight. The gate remains pending while it restores an unavailable daemon, unless the user presses Esc to cancel that waiting request. Failed launches back off per port and report the daemon diagnostic after the configured warning threshold.

## Authority operations

Authority packaging stages the current clean commit as an immutable release and generates three per-user LaunchAgents for lanes A-C. The generated jobs use only loopback ports `8791` through `8793`, run after login, restart after failed exits, and contain no bearer, Keychain, or verifier value. They do not configure Tailscale Serve or launchd while running in dry-run mode.

Production generation requires measured timing, three account-binding UUIDs, and an operator attestation that the immutable H1 release (`v0.2.0`) is published, installed, and verified. The attestation is checked against the local tag and commit before staging, but it does not replace the required live H1 verification. Use a temporary home and output directory for artifact review:

```bash
h1_commit="$(git rev-parse 'v0.2.0^{commit}')"
temporary_home="$(mktemp -d)"
temporary_output="$(mktemp -d)"
scripts/install-authority.sh --dry-run --home "$temporary_home" --output "$temporary_output" \
  --authority-id <authority-uuid> \
  --account-binding-a <lane-a-binding-uuid> --account-binding-b <lane-b-binding-uuid> \
  --account-binding-c <lane-c-binding-uuid> \
  --offer-ttl-ms <measured-offer-ttl-ms> --renew-interval-ms <measured-renew-interval-ms> \
  --renew-deadline-ms <measured-renew-deadline-ms> --terminal-retention-ms <measured-retention-ms> \
  --h1-release v0.2.0 --h1-installed-build "$h1_commit" --h1-verified
scripts/validate-authority.sh --artifacts-only --output "$temporary_output"
```

The dry run writes an immutable commit-addressed release, three plist artifacts, and a hash manifest only below the temporary output directory. It never invokes `launchctl`, reads Keychain, starts a listener, or changes Serve/Tailnet state. Timing is never defaulted: offer TTL must be 5,000-120,000 ms, renew interval 5,000-300,000 ms, renew deadline 15,000-3,600,000 ms and at least three intervals, and terminal retention at least 86,400,000 ms.

Outside dry-run mode, the installer requires every lane to have been explicitly created with `authority-admin.mjs bootstrap` before it copies any plist or loads any label. A missing or invalid lane state fails the preflight and cannot be recreated by a job restart. `scripts/install-authority.sh --rollback-lane anthropic-a` restores only that lane's prior plist, and `scripts/install-authority.sh --uninstall` removes the four job definitions. Both preserve lane state, verifier records, logs, and immutable staged releases. Use either live action only after the deployment gates in the authority protocol are satisfied.

### Account and peer deployment gates

Before an A-C authority cutover, compare the same lane's redacted account fingerprint on both Macs. The profile helper accepts an already-valid OAuth access token only from standard input, reads only `GET https://api.anthropic.com/api/oauth/profile`, does not refresh or store the token, and writes only the provider and canonical SHA-256 value. Expired or malformed tokens fail closed for that lane. Profile reads stop after 20 seconds, then allow one second for child-process termination. Do not redirect its input or output to a persistent file.

```bash
natural-token-producer | scripts/account-fingerprint.mjs --provider anthropic-a
# anthropic-a <sha256(profile-v1 NUL lowercase-account-uuid NUL lowercase-organization-uuid)>
```

Run this once per A-C lane on both Macs after a natural refresh or approved reauthentication. Compare matching lane output out of band. A swapped lane or organization change produces a different fingerprint and blocks only that lane. Create random account-binding IDs only after all three pairs match; do not derive them from a fingerprint.

`validate-peer.sh` consumes one redacted readiness record from an operator-supplied, read-only peer command. The command receives no arguments and must emit exactly `mode`, `buildId`, `installationId`, `keychainLookup`, and `localListeners` as the JSON shape shown by `--help`. The helper prints only the mode, build, stable installation-ID presence, Keychain lookup result, and absence of local listeners. It never prints identifiers, Keychain references, listener details, command output, or command errors.

```bash
scripts/validate-peer.sh --provider anthropic-a \
  --peer-command /absolute/path/to/read-only-peer-readiness-command \
  --expected-build <installed-build-id>
```

An unavailable peer, wrong mode or build, missing stable installation ID, failed Keychain lookup, or any local listener fails closed for that lane. Peer readiness stops after 15 seconds, then allows one second for child-process termination. Build validation uses only temporary fixture commands through `CLAUDE_PERMIT_GATE_TEST_MODE=1`; it never performs OAuth, Keychain, or peer access.

### Private Tailnet policy and Serve artifacts

`deploy/tailscale/permit-authority-grant.hujson.example` is a lintable, additive policy template. It allows confirmed Ruminaider (`100.103.181.53`) and only the explicitly unresolved `operator-supplied-peer` alias to reach Ruminaider TCP ports `8791-8793`. The placeholder is not a peer identity or a client tag. It must be replaced only after the operator confirms a stable peer Tailnet IP and the Tailnet owner approves the complete policy. Until then, deployment stops; no local bypass is allowed.

```bash
scripts/validate-authority.sh --artifacts-only --policy deploy/tailscale/permit-authority-grant.hujson.example
```

The artifact validator proves the template matrix: Ruminaider self and the named peer alias can reach only the three authority ports, while another same-user device, another Tailnet member, and public paths cannot. It rejects a missing self rule, an altered peer placeholder, client tags, broad selectors, unexpected authority ACLs, and Funnel configuration. Before policy submission, audit the complete Tailnet policy for any ACL or grant that can also match Ruminaider TCP `8791-8793`; a narrow additive rule does not reduce an existing broader rule.

After the peer is confirmed and the deployment gate is approved, use the app-bundled CLI to add or remove one private listener at a time. These examples operate on lane A only; substitute one other A-C port only when changing that one lane.

```bash
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --https=8791 --bg http://127.0.0.1:8791
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve clear --https=8791
```

Do not use Funnel, any reset command, `serve set-config`, or another whole-config replacement command. These artifact instructions do not authorize a Tailnet policy submission or a Serve change.

## Development

Requires Node.js 22 or newer.

```bash
npm ci
npm test
```

The tests use isolated ports and temporary home directories. They cover bounded concurrency, session-level round-robin scheduling, throttle ordering and cooldown caps, lease renewal and reclamation, graceful shutdown, provider mapping, payload preservation, and fail-closed acquisition recovery.

## License

MIT
