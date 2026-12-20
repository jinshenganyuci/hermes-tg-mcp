import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Fault, type Source, type Rule, type Post, type Result, type Channel } from './types.js'

export const querySchema = z.strictObject({
  channels: z.array(z.string().max(64)).min(1).max(10),
  q: z.string().trim().max(128).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  limit: z.number().int().min(1).max(30).default(10),
  cursor: z.string().uuid().optional(),
})
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
export function formatResult(c: Channel, p: Post): Result | null {
  if (
    c.id !== p.channelId ||
    c.protected ||
    p.protected ||
    !p.link ||
    !/^https:\/\/t\.me\/(?:c\/\d+|[a-zA-Z0-9_]+)\/\d+(?:\?single)?$/.test(p.link)
  )
    return null
  const time = new Date(p.time * 1000 + 28800000).toISOString().slice(0, 19).replace('T', ' ') + ' +08:00'
  const text = Array.from(clean(p.text))
  return {
    channel: clean(c.title),
    time,
    excerpt: text.length ? text.slice(0, 160).join('') + (text.length > 160 ? '…' : '') : '（无文字说明）',
    link: p.link,
  }
}

type Stream = { id: string; next?: string; done: boolean; ids: string[] }
type Saved = { key: string; streams: Stream[]; expires: number }
export type Results = { items: Result[]; partial: boolean; issues: string[]; cursor?: string }
export class Search {
  private saved = new Map<string, Saved>()
  constructor(
    private source: Source,
    private rules: () => Rule[],
  ) {}
  async run(input: z.input<typeof querySchema>): Promise<Results> {
    const { channels, q = '', from, to, limit, cursor } = querySchema.parse(input)
    if (from && to && from > to) throw new Fault('DATE_RANGE', '起始日期晚于结束日期')
    const ids = [...new Set(channels)]
    const access = () => {
      const { account, state } = this.source.auth()
      if (!account || state !== 'ready') throw new Fault('LOGIN', '请先登录', 409)
      const rules = this.rules()
      return JSON.stringify([
        account,
        ids.map((id) => {
          const rule = rules.find((r) => r.id === id)
          if (!rule) throw new Fault('DENIED', '频道未授权', 403)
          return rule
        }),
        q,
        from,
        to,
      ])
    }
    const key = access()
    for (const [k, v] of this.saved) if (v.expires < Date.now()) this.saved.delete(k)
    const old = cursor ? this.saved.get(cursor) : undefined
    if (cursor && old?.key !== key) throw new Fault('CURSOR', '游标失效或查询条件已变，请重新查询')
    const streams: Stream[] = old
      ? structuredClone(old.streams)
      : ids.map((id) => ({ id, ids: [], done: false }))
    const low = from ? Date.parse(from + 'T00:00:00+08:00') / 1000 : 0
    const high = to ? Date.parse(to + 'T00:00:00+08:00') / 1000 + 86400 : Infinity
    const items: Result[] = [],
      issues = new Set<string>(),
      heads = new Map<Stream, Post>()
    const cache = new Map<string, Post>(),
      members = new Map<string, Channel>()
    const started = Date.now()
    let budget = 30,
      paused = false
    const advance = async (s: Stream) => {
      if (heads.has(s)) return
      try {
        if (!members.has(s.id)) members.set(s.id, await this.source.channel(s.id))
        const c = members.get(s.id)!
        if (c.protected) throw new Fault('PROTECTED', '频道内容受保护')
        for (;;) {
          if (!s.ids.length && s.done) return
          if (Date.now() - started > 15000 || budget <= 0) {
            paused = true
            return
          }
          if (!s.ids.length) {
            budget--
            const { posts, next } = await this.source.page(s.id, q, s.next, Math.max(12, limit))
            if (next && next === s.next) throw new Fault('PAGING', '无法继续分页')
            s.next = next
            s.done = !next
            for (const p of posts) {
              if (p.channelId !== s.id || p.time >= high) continue
              if (p.time < low) {
                s.done = true
                break
              }
              s.ids.push(p.id)
              cache.set(s.id + '/' + p.id, p)
            }
            continue
          }
          const id = s.ids[0]
          const p = cache.get(s.id + '/' + id) ?? (await this.source.get(s.id, id))
          if (p && p.channelId === s.id && p.id === id && p.time >= low && p.time < high) {
            heads.set(s, p)
            return
          }
          s.ids.shift()
        }
      } catch (e) {
        s.ids = []
        s.done = true
        issues.add(
          e instanceof Fault && e.retryAfter ? 'Telegram 限流，请稍后再查' : '部分频道无法读取或受保护',
        )
      }
    }
    while (items.length < limit) {
      await Promise.all(streams.filter((s) => !s.done || s.ids.length).map(advance))
      if (paused) {
        issues.add('本轮达到查询上限，继续翻页可获取更多结果')
        break
      }
      const top = streams
        .filter((s) => heads.has(s))
        .sort((a, b) => heads.get(b)!.time - heads.get(a)!.time)[0]
      if (!top) break
      const hit = formatResult(members.get(top.id)!, heads.get(top)!)
      if (hit) items.push(hit)
      else issues.add('已略过受限制或无可用链接的帖子')
      heads.delete(top)
      top.ids.shift()
    }
    if (access() !== key) throw new Fault('DENIED', '访问权限已变化', 403)
    let next: string | undefined
    if (streams.some((s) => !s.done || s.ids.length)) {
      next = randomUUID()
      if (this.saved.size >= 200) this.saved.delete(this.saved.keys().next().value!)
      this.saved.set(next, { key, streams, expires: Date.now() + 600000 })
    }
    return { items, cursor: next, partial: issues.size > 0, issues: [...issues] }
  }
}
