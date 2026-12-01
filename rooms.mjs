import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const heartbeatSeconds = 20
export const tokenSeconds = 45
const leaseMs = 300_000
const inviteMs = 60 * 60_000
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const capability = /^[A-Za-z0-9_-]{43}$/

export function hashSecret(secret) {
  return createHash('sha256').update(secret).digest('hex')
}

export function makeMembership({ role, name, language }) {
  const session = randomBytes(32).toString('base64url')
  return { id: randomUUID(), session, hash: hashSecret(session), role, name, language }
}

export function makeRoom() {
  const invite = randomBytes(32).toString('base64url')
  return { id: randomUUID(), invite, hash: hashSecret(invite) }
}

const sqliteSchema = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    invite_hash TEXT NOT NULL UNIQUE,
    invite_expires INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'open', 'ended')),
    deleted INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    room TEXT NOT NULL REFERENCES rooms(id),
    hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('host', 'guest')),
    name TEXT NOT NULL,
    language TEXT NOT NULL,
    lease_until INTEGER NOT NULL,
    left_at INTEGER DEFAULT NULL,
    kicked INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS members_room ON members(room);
  CREATE UNIQUE INDEX IF NOT EXISTS members_one_host ON members(room) WHERE role = 'host';
  CREATE UNIQUE INDEX IF NOT EXISTS members_one_active_guest ON members(room) WHERE role = 'guest' AND left_at IS NULL;
  CREATE TABLE IF NOT EXISTS room_rates (
    key TEXT PRIMARY KEY,
    window INTEGER NOT NULL,
    requests INTEGER NOT NULL
  ) STRICT;
`

export function createSqliteRoomStore(path = '.voicebridge/rooms.sqlite', { now = Date.now } = {}) {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec(sqliteSchema)
  const sql = (statement) => db.prepare(statement)
  const insertRoom = sql("INSERT INTO rooms (id, invite_hash, invite_expires, status) VALUES (?, ?, ?, 'provisioning')")
  const insertMember = sql('INSERT INTO members (id, room, hash, role, name, language, lease_until) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const roomById = sql('SELECT * FROM rooms WHERE id = ?')
  const roomByInvite = sql('SELECT * FROM rooms WHERE invite_hash = ?')
  const memberByHash = sql('SELECT * FROM members WHERE room = ? AND hash = ?')
  const memberById = sql('SELECT * FROM members WHERE room = ? AND id = ?')
  const historicalGuest = sql("SELECT id FROM members WHERE room = ? AND role = 'guest' LIMIT 1")
  const activeGuests = sql("SELECT count(*) AS count FROM members WHERE room = ? AND role = 'guest' AND left_at IS NULL")
  const expireGuests = sql("UPDATE members SET left_at = ? WHERE room = ? AND role = 'guest' AND left_at IS NULL AND lease_until <= ?")
  const openHost = sql("SELECT id FROM members WHERE room = ? AND role = 'host' AND left_at IS NULL AND lease_until > ?")
  const markEnded = sql("UPDATE rooms SET status = 'ended' WHERE id = ?")
  const markDeleted = sql("UPDATE rooms SET deleted = 1 WHERE id = ? AND status = 'ended'")
  const markOpen = sql("UPDATE rooms SET status = 'open' WHERE id = ? AND status = 'provisioning'")
  const leftMember = sql('UPDATE members SET left_at = ? WHERE id = ? AND left_at IS NULL')
  const extendMember = sql('UPDATE members SET lease_until = ? WHERE id = ?')
  const kickList = sql('SELECT id FROM members WHERE room = ? AND left_at IS NOT NULL AND kicked = 0')
  const endList = sql('SELECT id FROM members WHERE room = ? AND kicked = 0')
  const markKicked = sql('UPDATE members SET kicked = 1 WHERE room = ? AND id = ? AND left_at IS NOT NULL')
  const rate = sql(`
    INSERT INTO room_rates (key, window, requests) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET requests = CASE WHEN window = excluded.window THEN requests + 1 ELSE 1 END,
      window = excluded.window RETURNING requests
  `)
  const purgeRates = sql('DELETE FROM room_rates WHERE window < ?')
  const staleRooms = sql(`
    SELECT r.* FROM rooms r WHERE (r.status = 'ended' AND r.deleted = 0)
      OR (r.status != 'ended' AND EXISTS (
        SELECT 1 FROM members m WHERE m.room = r.id AND (
          (m.role = 'host' AND m.lease_until <= ?) OR
          (m.role = 'guest' AND ((m.left_at IS NULL AND m.lease_until <= ?) OR
            (m.left_at IS NOT NULL AND m.kicked = 0)))
        )
      ))
    LIMIT 10
  `)
  let lastRateWindow = -1

  function cleanup(room) {
    return room.status === 'ended'
      ? { room: room.id, delete: !room.deleted, members: room.deleted ? [] : endList.all(room.id).map(({ id }) => id) }
      : { room: room.id, delete: false, members: kickList.all(room.id).map(({ id }) => id) }
  }

  function operation(action, input, time) {
    if (input.rate) {
      const window = Math.floor(time / 60_000)
      if (window !== lastRateWindow) {
        purgeRates.run(window - 1)
        lastRateWindow = window
      }
      if (rate.get(input.rate.key, window).requests > input.rate.limit) return { code: 'rate' }
    }
    if (action === 'create') {
      insertRoom.run(input.room, input.inviteHash, time + inviteMs)
      const { member } = input
      insertMember.run(member.id, input.room, member.hash, 'host', member.name, member.language, time + leaseMs)
      return { code: 'ok', inviteExpiresAt: time + inviteMs }
    }
    if (action === 'sweep') {
      const work = staleRooms.all(time, time).map((room) => {
        if (room.status !== 'ended' && !openHost.get(room.id, time)) {
          markEnded.run(room.id)
          room.status = 'ended'
        }
        expireGuests.run(time, room.id, time)
        return cleanup(room)
      })
      return { code: 'ok', work }
    }

    const room = input.inviteHash ? roomByInvite.get(input.inviteHash) : roomById.get(input.room)
    if (!room) return { code: input.inviteHash ? 'gone' : 'forbidden' }
    if (action === 'activate') {
      return { code: markOpen.run(room.id).changes === 1 ? 'ok' : 'gone' }
    }
    if (action === 'abort') {
      markEnded.run(room.id)
      return { code: 'ok' }
    }
    if (action === 'deleted') {
      markDeleted.run(room.id)
      return { code: 'ok' }
    }
    if (action === 'kicked') {
      markKicked.run(room.id, input.memberId)
      return { code: 'ok' }
    }
    const member = input.hash ? memberByHash.get(room.id, input.hash)
      : input.memberId ? memberById.get(room.id, input.memberId) : null
    if (!input.inviteHash && !member) return { code: 'forbidden' }
    if (room.status === 'open' && !openHost.get(room.id, time)) {
      markEnded.run(room.id)
      room.status = 'ended'
    }

    if (room.status !== 'open') {
      const ended = action === 'end' && member?.role === 'host' && room.status === 'ended'
      return { code: ended ? 'ok' : 'gone', cleanup: cleanup(room) }
    }
    expireGuests.run(time, room.id, time)
    if (input.inviteHash) {
      if (room.invite_expires <= time) return { code: 'gone', cleanup: cleanup(room) }
      const active = activeGuests.get(room.id).count >= 1
      if (input.singleUse && !active && historicalGuest.get(room.id)) return { code: 'gone', cleanup: cleanup(room) }
      if (action === 'check') return { code: 'ok', cleanup: cleanup(room) }
      if (active) return { code: 'full', cleanup: cleanup(room) }
      const guest = input.member
      insertMember.run(guest.id, room.id, guest.hash, 'guest', guest.name, guest.language, time + leaseMs)
      return { code: 'ok', room: room.id, cleanup: cleanup(room) }
    }

    if (action === 'end' && member.role !== 'host') return { code: 'forbidden' }
    if (action === 'end' || (action === 'leave' && member.role === 'host')) {
      markEnded.run(room.id)
      room.status = 'ended'
      return { code: 'ok', ended: true, cleanup: cleanup(room) }
    }
    if (action === 'leave') {
      leftMember.run(time, member.id)
      return { code: 'ok', cleanup: cleanup(room) }
    }
    if (member.left_at !== null || member.lease_until <= time) return { code: 'forbidden', cleanup: cleanup(room) }
    if (action === 'heartbeat') extendMember.run(time + leaseMs, member.id)
    return { code: 'ok', member: { id: member.id, name: member.name, language: member.language }, cleanup: cleanup(room) }
  }

  return {
    run(action, input) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = operation(action, input, now())
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close() { db.close() },
  }
}

export function createSupabaseRoomStore(url, serviceKey) {
  const origin = new URL(url)
  const local = origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  if (origin.username || origin.password || (origin.protocol !== 'https:' && !local)) {
    throw new Error('Use HTTPS for the remote Supabase room store.')
  }
  const endpoint = new URL('/rest/v1/rpc/voicebridge_room', origin)
  return {
    async run(action, input) {
      const result = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
        body: JSON.stringify({ op: action, args: input }),
      })
      if (!result.ok) {
        await result.body?.cancel()
        throw new Error('The room store request failed.')
      }
      return result.json()
    },
    close() {},
  }
}

export function createRoomStore({
  supabaseUrl = process.env.SUPABASE_URL,
  supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  roomDatabasePath = process.env.ROOM_DATABASE_PATH,
  serverless = process.env.VERCEL === '1',
} = {}) {
  if (supabaseUrl && supabaseKey) return createSupabaseRoomStore(supabaseUrl, supabaseKey)
  if (supabaseUrl || supabaseKey || serverless) return null
  return createSqliteRoomStore(roomDatabasePath)
}
