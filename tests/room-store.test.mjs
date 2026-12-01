import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSqliteRoomStore, hashSecret, makeMembership, makeRoom } from '../rooms.mjs'

function provision(store) {
  const room = makeRoom()
  const host = makeMembership({ role: 'host', name: 'Host', language: 'en' })
  const created = store.run('create', { room: room.id, inviteHash: room.hash, member: host })
  assert.equal(created.code, 'ok')
  assert.equal(store.run('activate', { room: room.id }).code, 'ok')
  return { room, host }
}

test('room tombstones persist after closing and reopening the SQLite database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'voicebridge-room-test-'))
  const path = join(directory, 'rooms.sqlite')
  let store = createSqliteRoomStore(path)
  try {
    const { room, host } = provision(store)
    const auth = { room: room.id, hash: hashSecret(host.session) }
    assert.equal(store.run('end', auth).code, 'ok')
    store.close()
    store = createSqliteRoomStore(path)
    assert.equal(store.run('token', auth).code, 'gone')
    assert.equal(store.run('activate', { room: room.id }).code, 'gone')
    assert.equal(store.run('check', { inviteHash: room.hash }).code, 'gone')
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('maintenance tombstones expired hosts and retains failed cleanup as pending', () => {
  let now = 10
  const store = createSqliteRoomStore(':memory:', { now: () => now })
  try {
    const { room, host } = provision(store)
    assert.deepEqual(store.run('sweep', {}).work, [])
    now += 300_000
    const work = { room: room.id, delete: true, members: [host.id] }
    assert.deepEqual(store.run('sweep', {}).work, [work])
    assert.deepEqual(store.run('sweep', {}).work, [work])
    assert.equal(store.run('authorize', { room: room.id, memberId: host.id }).code, 'gone')
    store.run('deleted', { room: room.id })
    assert.deepEqual(store.run('sweep', {}).work, [])
  } finally {
    store.close()
  }
})
