import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createApp, digest } from '../src/app.js'
import { Runtime } from '../src/runtime.js'
import { demoSource } from '../src/demo.js'
import type { Auth, Result } from '../src/types.js'

const host = 'local.example.test',
  origin = 'https://' + host
const config = { host, adminHash: digest('admin'), mcpHash: digest('agent') }
function temp() {
  return mkdtempSync(join(tmpdir(), 'tg-test-'))
}
const settings = { apiId: 10001, apiHash: 'ab'.repeat(16) }

test('HTTPS admin origin, cookie isolation, MCP auth, discovery and permitted search', async (t) => {
  const dir = temp(),
    runtime = new Runtime(dir, randomBytes(32), () => demoSource(), undefined, true)
  const app = createApp(runtime, config)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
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
  assert.equal((await post('/api/search', { channels: ['5'] }, { cookie })).statusCode, 403)
  assert.equal((await post('/api/hits', { id: '1' }, { authorization: 'Bearer agent' })).statusCode, 401)
  assert.equal((await post('/api/hits', { id: '1' }, { cookie })).statusCode, 403)
  assert.equal(
    (await post('/api/rule', { id: '1', mode: 'all', keywords: [], allowModel: true }, { cookie })).statusCode,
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
    'get_message',
    'list_channels',
    'search_messages',
  ])
  const query = (id: string) =>
    rpc('tools/call', { name: 'search_messages', arguments: { channels: [id], q: 'Debian' } })
  assert.equal((await query('1')).structuredContent.items[0].channel, '系统更新')
  assert.equal((await query('5')).isError, true)
  assert.equal((await post('/api/logout', {}, { cookie })).statusCode, 200)
  assert.equal((await app.inject({ url: '/api/status', headers: { host, cookie } })).statusCode, 401)
})

test('QR is rendered locally, password is transient, encrypted configuration and session directory restored after close', async (t) => {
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
  await r.current().save({ id: '1', alias: 'example', mode: 'off', allowModel: false, keywords: [] })
  await app.close()
  const raw = readFileSync(join(dir, 'application.enc'))
  assert.ok(!raw.includes(settings.apiHash) && !raw.includes('transient'))
  const reopened = start()
  await reopened.sync()
  assert.equal(dirs.length, 2)
  assert.equal(dirs[0], dirs[1])
  assert.equal(reopened.current().rules()[0].alias, 'example')
  auth = { state: 'ready', account: '10', connected: true }
  await reopened.sync()
  assert.deepEqual(reopened.current().rules(), [])
  await reopened.close()
})

test('fixed notification route, four fields, no excerpt in receipts, repeated request suppressed', async (t) => {
  const dir = temp(),
    delivered: Result[][] = []
  const r = new Runtime(
    dir,
    randomBytes(32),
    () => demoSource(),
    async (items) => {
      delivered.push(items)
      return 'delivered'
    },
  )
  t.after(async () => {
    await r.close()
    rmSync(dir, { recursive: true })
  })
  await r.setup(settings)
  await r.sync()
  const a = r.current()
  await a.save({ id: '1', mode: 'off', alias: '系统', keywords: [], allowModel: false })
  const input = { channels: ['1'], q: 'Debian', limit: 1, request_id: 'query-1' }
  await assert.rejects(a.query({ ...input, request_id: undefined }))
  const receipt = await a.query(input)
  assert.equal(receipt.status, 'delivered')
  assert.equal(receipt.sent, 1)
  assert.ok(!JSON.stringify(receipt).includes('Debian'))
  assert.deepEqual(Object.keys(delivered[0][0]).sort(), ['channel', 'excerpt', 'link', 'time'])
  assert.deepEqual(await a.query(input), receipt)
  assert.equal(delivered.length, 1)
  await assert.rejects(a.query({ ...input, q: 'other' }))
  a.remove('1')
  await assert.rejects(a.query(input))
})
