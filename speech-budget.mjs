import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export function createSpeechBudget({
  url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY,
  path = process.env.ROOM_DATABASE_PATH || '.voicebridge/rooms.sqlite',
  serverless = process.env.VERCEL === '1',
} = {}) {
  if (url && key) {
    const endpoint = new URL('/rest/v1/rpc/voicebridge_azure_budget', url)
    const local = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
    if (endpoint.username || endpoint.password || (endpoint.protocol !== 'https:' && !local)) throw new Error('Invalid budget store URL.')
    return {
      async run(id, seconds) {
        const res = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
          headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ lease_id: id, audio_seconds: seconds }),
        })
        if (!res.ok) {
          await res.body?.cancel()
          throw new Error('Budget store unavailable.')
        }
        return res.json()
      },
    }
  }
  if (url || key || serverless) return null
  // Create lazily after the room store has initialized its directory.
  let db
  return {
    run(id, seconds) {
      if (!db) {
        db = new DatabaseSync(path)
        db.exec(`PRAGMA busy_timeout=5000;
          CREATE TABLE IF NOT EXISTS azure_budget(
            id INTEGER PRIMARY KEY CHECK (id=1), month TEXT, seconds INTEGER NOT NULL DEFAULT 0,
            characters INTEGER NOT NULL DEFAULT 0, lease TEXT, until_ms INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          INSERT OR IGNORE INTO azure_budget(id) VALUES(1);`)
      }
      const now = Date.now()
      const month = new Date(now).toISOString().slice(0, 7)
      if (!seconds) {
        db.prepare('UPDATE azure_budget SET lease=NULL,until_ms=0 WHERE lease=?').run(id)
        return 'ok'
      }
      const reserved = db.prepare(`
        UPDATE azure_budget SET seconds=CASE WHEN month=? THEN seconds+? ELSE ? END,
          characters=CASE WHEN month=? THEN characters+400 ELSE 400 END, month=?,lease=?,until_ms=?
        WHERE id=1 AND until_ms<=? AND (month IS NULL OR month<>? OR (seconds+?<=14400 AND characters+400<=400000))
      `).run(month, seconds, seconds, month, month, id, now + 25_000, now, month, seconds)
      if (reserved.changes) return 'ok'
      return db.prepare('SELECT until_ms FROM azure_budget WHERE id=1').get().until_ms > now ? 'busy' : 'quota'
    },
    close() { db?.close() },
  }
}

export async function reserveSpeech(budget, bytes) {
  const id = randomUUID()
  const outcome = await budget.run(id, Math.ceil(bytes / 32000) + 1)
  return { outcome, release: () => budget.run(id, 0) }
}
