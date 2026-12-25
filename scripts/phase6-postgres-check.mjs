// Run only against a freshly created local disposable PostgreSQL server.
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { once } from 'node:events'
import { createVoiceBridge } from '../server.mjs'
import { reconcileSponsoredCalls } from '../identity/sponsored-call.mjs'

const url = new URL(process.env.PHASE6_LOCAL_DATABASE_URL)
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname))
assert.match(url.pathname, /^\/phase6_fixture_[a-z0-9_]+$/)
const netbridge = resolve(process.argv[2])
const read = path => readFile(path, 'utf8')
const clients = []
async function connect() {
  const client = new pg.Client({ connectionString: url.href, statement_timeout: 5000 })
  await client.connect()
  clients.push(client)
  return client
}
async function waitForLock(control, blocked, blocker) {
  for (let i = 0; i < 80; i++) {
    const { rows: [row] } = await control.query(
      'select $2::int = any(pg_blocking_pids($1::int)) blocked', [blocked.processID, blocker.processID],
    )
    if (row.blocked) return
    await delay(25)
  }
  assert.fail('Expected independent PostgreSQL session to wait on a lock')
}
const uuid = suffix => '00000000-0000-0000-0000-' + String(suffix).padStart(12, '0')
try {
  const control = await connect(), first = await connect(), second = await connect()
  assert.equal(new Set(clients.map(client => client.processID)).size, 3)
  const { rows: [version] } = await control.query(
    "select current_setting('server_version') version, to_regnamespace('auth') existing_auth",
  )
  assert.equal(version.existing_auth, null, 'Database must be disposable and empty')
  console.log('PostgreSQL', version.version, 'with three independent sessions')
  const bootstrap = await read(resolve(netbridge, 'supabase/tests/start-fixture.sh'))
  await control.query(bootstrap.split("sql <<'SQL'\n")[1].split('\nSQL')[0])
  await control.query('create schema extensions; create extension pgcrypto with schema extensions')
  await control.query(await read(resolve(netbridge, 'supabase/checks/preflight.sql')))
  for (const directory of ['supabase/migrations', 'supabase/local-migrations']) {
    const path = resolve(netbridge, directory)
    for (const name of (await readdir(path)).filter(name => name.endsWith('.sql')).sort()) {
      await control.query(await read(resolve(path, name)))
    }
  }
  const simulation = await read(resolve(netbridge, 'supabase/tests/simulation.sql'))
  await control.query(simulation.slice(simulation.indexOf('insert into auth.users'), simulation.indexOf('\ndo $$')))
  const baseline = await read('supabase/migrations/202612030005_v3_direct_call_lifecycle.sql')
  await control.query(baseline.slice(baseline.indexOf('create table'), baseline.indexOf('update public.v3_calls')))
  await control.query(await read('supabase/local-migrations/20261214143100_v3_sponsorship_outbox.sql'))
  await control.query(await read('tests/v3-sponsorship-outbox.sql'))
  console.log('PASS outbox SQL transition, crash rollback, stale ACK and role checks')

  const caller = uuid(1), peer = uuid(2), call = uuid(101), issuer = 'https://voicebridge.example/auth/v1'
  await control.query(`
    update netbridge.simulation_wallet set enabled=true,api_enabled=true,communication_paused=false,
      budget_kobo=100000,daily_cap_kobo=100000,monthly_cap_kobo=100000,cooldown_seconds=0;
    insert into netbridge.simulated_data_observations values ('${peer}','MTN','data_unavailable',0,clock_timestamp());
    insert into netbridge.simulated_data_quotes(product_id,carrier,coverage,amount_kobo,expires_at)
      values ('sim-mtn-100','MTN','unrestricted',10000,clock_timestamp()+interval '5 minutes');
  `)
  await control.query('insert into netbridge.voicebridge_simulation_identities(issuer,subject,netbridge_user_id) values ($1,$2,$2),($1,$3,$3)', [issuer, caller, peer])
  await control.query("insert into public.v3_calls(id,caller_id,recipient_id,state) values ($1,$2,$3,'ringing')", [call, caller, peer])
  const claim = db => db.query('select call_id, operation, revision from public.v3_claim_sponsorship()')
  await first.query('begin')
  const { rows: [invite] } = await claim(first)
  assert.equal(invite.call_id, call)
  assert.equal((await claim(second)).rowCount, 0)
  await first.query('rollback')
  assert.equal((await claim(second)).rows[0].operation, 'invite')
  assert.equal((await claim(first)).rowCount, 0)
  await control.query('update public.v3_sponsorship_outbox set retry_at=clock_timestamp() where call_id=$1', [call])
  assert.equal((await claim(first)).rows[0].revision, invite.revision)
  await control.query("update public.v3_calls set state='cancelled' where id=$1", [call])
  await first.query('select public.v3_ack_sponsorship($1,$2)', [call, invite.revision])
  assert.equal((await claim(second)).rows[0].operation, 'cancel')
  console.log('PASS competing claims, abandoned transaction, lease expiry and stale ACK')

  const event = (db, id, op) => db.query(
    'select public.netbridge_apply_voicebridge_simulated_call($1,$2,$3,$4,$5) outcome',
    [issuer, caller, peer, id, op],
  ).then(({ rows: [row] }) => row.outcome)
  await first.query('begin')
  assert.equal(await event(first, call, 'cancel'), 'OK')
  const blockedInvite = event(second, call, 'invite')
  await waitForLock(control, second, first)
  await first.query('commit')
  assert.equal(await blockedInvite, 'CLOSED')
  const next = uuid(102)
  await first.query('begin')
  assert.equal(await event(first, next, 'invite'), 'OK')
  const blockedCancel = event(second, next, 'cancel')
  await waitForLock(control, second, first)
  await first.query('commit')
  assert.equal(await blockedCancel, 'OK')
  assert.deepEqual(await Promise.all([event(first, next, 'cancel'), event(second, next, 'cancel')]), ['OK', 'OK'])
  const aborted = uuid(103)
  await first.query('begin')
  assert.equal(await event(first, aborted, 'invite'), 'OK')
  // Dropping a real connection rolls back an uncommitted allocation.
  await first.end()
  assert.equal(await event(second, aborted, 'cancel'), 'OK')
  assert.equal(await event(second, aborted, 'invite'), 'CLOSED')
  const { rows: [ledger] } = await control.query(`
    select (select count(*)::int from netbridge.simulation_orders where state='failed') failed,
      count(*) filter (where event='reserve')::int reserves,
      count(*) filter (where event='release')::int releases,
      count(*) filter (where event='capture')::int captures,
      (select count(*)::int from netbridge.vtpass_sandbox_attempts) vtpass
    from netbridge.simulation_ledger`)
  assert.deepEqual(ledger, { failed: 1, reserves: 1, releases: 1, captures: 0, vtpass: 0 })
  console.log('PASS both invite/cancel lock orderings, duplicate closes and disconnected transaction', ledger)

  // Exercise the existing authenticated scheduler endpoint over HTTP, with
  // the real claim/ack and adapter queries. Transport credentials are fixtures.
  await control.query('update public.v3_sponsorship_outbox set retry_at=clock_timestamp() where call_id=$1', [call])
  const cronSecret = 'fixture-scheduler-secret-never-use-in-hosted'
  const hostedConfigFixture = {
    VERCEL_ENV: 'preview', ENABLE_NETBRIDGE_CALL_SIMULATION: '1',
    SUPABASE_URL: 'https://voicebridge.example', SUPABASE_AUTH_ISSUER: issuer,
    NETBRIDGE_CALL_SIMULATION_ACCEPTANCE_SUPABASE_URL: 'https://voicebridge.example',
    NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_preview:fixture@localhost/phase6_acceptance',
  }
  let runs = 0
  const server = createVoiceBridge({
    cronSecret,
    reconcileSponsorship: async () => {
      const count = await reconcileSponsoredCalls({
        env: hostedConfigFixture,
        query: (sql, values) => second.query(sql, values),
        rpc: async (_url, _key, name, args) => {
          if (name === 'v3_claim_sponsorship') return (await control.query('select * from public.v3_claim_sponsorship()')).rows
          assert.equal(name, 'v3_ack_sponsorship')
          return control.query('select public.v3_ack_sponsorship($1,$2)', [args.event_call, args.event_revision])
        },
      })
      runs++
      assert.equal(count, runs === 1 ? 1 : 0)
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/maintenance'
    assert.equal((await fetch(endpoint)).status, 403)
    assert.equal(runs, 0)
    const headers = { Authorization: 'Bearer ' + cronSecret }
    for (let i = 0; i < 2; i++) assert.equal((await fetch(endpoint, { headers })).status, 200)
    assert.equal(runs, 2)
    const { rows: [row] } = await control.query('select pending from public.v3_sponsorship_outbox where call_id=$1', [call])
    assert.equal(row.pending, false)
    console.log('PASS authenticated maintenance endpoint drains real outbox SQL, repeat tick is a no-op')
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
} finally {
  await Promise.allSettled(clients.map(client => client.end()))
}
