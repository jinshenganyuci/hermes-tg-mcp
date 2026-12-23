import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createApp, digest } from '../src/app.js'
import { Runtime } from '../src/runtime.js'
import { demoSource } from '../src/demo.js'
import { Fault, type Auth, type Channel, type Source } from '../src/types.js'

const host = 'local.example.test',
  origin = 'https://' + host
const config = { host, adminHash: digest('admin'), mcpHash: digest('agent') }
function temp() {
  return mkdtempSync(join(tmpdir(), 'tg-test-'))
}
const settings = { apiId: 10001, apiHash: 'ab'.repeat(16) }

test('HTTPS admin origin, cookie isolation, MCP auth, discovery and default joined-channel search', async (t) => {
  const dir = temp(),
    runtime = new Runtime(dir, randomBytes(32), () => demoSource())
  const app = createApp(runtime, config)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
  await runtime.setup(settings)
  await runtime.sync()
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload, headers: { host, origin, ...headers } })
  assert.equal((await app.inject({ url: '/health' })).statusCode, 204)
  assert.equal(
    (await post('/api/login', { token: 'admin' }, { origin: 'https://attacker.invalid' })).statusCode,
    403,
  )
  assert.equal((await post('/api/login', { token: 'admin' }, { host: 'bad.test' })).statusCode, 403)
  assert.equal((await post('/api/login', { token: 'agent' })).statusCode, 401)
  const res = await post('/api/login', { token: 'admin' })
  assert.match(String(res.headers['set-cookie']), /SameSite=Strict; Secure; HttpOnly/)
  const cookie = String(res.headers['set-cookie']).split(';')[0]
  const status = await app.inject({ url: '/api/status', headers: { host, cookie } })
  assert.equal(status.json().auth.state, 'ready')
  assert.equal(status.json().auth.account, undefined)
  assert.deepEqual(status.json().rules, [])
  const blocked = await post('/api/search', { channels: ['5'] }, { cookie })
  assert.ok(blocked.statusCode >= 400 || blocked.json().items.length === 0)
  assert.equal((await post('/api/hits', { id: '1' }, { authorization: 'Bearer agent' })).statusCode, 401)
  assert.equal((await post('/api/hits', { id: '1' }, { cookie })).statusCode, 403)
  assert.equal(
    (await post('/api/rule', { id: '1', mode: 'all', keywords: [] }, { cookie })).statusCode,
    200,
  )
  assert.deepEqual((await post('/api/hits', { id: '1' }, { cookie })).json(), { items: [] })
  assert.equal((await post('/mcp', {}, { cookie })).statusCode, 401)
  assert.equal((await post('/mcp?token=agent', {})).statusCode, 401)
  const rpc = async (method: string, params: object) => {
    const r = await post(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method, params },
      { authorization: 'Bearer agent', accept: 'application/json, text/event-stream' },
    )
    assert.equal(r.statusCode, 200, r.body)
    return r.json().result
  }
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  })
  assert.equal(init.serverInfo.name, 'hermes-tg-mcp')
  assert.deepEqual((await rpc('tools/list', {})).tools.map((v: { name: string }) => v.name).sort(), [
    'cancel_download',
    'download_file',
    'download_status',
    'get_message',
    'list_channels',
    'search_files',
    'search_messages',
  ])
  const query = (id: string) =>
    rpc('tools/call', { name: 'search_messages', arguments: { channels: [id], q: 'Debian' } })
  const row = (await query('4')).structuredContent
  assert.equal(row.mode, 'inline')
  assert.equal(row.items.length, 0)
  assert.equal((await query('1')).structuredContent.items[0].channel, '系统更新')
  const rejected = await query('5')
  assert.ok(rejected.isError || rejected.structuredContent.items.length === 0)
  assert.equal((await post('/api/logout', {}, { cookie })).statusCode, 200)
  assert.equal((await app.inject({ url: '/api/status', headers: { host, cookie } })).statusCode, 401)
})

test('QR is local, password is transient, session and legacy rules reopen in the same account', async (t) => {
  const dir = temp(),
    key = randomBytes(32)
  const dirs: string[] = []
  let auth: Auth = { state: 'qr', connected: true, qr: 'tg://login?token=synthetic' }
  const start = () =>
    new Runtime(dir, key, (opts) => {
      assert.equal(opts.apiHash, settings.apiHash)
      dirs.push(opts.directory)
      return {
        ...demoSource(),
        auth: () => auth,
        password: async (value) => {
          assert.equal(value, 'transient')
          auth = { state: 'ready', account: '9', connected: true }
        },
      }
    })
  const r = start(),
    app = createApp(r, config)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
  assert.equal(r.auth().state, 'setup')
  await r.setup(settings)
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { token: 'admin' },
    headers: { host, origin },
  })
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  const qr = await app.inject({ url: '/api/status', headers: { host, cookie } })
  assert.match(qr.json().auth.qr, /^data:image\/png;base64,/)
  assert.ok(!qr.body.includes('tg://'))
  auth = { state: 'password', connected: true }
  await r.password('transient')
  await r.sync()
  await r.current().save({ id: '1', alias: 'example', mode: 'off', keywords: [] })
  await app.close()
  const raw = readFileSync(join(dir, 'application.enc'))
  assert.ok(!raw.includes(settings.apiHash) && !raw.includes('transient'))
  const legacyPath = join(dir, 'rules-' + createHash('sha256').update('9').digest('hex') + '.sqlite')
  const legacyDb = new DatabaseSync(legacyPath)
  try {
    const legacy = { id: '1', alias: 'example', mode: 'off', keywords: [], allowModel: false, allowFullText: false }
    legacyDb.prepare('UPDATE rules SET rule = ? WHERE id = ?').run(JSON.stringify(legacy), '1')
  } finally {
    legacyDb.close()
  }
  const reopened = start()
  try {
    await reopened.sync()
    assert.equal(dirs.length, 2)
    assert.equal(dirs[0], dirs[1])
    assert.deepEqual(reopened.current().rules(), [{ id: '1', alias: 'example', mode: 'off', keywords: [] }])
    const hit = (await reopened.current().query({ channels: ['example'], q: 'Debian', limit: 1 })).items[0]
    assert.ok(hit.message_ref)
    const detail = await reopened.current().getMessage({ message_ref: hit.message_ref }, 'mcp')
    assert.ok(detail.text.includes('演示更新日志结束。'))
    auth = { state: 'ready', account: '10', connected: true }
    await reopened.sync()
    assert.deepEqual(reopened.current().rules(), [])
  } finally {
    await reopened.close()
  }
})

test('MCP finds joined channels by ID, username, public link, title or alias and disambiguates titles', async (t) => {
  const dir = temp()
  const demo = demoSource()
  const joined = await demo.channels()
  const calls: string[] = []
  const source: Source = {
    ...demo,
    channels: async () => joined.map((c) => ({ ...c })),
    async channel(id) {
      const match = joined.find((c) => c.id === id)
      if (!match) throw new Fault('DENIED', '只支持已加入频道', 403)
      return { ...match }
    },
    async page(id, query, cursor, limit) {
      calls.push(id)
      if (id === '1') return demo.page(id, query, cursor, limit)
      return { posts: [] }
    },
  }
  const runtime = new Runtime(dir, randomBytes(32), () => source)
  const app = createApp(runtime, config)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
  await runtime.setup(settings)
  await runtime.sync()
  async function tool(name: string, args: object) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      headers: { host, authorization: 'Bearer agent', accept: 'application/json, text/event-stream' },
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json().result
  }
  const list = async (q?: string) => (await tool('list_channels', q ? { q } : {})).structuredContent.items as
    Array<Pick<Channel, 'id' | 'title' | 'username'> & { alias?: string; mode: string; full_text: boolean }>
  const found = await list()
  assert.deepEqual(found.map((c) => c.id).sort(), ['1', '2', '3', '4'])
  const system = found.find((c) => c.id === '1')!
  assert.equal(system.title, '系统更新')
  assert.equal(system.username, 'system_news')
  assert.equal(system.full_text, true)
  assert.equal(system.mode, 'inline')
  for (const selector of ['系统', '@SYSTEM_NEWS', 'https://t.me/system_news'])
    assert.deepEqual((await list(selector)).map((c) => c.id), ['1'])
  const query = (id: string) => tool('search_messages', { channels: [id], q: 'Debian', limit: 1 })
  for (const selector of ['1', '@SYSTEM_NEWS', 'https://t.me/system_news', '系统更新']) {
    const row = await query(selector)
    assert.notEqual(row.isError, true)
    assert.equal(row.structuredContent.items[0].channel, '系统更新')
    assert.ok(row.structuredContent.items[0].message_ref)
  }
  await runtime.current().save({ id: '1', mode: 'off', alias: '系统补丁', keywords: [] })
  assert.equal((await list('系统补丁'))[0].alias, '系统补丁')
  assert.equal((await query('系统补丁')).structuredContent.items.length, 1)

  const before = calls.length
  for (const selector of ['5', '受限示例', '@never_joined', 'https://t.me.example.test/system_news', 'https://t.me/system_news/42']) {
    const denied = await query(selector)
    assert.ok(denied.isError || denied.structuredContent.items.length === 0)
  }
  assert.equal(calls.length, before)
  joined.push({ id: '6', title: '系统更新', protected: false })
  assert.ok((await list()).some((c) => c.id === '6'))
  assert.equal((await query('系统更新')).isError, true)
  assert.equal(calls.length, before)
  assert.equal((await query('6')).structuredContent.mode, 'inline')
  assert.deepEqual(calls.slice(before), ['6'])
  assert.equal((await query('@system_news')).structuredContent.items[0].channel, '系统更新')
  joined.splice(joined.findIndex((c) => c.id === '1'), 1)
  assert.deepEqual(await list('@system_news'), [])
  const left = await query('1')
  assert.ok(left.isError || left.structuredContent.items.length === 0)
  assert.deepEqual(calls.slice(before), ['6', '1'])
})
