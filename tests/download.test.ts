import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp, digest } from '../src/app.js'
import { demoSource } from '../src/demo.js'
import { Runtime } from '../src/runtime.js'
import { Fault, type Attachment, type Auth, type Channel, type Post, type Source } from '../src/types.js'

const host = 'attachment.example.test'
const origin = 'https://' + host
const model = { authorization: 'Bearer test-mcp', accept: 'application/json, text/event-stream' }
const bytes = Buffer.from([5, 0, 255, 254, 128, 10, 92, 56])
const attachment: Attachment = { kind: 'document', name: '示例软件-v2.0.zip', size: bytes.length, fileId: 117, uniqueId: 'fixture-unique' }
const post: Post = {
  channelId: '1', id: '4194304', time: 1766304000, text: '', protected: false,
  link: 'https://t.me/fixture_release/4', file: attachment,
}
const supported = { skip: process.platform !== 'linux' && 'requires Linux directory descriptors', timeout: 12000 }

type Hit = { link: string; file: { name: string; size: number; kind: string; file_ref: string } }
type Data = { items?: Hit[]; download_id?: string; status?: string; path?: string }
type Reply = { isError?: boolean; structuredContent?: Data }

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-download-integration-'))
  const root = join(dir, 'downloads'), sourceRoot = join(dir, 'tdlib', 'files', 'documents')
  mkdirSync(root)
  mkdirSync(sourceRoot, { recursive: true })
  const cached = join(sourceRoot, 'fixture.bin')
  writeFileSync(cached, bytes)
  const state = {
    auth: { state: 'ready', account: 'fixture-first', connected: true } as Auth,
    channel: { id: '1', title: '发布频道', username: 'fixture_release', protected: false } as Channel,
    member: true,
    message: { ...post, file: { ...attachment } } as Post | null,
    downloads: 0,
    released: 0,
    aborted: false,
    duringDownload: undefined as ((signal: AbortSignal) => Promise<void> | void) | undefined,
  }
  const source: Source = {
    ...demoSource(),
    auth: () => ({ ...state.auth }),
    channels: async () => state.member ? [{ ...state.channel }] : [],
    async channel(id) {
      if (id !== state.channel.id || !state.member) throw new Fault('DENIED', '频道不可访问', 403)
      return { ...state.channel }
    },
    async page(id, q, cursor, limit) {
      assert.equal(id, post.channelId)
      const rows: Post[] = [
        { ...post, id: '6291456', link: 'https://t.me/fixture_release/6', text: '示例软件-v2.0.zip 文本帖', file: undefined },
        { ...post, id: '5242880', link: 'https://t.me/fixture_release/5', text: '示例软件-v2.0.zip 禁止保存', protected: true },
        ...(state.message ? [state.message] : []),
        { ...post, id: '3145728', link: 'https://t.me/fixture_release/3', text: '另一个说明关键词',
          file: { ...attachment, name: 'older.zip', fileId: 118, uniqueId: 'older-unique' } },
      ]
      // Simulate a Telegram search which finds captions but omits an uncaptained filename.
      const filtered = q ? rows.filter((row) => row.text.toLowerCase().includes(q.toLowerCase())) : rows
      const start = Number(cursor ?? 0)
      return { posts: filtered.slice(start, start + limit), next: start + limit < filtered.length ? String(start + limit) : undefined }
    },
    async get(id, mid) {
      assert.equal(id, post.channelId)
      return state.message?.id === mid ? state.message : null
    },
    async download(file, signal, progress) {
      assert.deepEqual(file, attachment)
      state.downloads++
      progress(3)
      try {
        await state.duringDownload?.(signal)
        signal.throwIfAborted()
      } finally {
        state.aborted ||= signal.aborted
      }
      progress(bytes.length)
      return cached
    },
    async release() {
      state.released++
    },
  }
  const runtime = new Runtime(dir, randomBytes(32), () => source, undefined, false, root)
  const app = createApp(runtime, { host, adminHash: digest('test-admin'), mcpHash: digest('test-mcp') })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await runtime.setup({ apiId: 10001, apiHash: 'ab'.repeat(16) })
  await runtime.sync()
  async function tool(name: string, args: object): Promise<Reply> {
    const r = await app.inject({
      method: 'POST', url: '/mcp', headers: { host, ...model },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    })
    assert.equal(r.statusCode, 200, r.body)
    const reply = r.json()
    return reply.error ? { isError: true } : reply.result
  }
  async function search(q?: string) {
    const r = await tool('search_files', { channels: ['https://t.me/fixture_release'], q })
    assert.notEqual(r.isError, true, JSON.stringify(r))
    const items = r.structuredContent?.items
    assert.ok(Array.isArray(items))
    return items
  }
  async function reference() {
    const [row] = await search(attachment.name)
    assert.equal(row?.link, post.link)
    assert.ok(/^[a-f0-9-]{36}$/.test(row.file.file_ref))
    return row.file.file_ref
  }
  async function until(id: string, terminal: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const r = await tool('download_status', { download_id: id, wait_seconds: 0 })
      assert.notEqual(r.isError, true, JSON.stringify(r))
      if (r.structuredContent?.status === terminal) return r.structuredContent
      assert.equal(r.structuredContent?.status, 'downloading', JSON.stringify(r))
      await delay(20)
    }
    assert.fail('Expected download status ' + terminal)
  }
  return {
    dir, root, state, runtime, app, tool, search, reference, until,
    fetch: (id: string, headers: Record<string, string> = model) =>
      app.inject({ method: 'GET', url: '/mcp/files/' + id, headers: { host, ...headers } }),
  }
}

const rejected = (r: Reply) => r.isError === true || r.structuredContent?.status === 'failed'

test('file discovery finds uncaptained filenames and captions, and excludes protected or text-only posts', supported, async (t) => {
  const f = await fixture(t)
  const rows = await f.search()
  assert.equal(rows.length, 2)
  assert.equal(rows.filter((row) => row.link === post.link).length, 1)
  const byName = await f.search('V2.0.ZIP')
  assert.equal(byName.length, 1)
  const { name, kind, size } = byName[0].file
  assert.deepEqual({ name, kind, size }, { name: attachment.name, kind: 'document', size: bytes.length })
  assert.deepEqual((await f.search('说明关键词')).map((row) => row.file.name), ['older.zip'])
  assert.deepEqual(await f.search('不存在的附件'), [])
  assert.equal(f.state.downloads, 0)
  assert.ok(!JSON.stringify(rows).includes(attachment.uniqueId))
})

test('downloads save to a selected subdirectory and require MCP auth to fetch exact bytes', supported, async (t) => {
  const f = await fixture(t)
  const file_ref = await f.reference()
  const folder = '软件更新/测试'
  const r = await f.tool('download_file', { file_ref, folder })
  assert.notEqual(r.isError, true, JSON.stringify(r))
  assert.equal(r.structuredContent?.status, 'completed', JSON.stringify(r))
  const id = r.structuredContent?.download_id
  assert.ok(id)
  assert.equal(r.structuredContent?.path, 'downloads/' + folder + '/' + attachment.name)
  assert.deepEqual(readFileSync(join(f.root, folder, attachment.name)), bytes)
  assert.equal((await f.until(id, 'completed')).path, r.structuredContent.path)

  for (const headers of [{}, { authorization: 'Bearer test-admin' }]) {
    const denied = await f.fetch(id, headers as Record<string, string>)
    assert.equal(denied.statusCode, 401)
    assert.notDeepEqual(denied.rawPayload, bytes)
  }
  assert.equal((await f.fetch(id + '?token=test-mcp', {})).statusCode, 401)
  const admin = await f.app.inject({
    method: 'POST', url: '/api/login', headers: { host, origin }, payload: { token: 'test-admin' },
  })
  assert.equal(admin.statusCode, 200)
  assert.equal((await f.fetch(id, { cookie: String(admin.headers['set-cookie']).split(';')[0] })).statusCode, 401)
  assert.ok((await f.fetch(randomUUID())).statusCode >= 400)
  const found = await f.fetch(id)
  assert.equal(found.statusCode, 200, found.body)
  assert.match(String(found.headers['content-type']), /^application\/octet-stream\b/)
  assert.equal(Number(found.headers['content-length']), bytes.length)
  assert.equal(decodeURIComponent(String(found.headers['x-file-name'])), attachment.name)
  assert.deepEqual(found.rawPayload, bytes)
})

test('download requests reject invalid folders and recheck reference, membership and file identity', supported, async (t) => {
  const f = await fixture(t)
  const file_ref = await f.reference()
  for (const folder of ['../etc', '/tmp', 'folder/../elsewhere', 'other\\folder']) {
    assert.equal(rejected(await f.tool('download_file', { file_ref, folder })), true)
  }
  assert.equal(rejected(await f.tool('download_file', { file_ref: randomUUID() })), true)
  f.state.member = false
  assert.equal(rejected(await f.tool('download_file', { file_ref })), true)
  f.state.member = true
  f.state.channel.protected = true
  assert.equal(rejected(await f.tool('download_file', { file_ref })), true)
  f.state.channel.protected = false
  f.state.message = { ...post, file: { ...attachment, uniqueId: 'replaced' } }
  assert.equal(rejected(await f.tool('download_file', { file_ref })), true)
  f.state.message = post
  f.state.auth.account = 'fixture-second'
  await f.runtime.sync()
  assert.equal(rejected(await f.tool('download_file', { file_ref })), true)
  assert.equal(f.state.downloads, 0)
  assert.deepEqual(readdirSync(f.root), [])
})

test('publishing revalidates attachment rights after Telegram completes', supported, async (t) => {
  const f = await fixture(t)
  const file_ref = await f.reference()
  f.state.duringDownload = () => { f.state.message = { ...post, protected: true } }
  const r = await f.tool('download_file', { file_ref })
  assert.equal(rejected(r), true)
  assert.equal(f.state.downloads, 1)
  assert.equal(f.state.released, 1)
  assert.deepEqual(readdirSync(f.root), [])
  const id = r.structuredContent?.download_id
  if (id) assert.ok((await f.fetch(id)).statusCode >= 400)
})

test('a background download reports status, denies early fetch, and supports cancellation', supported, async (t) => {
  const f = await fixture(t)
  const file_ref = await f.reference()
  let enter!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  // The fallback timer prevents an unimplemented cancel from hanging test cleanup.
  f.state.duringDownload = async (signal) => {
    enter()
    await delay(2500, undefined, { signal })
  }
  const start = await f.tool('download_file', { file_ref, wait_seconds: 0 })
  assert.equal(start.structuredContent?.status, 'downloading', JSON.stringify(start))
  const id = start.structuredContent?.download_id
  assert.ok(id)
  await Promise.race([entered, delay(1000).then(() => assert.fail('Download did not start'))])
  assert.equal((await f.tool('download_status', { download_id: id, wait_seconds: 0 })).structuredContent?.status, 'downloading')
  assert.ok((await f.fetch(id)).statusCode >= 400)
  assert.notEqual((await f.tool('cancel_download', { download_id: id })).isError, true)
  await f.until(id, 'cancelled')
  assert.equal(f.state.aborted, true)
  assert.deepEqual(readdirSync(f.root), [])
  assert.ok((await f.fetch(id)).statusCode >= 400)
})
