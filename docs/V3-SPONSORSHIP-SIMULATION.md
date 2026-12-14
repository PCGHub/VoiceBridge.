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
The isolated hosted databases, scheduling cadence, multi-session locking,
connection failure recovery and two-account Preview acceptance remain open.
An outage can delay delivery of terminal events. The databases do not share a
transaction, so a reservation may exist until the close is reconciled.
