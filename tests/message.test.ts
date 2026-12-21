import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, digest } from '../src/app.js'
import { demoSource } from '../src/demo.js'
import { Runtime } from '../src/runtime.js'
import { Fault, type Auth, type Channel, type Notify, type Post, type Result, type Source } from '../src/types.js'

const host = 'full-message.example.test'
const origin = 'https://' + host
const ending = '合成发布日志末段 📦 可核对全文'
const original: Post = {
  channelId: '1',
  id: '42',
  time: 1766304000,
  text: ['虚构软件 2.0.0 发布', '', ...Array(18).fill('  - 修复自定义工作区中的长路径显示。'), '', ending].join('\n'),
  link: 'https://t.me/fixture_release/42',
  protected: false,
}
const queryInput = { channels: ['1'], q: '虚构软件', limit: 1 }
const modelHeaders = { authorization: 'Bearer test-mcp', accept: 'application/json, text/event-stream' }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

type SearchHit = Result & { message_ref?: string }
type ToolReply = {
  isError?: boolean
  structuredContent?: { items?: SearchHit[]; [key: string]: unknown }
}

async function fixture(t: TestContext, notify?: Notify) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-message-test-'))
  const state = {
    auth: { state: 'ready', account: 'fixture-first', connected: true } as Auth,
    channel: { id: '1', title: '版本发布', protected: false } as Channel,
    member: true,
    message: { ...original } as Post | null,
    fetches: 0,
    beforeRead: undefined as (() => Promise<void>) | undefined,
  }
  const source: Source = {
    ...demoSource(),
    auth: () => ({ ...state.auth }),
    async channel(id) {
      if (id !== state.channel.id || !state.member) throw new Fault('DENIED', '频道不可访问', 403)
      return { ...state.channel }
    },
    async page() {
      return { posts: [{ ...original }] }
    },
    async get(id, mid) {
      assert.equal(id, original.channelId)
      assert.equal(mid, original.id)
      state.fetches++
      await state.beforeRead?.()
      return state.message && { ...state.message }
    },
  }
  const runtime = new Runtime(dir, randomBytes(32), () => source, notify)
  const app = createApp(runtime, { host, adminHash: digest('test-admin'), mcpHash: digest('test-mcp') })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
  await runtime.setup({ apiId: 10001, apiHash: 'ab'.repeat(16) })
  await runtime.sync()
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload, headers: { host, origin, ...headers } })
  const login = await post('/api/login', { token: 'test-admin' })
  assert.equal(login.statusCode, 200)
  const admin = { cookie: String(login.headers['set-cookie']).split(';')[0] }
  async function save(allowModel: boolean, allowFullText?: boolean) {
    const payload = { id: '1', mode: 'off', keywords: [], allowModel, allowFullText }
    const r = await post('/api/rule', payload, admin)
    assert.equal(r.statusCode, 200, r.body)
  }
  async function tool(name: string, args: object): Promise<ToolReply> {
    const params = { name, arguments: args }
    const r = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, modelHeaders)
    assert.equal(r.statusCode, 200, r.body)
    const { error, result } = r.json()
    if (error) {
      assert.ok(!r.body.includes(ending))
      return { isError: true }
    }
    return result
  }
  async function adminHit() {
    const r = await post('/api/search', queryInput, admin)
    assert.equal(r.statusCode, 200, r.body)
    assert.ok(!r.body.includes(ending))
    const hit: SearchHit = r.json().items[0]
    assert.ok(hit)
    return hit
  }
  async function modelHit() {
    const r = await tool('search_messages', queryInput)
    assert.notEqual(r.isError, true)
    assert.ok(!JSON.stringify(r).includes(ending))
    const hit = r.structuredContent?.items?.[0]
    assert.ok(hit)
    return hit
  }
  return {
    state,
    runtime,
    post,
    admin,
    save,
    tool,
    adminHit,
    modelHit,
    adminRead: (message_ref: string) => post('/api/message', { message_ref }, admin),
    modelRead: (message_ref: string) => tool('get_message', { message_ref }),
  }
}

function ref(hit: SearchHit) {
  assert.ok(typeof hit.message_ref === 'string' && uuid.test(hit.message_ref))
  return hit.message_ref
}

function detail(hit: SearchHit) {
  return { channel: hit.channel, time: hit.time, link: hit.link, text: original.text }
}

test('MCP needs explicit full-text permission and the admin search can read an entire post independently', async (t) => {
  const f = await fixture(t)
  await f.save(false)
  const first = await f.adminHit()
  const adminRef = ref(first)
  assert.equal(first.link, original.link)
  assert.match(first.time, /[+]08:00$/)
  assert.ok(first.excerpt.endsWith('…'))
  assert.equal('text' in first, false)
  assert.ok(!JSON.stringify(first).includes(ending))
  assert.equal((await f.post('/api/message', { message_ref: adminRef }, modelHeaders)).statusCode, 401)
  assert.equal((await f.modelRead(adminRef)).isError, true)
  assert.equal(f.state.fetches, 0)
  const page = await f.adminRead(adminRef)
  assert.equal(page.statusCode, 200, page.body)
  assert.deepEqual(page.json(), detail(first))

  await f.save(true)
  const old = await f.modelHit()
  assert.equal(old.message_ref, undefined)
  assert.ok(!JSON.stringify(old).includes(ending))
  await f.save(true, true)
  const hit = await f.modelHit()
  const modelRef = ref(hit)
  assert.notEqual(modelRef, adminRef)
  assert.notEqual(modelRef, original.id)
  assert.equal('text' in hit, false)
  assert.ok(!JSON.stringify(hit).includes(ending))
  const before = f.state.fetches
  assert.ok((await f.adminRead(modelRef)).statusCode >= 400)
  assert.equal((await f.modelRead(ref(await f.adminHit()))).isError, true)
  assert.equal((await f.modelRead(randomUUID())).isError, true)
  assert.equal((await f.modelRead(original.link!)).isError, true)
  assert.equal((await f.tool('get_message', { message_ref: modelRef, channel_id: '1' })).isError, true)
  assert.equal(f.state.fetches, before)
  const full = await f.modelRead(modelRef)
  assert.notEqual(full.isError, true)
  assert.deepEqual(full.structuredContent, detail(hit))
})

test('full-text references cannot survive permission revocation, channel reauthorization or a new account', async (t) => {
  const f = await fixture(t)
  await f.save(true, true)
  const prior = ref(await f.modelHit())
  await f.save(true, false)
  const denied = await f.modelRead(prior)
  assert.equal(denied.isError, true)
  assert.ok(!JSON.stringify(denied).includes(ending))
  assert.equal((await f.modelHit()).message_ref, undefined)
  assert.equal(f.state.fetches, 0)

  await f.save(true, true)
  assert.equal((await f.modelRead(prior)).isError, true)
  const beforeToggle = ref(await f.modelHit())
  await f.save(false)
  assert.equal((await f.modelRead(beforeToggle)).isError, true)

  await f.save(true, true)
  const removed = ref(await f.modelHit())
  const removedAdmin = ref(await f.adminHit())
  assert.equal((await f.post('/api/remove', { id: '1' }, f.admin)).statusCode, 200)
  await f.save(true, true)
  assert.equal((await f.modelRead(removed)).isError, true)
  assert.ok((await f.adminRead(removedAdmin)).statusCode >= 400)

  const oldAccount = ref(await f.modelHit())
  f.state.auth.account = 'fixture-second'
  await f.runtime.sync()
  await f.save(true, true)
  assert.equal((await f.modelRead(oldAccount)).isError, true)
  assert.equal(f.state.fetches, 0)
  const newHit = await f.modelHit()
  assert.deepEqual((await f.modelRead(ref(newHit))).structuredContent, detail(newHit))
})

test('full-text requests recheck live membership, protection, and exact message identity', async (t) => {
  const f = await fixture(t)
  await f.save(true, true)
  const cases = [
    { member: false },
    { channel: { ...f.state.channel, protected: true } },
    { message: null },
    { message: { ...original, protected: true } },
    { message: { ...original, id: '999' } },
    { message: { ...original, channelId: '2' } },
    { message: { ...original, link: undefined } },
  ]
  for (const change of cases) {
    f.state.member = true
    f.state.channel = { ...f.state.channel, protected: false }
    f.state.message = { ...original }
    const messageRef = ref(await f.modelHit())
    Object.assign(f.state, change)
    const r = await f.modelRead(messageRef)
    assert.equal(r.isError, true)
    assert.ok(!JSON.stringify(r).includes(ending))
  }
  f.state.message = { ...original }
  const hit = await f.modelHit()
  const updated = original.text + '\n  - 扫描后补充的修订记录。'
  f.state.message.text = updated
  assert.deepEqual((await f.modelRead(ref(hit))).structuredContent, { ...detail(hit), text: updated })
})

test('an in-flight full-text read cannot outlive revoked consent', async (t) => {
  const f = await fixture(t)
  await f.save(true, true)
  const messageRef = ref(await f.modelHit())
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  f.state.beforeRead = async () => {
    enter()
    await gate
  }
  const pending = f.modelRead(messageRef)
  try {
    await Promise.race([entered, pending.then(() => assert.fail('Completed before fetching the post'))])
    await f.save(true, false)
  } finally {
    release()
  }
  const reply = await pending
  assert.equal(reply.isError, true)
  assert.ok(!JSON.stringify(reply).includes(ending))
})

test('full-text references expire without fetching the original post', async (t) => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await f.save(true, true)
  const messageRef = ref(await f.modelHit())
  t.mock.timers.tick(24 * 60 * 60 * 1000)
  assert.equal((await f.modelRead(messageRef)).isError, true)
  assert.equal(f.state.fetches, 0)
})

test('direct search sends excerpts only and keeps references and text out of MCP receipts', async (t) => {
  const deliveries: Result[][] = []
  const f = await fixture(t, async (items) => {
    deliveries.push(items)
    return 'delivered'
  })
  await f.save(false)
  const r = await f.tool('search_messages', { ...queryInput, request_id: 'fixture-direct' })
  assert.equal(r.structuredContent?.mode, 'direct')
  assert.equal(r.structuredContent?.status, 'delivered')
  assert.ok(!JSON.stringify(r).includes('message_ref'))
  assert.ok(!JSON.stringify(r).includes('虚构软件'))
  assert.equal(deliveries.length, 1)
  const sent = deliveries[0][0]
  assert.deepEqual(Object.keys(sent).sort(), ['channel', 'excerpt', 'link', 'time'])
  assert.ok(sent.excerpt.endsWith('…'))
  assert.ok(!JSON.stringify(sent).includes(ending))
})
