import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatResult, Search } from '../src/search.js'
import { Fault, type Auth, type Channel, type Page, type Post, type Rule, type Source } from '../src/types.js'

const epoch = Date.parse('2026-04-15T00:00:00Z') / 1000
const channel = (id: string, extra: Partial<Channel> = {}): Channel => ({
  id,
  title: '频道 ' + id,
  protected: false,
  ...extra,
})
const post = (id: string, order: number, extra: Partial<Post> = {}): Post => ({
  channelId: id,
  id: String(order),
  time: epoch + order,
  text: '更新 ' + order,
  link: 'https://t.me/test_channel_' + id + '/' + order,
  protected: false,
  ...extra,
})
const rulesFor = (...ids: string[]): Rule[] =>
  ids.map((id) => ({
    id,
    alias: '',
    mode: 'off',
    keywords: [],
    allowModel: false,
  }))
function sourceFor(channels: Channel[], overrides: Partial<Source> = {}): Source {
  return {
    auth: () => ({ state: 'ready', account: '100', connected: true }),
    channels: async () => channels,
    async channel(id) {
      const found = channels.find((value) => value.id === id)
      if (!found) throw new Fault('DENIED', '不可读取频道', 403)
      return found
    },
    page: async () => ({ posts: [] }),
    get: async () => null,
    onPost() {},
    async password() {},
    async close() {},
    ...overrides,
  }
}
const hasFault = (code: string, status?: number) => (error: unknown) =>
  error instanceof Fault && error.code === code && (status === undefined || error.status === status)
const links = (result: Awaited<ReturnType<Search['run']>>) => result.items.map((item) => item.link)

test('merges independent channel pages in descending time and resumes buffered posts once', async () => {
  const a = [post('1', 9), post('1', 7), post('1', 5), post('1', 1)]
  const b = [post('2', 8), post('2', 6), post('2', 4), post('2', 2)]
  const pages = new Map<string, Page>([
    ['1:first', { posts: a.slice(0, 2), next: 'a-next' }],
    ['1:a-next', { posts: a.slice(2) }],
    ['2:first', { posts: b.slice(0, 2), next: 'b-next' }],
    ['2:b-next', { posts: b.slice(2) }],
  ])
  const pageCalls: string[] = []
  const getCalls: string[] = []
  const source = sourceFor([channel('1'), channel('2')], {
    async page(id, query, cursor) {
      assert.equal(query, '更新')
      const key = id + ':' + (cursor ?? 'first')
      pageCalls.push(key)
      const page = pages.get(key)
      assert.ok(page)
      return page
    },
    async get(id, mid) {
      getCalls.push(id + ':' + mid)
      return [...a, ...b].find((p) => p.channelId === id && p.id === mid) ?? null
    },
  })
  const search = new Search(source, () => rulesFor('1', '2'))
  const query = { channels: ['1', '2', '1'], q: ' 更新 ', limit: 3 }
  const first = await search.run(query)
  assert.ok(first.cursor)
  assert.deepEqual(links(first), [a[0].link, b[0].link, a[1].link])
  assert.deepEqual(pageCalls, ['1:first', '2:first'])
  assert.deepEqual(getCalls, [])

  const second = await search.run({ ...query, cursor: first.cursor })
  assert.ok(second.cursor)
  assert.deepEqual(links(second), [b[1].link, a[2].link, b[2].link])
  assert.deepEqual(pageCalls, ['1:first', '2:first', '1:a-next', '2:b-next'])
  assert.deepEqual(getCalls, ['2:6'])

  const third = await search.run({ ...query, cursor: second.cursor })
  assert.equal(third.cursor, undefined)
  assert.deepEqual(links(third), [b[3].link, a[3].link])
  assert.equal(pageCalls.length, 4)
  assert.deepEqual(getCalls.slice(1).sort(), ['1:1', '2:2'])
  for (const result of [first, second, third]) {
    assert.equal(result.partial, false)
    assert.deepEqual(result.issues, [])
  }
})

test('uses inclusive Beijing calendar dates across the leap day boundary', async () => {
  const at = (order: number, utc: string) => post('1', order, { time: Date.parse(utc) / 1000 })
  const upper = at(4, '2024-03-01T16:00:00Z')
  const last = at(3, '2024-03-01T15:59:59Z')
  const first = at(2, '2024-02-29T16:00:00Z')
  const lower = at(1, '2024-02-29T15:59:59Z')
  const calls: (string | undefined)[] = []
  const source = sourceFor([channel('1')], {
    async page(_id, _query, cursor) {
      calls.push(cursor)
      if (cursor === undefined) return { posts: [upper, last], next: 'next' }
      if (cursor === 'next') return { posts: [first, lower], next: 'older' }
      assert.fail('读取早于日期下限的历史页')
    },
  })
  const search = new Search(source, () => rulesFor('1'))
  const query = { channels: ['1'], from: '2024-03-01', to: '2024-03-01' }
  const result = await search.run(query)
  assert.deepEqual(calls, [undefined, 'next'])
  assert.deepEqual(links(result), [last.link, first.link])
  assert.deepEqual(
    result.items.map((item) => item.time),
    ['2024-03-01 23:59:59 +08:00', '2024-03-01 00:00:00 +08:00'],
  )
  assert.equal(result.cursor, undefined)
  assert.equal(result.partial, false)
  await assert.rejects(search.run({ ...query, from: '2024-03-02' }), hasFault('DATE_RANGE'))
  assert.equal(calls.length, 2)
})

test('checks login and rules before reading any channel and after asynchronous reads', async () => {
  const channels = [channel('1'), channel('2')]
  let auth: Auth = { state: 'qr', connected: true }
  let rules = rulesFor('1')
  const reads: string[] = []
  const source = sourceFor(channels, {
    auth: () => auth,
    async channel(id) {
      reads.push('channel ' + id)
      return channels[0]
    },
    async page(id) {
      reads.push('page ' + id)
      rules = []
      return { posts: [post(id, 1)] }
    },
  })
  const search = new Search(source, () => rules)
  await assert.rejects(search.run({ channels: ['1'] }), hasFault('LOGIN', 409))
  auth = { state: 'ready', account: '100', connected: true }
  await assert.rejects(search.run({ channels: ['1', '2'] }), hasFault('DENIED', 403))
  assert.deepEqual(reads, [])
  await assert.rejects(search.run({ channels: ['1'] }), hasFault('DENIED', 403))
  assert.deepEqual(reads, ['channel 1', 'page 1'])
})

test('binds cursors to the account, rule and query and rechecks current membership', async () => {
  const ch = channel('1')
  let auth: Auth = { state: 'ready', account: '100', connected: true }
  let rules = rulesFor('1')
  let member = true
  let membershipReads = 0
  let postReads = 0
  const source = sourceFor([ch], {
    auth: () => auth,
    async channel() {
      membershipReads++
      if (!member) throw new Fault('DENIED', '已退出频道', 403)
      return ch
    },
    async page() {
      return { posts: [post('1', 2), post('1', 1)] }
    },
    async get() {
      postReads++
      return post('1', 1)
    },
  })
  const search = new Search(source, () => rules)
  const query = { channels: ['1'], q: '更新', limit: 1 }
  const first = await search.run(query)
  assert.ok(first.cursor)
  const next = { ...query, cursor: first.cursor }
  await assert.rejects(search.run({ ...next, q: '其他' }), hasFault('CURSOR'))
  auth = { ...auth, account: '200' }
  await assert.rejects(search.run(next), hasFault('CURSOR'))
  auth = { ...auth, account: '100' }
  rules = rules.map((rule) => ({ ...rule, allowModel: true }))
  await assert.rejects(search.run(next), hasFault('CURSOR'))
  rules = []
  await assert.rejects(search.run(next), hasFault('DENIED', 403))
  assert.equal(membershipReads, 1)

  rules = rulesFor('1')
  member = false
  const result = await search.run(next)
  assert.equal(membershipReads, 2)
  assert.equal(postReads, 0)
  assert.deepEqual(result.items, [])
  assert.equal(result.partial, true)
  assert.equal(result.cursor, undefined)
})

test('returns remaining public posts when content is protected or Telegram rate limits a channel', async () => {
  const pageCalls: string[] = []
  const readable = post('1', 1)
  const source = sourceFor([channel('1'), channel('2', { protected: true }), channel('3')], {
    async page(id) {
      pageCalls.push(id)
      if (id === '3') throw new Fault('FLOOD_WAIT', '测试限流响应', 429, 6)
      return {
        posts: [
          post(id, 5, { protected: true }),
          post(id, 4, { link: undefined }),
          post(id, 3, { link: 'https://t.me.example.test/demo/3' }),
          post('2', 2),
          readable,
        ],
      }
    },
  })
  const search = new Search(source, () => rulesFor('1', '2', '3'))
  const result = await search.run({ channels: ['1', '2', '3'] })
  assert.deepEqual(pageCalls.sort(), ['1', '3'])
  assert.deepEqual(links(result), [readable.link])
  assert.equal(result.partial, true)
  assert.equal(result.cursor, undefined)
  assert.deepEqual(
    result.issues.sort(),
    ['Telegram 限流，请稍后再查', '已略过受限制或无可用链接的帖子', '部分频道无法读取或受保护'].sort(),
  )
})

test('formats exactly four fields, strips control characters and truncates on code point boundaries', () => {
  const ch = channel('1', { title: '\n频道\u200B\t名称 ' })
  const text = '提示\u0000标题\n' + '😀'.repeat(155)
  const p = post('1', 1, { text, link: 'https://t.me/c/123456/42?single' })
  assert.deepEqual(formatResult(ch, p), {
    channel: '频道 名称',
    time: '2026-04-15 08:00:01 +08:00',
    excerpt: '提示 标题 ' + '😀'.repeat(154) + '…',
    link: 'https://t.me/c/123456/42?single',
  })
  assert.equal(formatResult(ch, { ...p, text: '\n\t\u0000\u200B' })?.excerpt, '（无文字说明）')
  assert.equal(formatResult(ch, { ...p, channelId: '2' }), null)
  assert.equal(formatResult(ch, { ...p, protected: true }), null)
  assert.equal(formatResult({ ...ch, protected: true }, p), null)
})
