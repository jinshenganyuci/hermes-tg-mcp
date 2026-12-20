import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Monitor } from '../src/monitor.js'
import { formatResult } from '../src/search.js'
import { demoSource } from '../src/demo.js'
import type { Rule, Post, Source } from '../src/types.js'

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await delay(25)
  }
  assert.ok(check(), 'monitor did not complete')
}
const post = (i: number, text = 'debian patch'): Post => ({
  channelId: '1',
  id: String(i),
  protected: false,
  text,
  time: 1734400000 + i,
  link: 'https://t.me/news/' + i,
})
function fixture() {
  const db = new DatabaseSync(':memory:')
  const posts = [post(1)]
  let handler = (p: Post) => {}
  const source: Source = {
    ...demoSource(),
    page: async () => ({ posts }),
    get: async (_, id) => posts.find((p) => p.id === id) ?? null,
    onPost(fn) {
      handler = fn
      return () => {
        handler = () => {}
      }
    },
  }
  const rule: Rule = { id: '1', mode: 'keywords', alias: '别名', keywords: ['Debian'], allowModel: false }
  const calls: string[] = []
  const create = () =>
    new Monitor(
      db,
      source,
      () => [rule],
      async ([event]) => {
        assert.equal(event.channel, '系统更新')
        calls.push(event.link)
        return event.link.endsWith('/7') ? 'unknown' : event.link.endsWith('/8') ? 'failed' : 'delivered'
      },
      formatResult,
    )
  return { db, create, posts, calls, rule, source, emit: (p: Post) => handler(p) }
}

test('local monitoring stores references, checks access on demand and never replays hits to a new route', async (t) => {
  const { db, create, posts, calls, rule, source, emit } = fixture()
  let m = new Monitor(db, source, () => [rule], undefined, formatResult)
  t.after(async () => {
    await m.stop()
    db.close()
  })
  m.start()
  await m.configure(rule)
  for (let i = 2; i <= 13; i++) {
    posts.unshift(post(i))
    emit(posts[0])
    emit(posts[0])
  }
  assert.equal(m.status()[0].pending, 0)
  assert.equal(m.status()[0].recent, 12)
  const rows = db.prepare('SELECT * FROM monitor_delivery').all()
  assert.ok(rows.every((row) => row.status === 'local' && row.delivery_id === null))
  assert.ok(!JSON.stringify(rows).includes('patch'))
  const recent = await m.recent('1')
  assert.equal(recent.length, 10)
  assert.equal(recent[0].link, post(13).link)
  await assert.rejects(m.recent('2'))
  posts[0].protected = true
  posts[1].text = 'unrelated edit'
  posts.splice(2, 1)
  assert.equal((await m.recent('1')).length, 7)
  const original = source.channel
  source.channel = async (id) => ({ ...(await original(id)), protected: true })
  await assert.rejects(m.recent('1'))
  source.channel = original
  db.exec('UPDATE monitor_delivery SET created = 0')
  assert.deepEqual(await m.recent('1'), [])
  await m.stop()
  posts.unshift(post(14))
  m = create()
  m.start()
  await m.configure(rule)
  posts.unshift(post(15))
  emit(posts[0])
  await waitFor(() => calls.length === 1)
  assert.deepEqual(calls, [post(15).link])
  rule.mode = 'off'
  await m.configure(rule)
  await assert.rejects(m.recent('1'))
})

test('monitor establishes a baseline, filters posts, matches edits once and recovers gaps on restart', async () => {
  const { db, posts, calls, rule, create, emit } = fixture()
  let m = create()
  m.start()
  await m.configure(rule)
  emit(posts[0])
  posts.unshift(post(2, 'irrelevant'))
  emit(posts[0])
  await delay(15)
  assert.equal(calls.length, 0)
  posts[0] = post(2)
  emit(posts[0])
  emit(posts[0])
  await waitFor(() => calls.length === 1)
  await m.stop()
  posts.unshift(post(4), post(3))
  m = create()
  m.start()
  await waitFor(() => calls.length === 3)
  assert.deepEqual(
    calls.map((v) => v.slice(-1)),
    ['2', '3', '4'],
  )
  assert.equal(m.status()[0].pending, 0)
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM monitor_delivery').all()).includes('patch'))
  await m.stop()
  db.close()
})

test('monitor rechecks protection, tracks failures and does not retry uncertain delivery', async () => {
  const { db, posts, rule, create, calls, emit } = fixture()
  const m = create()
  m.start()
  await m.configure(rule)
  posts.unshift({ ...post(6), protected: true }, post(7), post(8))
  for (const n of [6, 7, 8]) emit(post(n))
  await waitFor(() => m.status()[0].unknown === 1 && m.status()[0].failed === 1)
  emit(post(7))
  await delay(40)
  assert.deepEqual(
    calls.map((v) => v.slice(-1)),
    ['7', '8'],
  )
  rule.mode = 'off'
  await m.configure(rule)
  assert.equal(m.status()[0].failed, 0)
  await m.stop()
  db.close()
})
