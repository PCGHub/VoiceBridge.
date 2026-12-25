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
Use the isolated `netbridge_voicebridge_preview` login for local fixtures, or
the managed `netbridge_voicebridge_acceptance_runtime` login for hosted Neon
acceptance. The latter has only the bridge role for application access and
an empty, read-only login scope; verify no table privileges or admin membership.
Never use the database owner. TLS certificate verification is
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

## Neon acceptance path

The isolated NetBridge simulator can use a Free Neon PostgreSQL project. The
NetBridge review branch contains `scripts/render-neon-phase6-bootstrap.py` and
`supabase/review/NEON-PHASE6-ACCEPTANCE.md` for a fresh `phase6_acceptance`
database. Do not migrate existing Supabase projects or expose simulator SQL to
clients. Neither the app's auth provider nor normal calls are moved to Neon.

The server now fails closed unless `NETBRIDGE_CALL_SIMULATION_ACCEPTANCE_SUPABASE_URL`
explicitly matches the dedicated acceptance `SUPABASE_URL` origin, the database
name starts with `phase6_`, the database login is the scoped bridge user, and
Preview-only simulation is explicitly enabled. Set none of these in production.
Increasing bounded maintenance-only connection timeouts allows Neon cold starts
without putting sponsorship latency on ordinary call requests.

Claiming a temporary Neon project rotates its credentials. Configure a fresh
server-only URL for the scoped login after claiming, never the database owner.
Use manual authenticated maintenance requests during the two-account acceptance
window rather than an always-on scheduler. A separate isolated Supabase call
schema/RPC and accepted test-account mapping are still required. Hosted direct
TLS, cold-start/recovery, two-device tests and zero live financial operations
are all separate exit checks; do not claim Phase 6 complete from SQL alone.

### Fresh isolated VoiceBridge call-side bootstrap

Some historical V3 tables were applied outside the original migration stream.
The acceptance-only renderer `scripts/render-phase6-voicebridge-bootstrap.py`
adds the committed identity and message base SQL plus the schema-only contact
and profile baseline, then applies the nine committed migrations and the staged
outbox. It refuses a database with existing VoiceBridge schemas/tables or any
Auth users and requires native Supabase Auth schema. Use it **only** after
verifying a new, dedicated acceptance project ID; never run it on the shared
identity database. Do not copy real users, PUNs, contacts, or messages.

```sh
python3 scripts/render-phase6-voicebridge-bootstrap.py > /tmp/phase6-voicebridge.sql
# Apply only to a new isolated Supabase project, with migration history recorded.
```

The renderer and existing outbox fixture passed in a disposable PostgreSQL
19.0/PGlite test with modeled Supabase Auth roles/tables: 17/17 app tables use
RLS and the reapply guard rejects a non-empty database. This validates the
fresh SQL sequence, not native Supabase sign-in or hosted API/LiveKit behavior.
Verify actual Auth sessions, scoped grants, and outbox RPCs in the isolated
project before any acceptance configuration is enabled. Avatar storage and
external providers are outside the Phase 6 simulation setup.
