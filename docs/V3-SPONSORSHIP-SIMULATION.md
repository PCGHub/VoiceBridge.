# Phase 6 sponsored connectivity Preview

The VoiceBridge direct-call API owns account verification, permanent PUN routing,
call states and media. The Preview-only hook sends verified call participants and
the existing call ID to the NetBridge PostgreSQL adapter. NetBridge owns evidence,
consent and simulated allocation. Translated calls, heartbeats and ring
acknowledgments bypass this hook. Adapter failure leaves the call response intact.

The hook requires both `VERCEL_ENV=preview` and
`ENABLE_NETBRIDGE_CALL_SIMULATION=1`. Store the dedicated simulation database
connection in `NETBRIDGE_CALL_SIMULATION_DATABASE_URL` as a server-only Preview
secret. The connection uses verified TLS and a `netbridge_voicebridge_preview`
login granted only the `netbridge_voicebridge_simulation_bridge` role. Apply
NetBridge's prerequisite migrations and adapter only to the isolated simulation
database. Leave provider and live transaction paths disabled.

Render returned HTTP 402 `billing_suspended` when provisioning the Free
PostgreSQL instance. Hosted migration and two-account acceptance are pending.
Use labeled, operator-controlled evidence fixtures for the hosted simulation.
An unreachable participant cannot establish a zero data balance.

Verify same-ID replay, consent and evidence gates, plain and translated calls,
worker settlement and reconciliation, and reachability independent of simulated
delivery. In particular, exercise terminal call events that race invitation
creation, and failures between the VoiceBridge and NetBridge writes. The current
hook is best effort and does not persist events for retry. NetBridge invitation
expiry bounds stale reservations, but does not guarantee cross-system ordering.
Resolve or explicitly bound these cases before enabling hosted acceptance.
