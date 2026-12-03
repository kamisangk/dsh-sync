import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDav } from '../lib/core.js'
import { describeSnapshot } from '../lib/backup.js'

const config = { url: 'https://dav.example.net/a/sync', username: 'user', password: 'pass' }
const manifestPath = '/a/sync/dsh-sync.json'
const npm = (name, version = '1.0.0', enabled = true) => ({ name, version, spec: `${name}@${version}`, enabled })

// Mimics a server that ignores ETag preconditions (Koofr) but enforces RFC 4918 write locks.
function mockLockDav({ ignorePreconditions = true, acceptWrongToken = false, holdLockMs = 0, weakEtag = false } = {}) {
  const files = new Map()
  const locks = new Map()
  const requests = []
  let revision = 0
  let tokens = 0
  const etag = () => weakEtag ? `W/"rev-${++revision}"` : `"rev-${++revision}"`
  const tokenIn = headers => {
    const header = headers.get('if') ?? ''
    const match = header.match(/^[(]<([^>]+)>[)]$/)
    return match?.[1]
  }
  const fetcher = async (url, init) => {
    const { pathname, origin } = new URL(url)
    assert.equal(origin, 'https://dav.example.net')
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), 'Basic dXNlcjpwYXNz')
    const { method, body } = init
    const record = { path: pathname, method, body, headers, status: 0 }
    requests.push(record)
    const locked = locks.has(pathname)
    if (method === 'MKCOL') { record.status = 201; return new Response(null, { status: 201 }) }
    if (method === 'GET') {
      const file = files.get(pathname)
      record.status = file ? 200 : 404
      return file ? new Response(file.body, { headers: { etag: file.etag } }) : new Response(null, { status: 404 })
    }
    if (method === 'LOCK') {
      if (locked) { record.status = 423; return new Response(null, { status: 423 }) }
      const token = String(++tokens)
      locks.set(pathname, token)
      if (!files.has(pathname)) files.set(pathname, { body: '', etag: etag() })
      if (holdLockMs) setTimeout(() => locks.delete(pathname), holdLockMs)
      record.status = 201
      return new Response(null, { status: 201, headers: { 'lock-token': `<${token}>` } })
    }
    if (method === 'UNLOCK') {
      const header = headers.get('lock-token') ?? ''
      if (locks.get(pathname) !== header.slice(1, -1)) { record.status = 409; return new Response(null, { status: 409 }) }
      locks.delete(pathname)
      record.status = 204
      return new Response(null, { status: 204 })
    }
    if (method === 'PUT') {
      // Preconditions are ignored, exactly like the live server under test.
      if (locked && !acceptWrongToken && tokenIn(headers) !== locks.get(pathname)) {
        record.status = 423
        return new Response(null, { status: 423 })
      }
      files.set(pathname, { body, etag: etag() })
      record.status = 201
      return new Response(null, { status: 201, headers: { etag: files.get(pathname).etag } })
    }
    if (method === 'DELETE') {
      if (locked) { record.status = 423; return new Response(null, { status: 423 }) }
      const existed = files.delete(pathname)
      locks.delete(pathname)
      record.status = existed ? 204 : 404
      return new Response(null, { status: record.status })
    }
    record.status = 405
    return new Response(null, { status: 405 })
  }
  return {
    fetcher, requests, files, locks,
    seed(document) { files.set(manifestPath, { body: JSON.stringify(document), etag: etag() }) },
    manifest() { return JSON.parse(files.get(manifestPath).body) },
    manifestWrites() { return requests.filter(r => r.method === 'PUT' && r.path === manifestPath) },
  }
}

test('lock mode is detected when ETag preconditions are ignored, and unions additions', async () => {
  const server = mockLockDav()
  const dav = createDav(config, server.fetcher)
  assert.equal(await dav.mode(), 'lock')
  const a = npm('a')
  assert.deepEqual(await dav.publish([a]), { entries: [a], added: 1, historyCount: 0 })
  assert.deepEqual(await dav.publish([npm('b')]), { entries: [a, npm('b')], added: 1, historyCount: 0 })
  for (const write of server.manifestWrites()) assert.match(write.headers.get('if'), /^[(]<[0-9]+>[)]$/)
  assert.equal(server.locks.size, 0, 'every lock is released')
  assert.equal(server.files.get(manifestPath).body.includes('dsh-sync-probe'), false)
})

test('concurrent publishers serialize through the lock and keep both additions', { timeout: 10_000 }, async () => {
  const server = mockLockDav({ holdLockMs: 0 })
  const first = createDav(config, server.fetcher)
  const second = createDav(config, server.fetcher)
  const [a, b] = await Promise.all([first.publish([npm('a')]), second.publish([npm('b')])])
  assert.equal(a.added + b.added, 2)
  assert.deepEqual((await first.read()).entries.map(entry => entry.name), ['a', 'b'])
  assert.equal((await first.read()).historyCount, 0)
})

test('a publisher backs off while another device holds the lock', { timeout: 10_000 }, async () => {
  const server = mockLockDav()
  const dav = createDav(config, server.fetcher)
  await dav.mode()
  const locked = server.requests.length
  server.locks.set(manifestPath, 'another-device')
  setTimeout(() => server.locks.delete(manifestPath), 500)
  const started = Date.now()
  const result = await dav.publish([npm('a')])
  assert.equal(result.added, 1)
  assert.ok(Date.now() - started >= 300, 'retried instead of failing immediately')
  assert.ok(server.requests.slice(locked).some(record => record.method === 'LOCK' && record.status === 423))
})

test('a server that accepts writes under the wrong lock token is refused', async () => {
  const server = mockLockDav({ acceptWrongToken: true })
  const dav = createDav(config, server.fetcher)
  await assert.rejects(dav.mode(), /neither conditional writes .* nor exclusive write locks/)
  assert.deepEqual(server.manifestWrites(), [])
})
test('backupWrite and backupDelete succeed across devices on lock-mode servers with weak ETags', async () => {
  const server = mockLockDav({ weakEtag: true })
  const machineA = createDav(config, server.fetcher)
  const machineB = createDav(config, server.fetcher)
  const filesA = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"a"}]}\n') }
  const filesB = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"a"},{"name":"b"}]}\n') }

  assert.equal((await machineA.publish([npm('a')])).added, 1)
  assert.equal((await machineB.publish([npm('b')])).added, 1)
  assert.deepEqual((await machineA.read()).entries.map(e => e.name), ['a', 'b'])
  await machineA.backupWrite(describeSnapshot('20260101-000001', filesA, '2026-01-01T00:00:01.000Z', 'plugins'), filesA, 5, 'plugins')
  await machineB.backupWrite(describeSnapshot('20260101-000002', filesB, '2026-01-01T00:00:02.000Z', 'plugins'), filesB, 5, 'plugins')

  const listed = await machineB.backupRead('plugins')
  assert.deepEqual(listed.snapshots.map(s => s.id), ['20260101-000002', '20260101-000001'])
  const del = await machineA.backupDelete(['20260101-000001'], 'plugins')
  assert.deepEqual(del.removed, ['20260101-000001'])
  assert.deepEqual((await machineB.backupRead('plugins')).snapshots.map(s => s.id), ['20260101-000002'])
  assert.equal(server.locks.size, 0, 'all backup index locks are released')
})

test('per-host WebDAV backups isolate retention per host, register hosts.json, and preserve legacy snapshots', async () => {
  const server = mockLockDav({ ignorePreconditions: true, weakEtag: true })
  const davA = createDav(config, server.fetcher)
  const davB = createDav(config, server.fetcher)

  const a1 = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"a1"}]}\n') }
  const a2 = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"a2"}]}\n') }
  const b1 = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"b1"}]}\n') }
  const legacy = { 'plugins.json': Buffer.from('{"version":1,"entries":[{"name":"old"}]}\n') }

  // Legacy un-scoped backup coexists under backup/plugins/
  await davA.backupWrite(describeSnapshot('20260101-000000', legacy, '2026-01-01T00:00:00.000Z', 'plugins'), legacy, 5, 'plugins', '')

  // Per-host backups with retention=1 for Cirno and Laptop
  await davA.backupWrite(describeSnapshot('20260101-000001', a1, '2026-01-01T00:00:01.000Z', 'plugins'), a1, 1, 'plugins', 'Cirno')
  await davB.backupWrite(describeSnapshot('20260101-000002', b1, '2026-01-01T00:00:02.000Z', 'plugins'), b1, 1, 'plugins', 'Laptop')
  await davA.backupWrite(describeSnapshot('20260101-000003', a2, '2026-01-01T00:00:03.000Z', 'plugins'), a2, 1, 'plugins', 'Cirno')

  assert.deepEqual(await davB.backupHosts(), ['Cirno', 'Laptop'])
  assert.deepEqual((await davA.backupRead('plugins', 'Cirno')).snapshots.map(s => s.id), ['20260101-000003'])
  assert.deepEqual((await davB.backupRead('plugins', 'Laptop')).snapshots.map(s => s.id), ['20260101-000002'])
  assert.deepEqual((await davB.backupRead('plugins', '')).snapshots.map(s => s.id), ['20260101-000000'])

  // Cross-host fetch works without touching the other host
  const fetchedCirno = await davB.backupFetch('20260101-000003', 'plugins', 'Cirno')
  assert.match(fetchedCirno['plugins.json'].toString('utf8'), /"a2"/)

  // Deleting Laptop's backup leaves Cirno and legacy intact
  await davB.backupDelete(['20260101-000002'], 'plugins', 'Laptop')
  assert.deepEqual((await davB.backupRead('plugins', 'Laptop')).snapshots, [])
  assert.deepEqual((await davA.backupRead('plugins', 'Cirno')).snapshots.map(s => s.id), ['20260101-000003'])
  assert.deepEqual((await davA.backupRead('plugins', '')).snapshots.map(s => s.id), ['20260101-000000'])
  assert.equal(server.locks.size, 0, 'all locks released')
})
