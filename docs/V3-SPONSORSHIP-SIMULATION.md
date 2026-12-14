# Phase 6 sponsored connectivity Preview

VoiceBridge owns account verification, PUN routing, call state and media.
NetBridge owns evidence, revocable consent and simulated allocation. The
isolated VoiceBridge outbox captures ordinary call transitions in the same
transaction as the call state. Translated calls bypass the outbox.

Apply the staged migrations only in dedicated acceptance databases. Do not
apply the VoiceBridge outbox to the shared account database or the NetBridge
ordering migration to NetBridge Dev. The isolated VoiceBridge call database
must have the existing call schema and authorized mappings for the two test
accounts. The customer still signs in through VoiceBridge.

The existing authenticated maintenance route runs reconciliation only with
`VERCEL_ENV=preview` and `ENABLE_NETBRIDGE_CALL_SIMULATION=1`. Configure a
recurring authorized invocation for the dedicated Preview. The reconciler
claims bounded batches, retries an unacknowledged revision after 30 seconds,
and never waits in the ordinary call request. A terminal revision supersedes
an older invitation. Expired invitations become close events. NetBridge
fences out-of-order sends by issuer and call ID and releases unsettled
simulated reservations under the same wallet lock as the settlement worker.
A capture completed before a close arrives remains historical simulation data.

Store `NETBRIDGE_CALL_SIMULATION_DATABASE_URL` as a server-only Preview secret.
Use the isolated `netbridge_voicebridge_preview` login with only the
`netbridge_voicebridge_simulation_bridge` role. TLS certificate verification is
required. Keep all live provider credentials and financial transaction paths
disabled. Use labeled operator-controlled evidence for acceptance.

Render blocked Free PostgreSQL provisioning with HTTP 402 `billing_suspended`.
Local PostgreSQL 17.12 verification used three independent connections to
exercise competing claims, expired claims, stale acknowledgments, both orders
of invite/cancel lock contention, duplicate closes, and a disconnected
transaction. The authenticated maintenance HTTP endpoint also drained the
real SQL outbox once and a repeated invocation did no work. The fixture
recorded one reservation, one release, zero captures and zero VTpass attempts.

To reproduce, start a fresh disposable PostgreSQL cluster on loopback and
create an empty database named `phase6_fixture_<suffix>`. From the VoiceBridge
repository, set `PHASE6_LOCAL_DATABASE_URL` and run
`node scripts/phase6-postgres-check.mjs /path/to/netbridge` with the NetBridge
checkout at `c0591ce0988e86cb4c2e6ce03f3489e6e994af86`.

The isolated hosted databases, deployed scheduling cadence, network failure
recovery and two-account Preview acceptance remain open.
An outage can delay delivery of terminal events. The databases do not share a
transaction, so a reservation may exist until the close is reconciled.
