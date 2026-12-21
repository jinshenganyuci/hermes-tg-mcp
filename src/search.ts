import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Fault, type Source, type Rule, type Post, type Result, type Channel, type Audience, type MessageDetail } from './types.js'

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
type Reference = { account: string; channel: string; id: string; audience: Audience; expires: number }
const lifetime = 10 * 60 * 1000
const canRead = (rule: Rule, audience: Audience) =>
  audience === 'admin' || (audience === 'mcp' && rule.allowModel && rule.allowFullText === true)

export type Results = { items: Result[]; partial: boolean; issues: string[]; cursor?: string }
export class Search {
  private saved = new Map<string, Saved>()
  private references = new Map<string, Reference>()
  constructor(
    private source: Source,
    private rules: () => Rule[],
  ) {}
  revoke(channel: string) {
    for (const [key, ref] of this.references) if (ref.channel === channel) this.references.delete(key)
    for (const [key, page] of this.saved) if (page.streams.some((s) => s.id === channel)) this.saved.delete(key)
  }
  private resolve(key: string, audience: Audience) {
    const ref = this.references.get(key)
    const auth = this.source.auth()
    if (
      !ref || ref.audience !== audience || ref.expires <= Date.now() ||
      auth.state !== 'ready' || auth.account !== ref.account ||
      !this.rules().some((r) => r.id === ref.channel && canRead(r, audience))
    ) throw new Fault('MESSAGE_REF', '全文引用已失效或没有访问权限，请重新查询', 403)
    if (!auth.connected) throw new Fault('OFFLINE', '请在 Telegram 恢复连接后重试', 409)
    return ref
  }
  async detail(key: string, audience: Audience): Promise<MessageDetail> {
    const ref = this.resolve(key, audience)
    const membership = async () => {
      const channel = await this.source.channel(ref.channel)
      this.resolve(key, audience)
      if (channel.id !== ref.channel || channel.protected) throw new Fault('DENIED', '频道无法读取', 403)
      return channel
    }
    await membership()
    this.resolve(key, audience)
    const post = await this.source.get(ref.channel, ref.id)
    if (!post || post.id !== ref.id || post.channelId !== ref.channel)
      throw new Fault('MISSING', '原帖已删除或不可用', 404)
    const channel = await membership()
    this.resolve(key, audience)
    const view = formatResult(channel, post)
    if (!view) throw new Fault('PROTECTED', '当前帖子受保护或没有可用链接', 403)
    // Keep line breaks, tabs, indentation and emoji sequences in release notes.
    const text = post.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, '')
    return { channel: view.channel, time: view.time, text, link: view.link }
  }
  async run(input: z.input<typeof querySchema>, audience?: Audience): Promise<Results> {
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
    const references: Array<{ result: Result; channel: string; id: string }> = []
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
      const post = heads.get(top)!
      const hit = formatResult(members.get(top.id)!, post)
      if (hit) {
        items.push(hit)
        if (audience && post.text.trim()) references.push({ result: hit, channel: top.id, id: post.id })
      } else issues.add('已略过受限制或无可用链接的帖子')
      heads.delete(top)
      top.ids.shift()
    }
    if (access() !== key) throw new Fault('DENIED', '访问权限已变化', 403)
    if (audience && references.length) {
      const account = this.source.auth().account!
      const allowed = new Set(this.rules().filter((r) => canRead(r, audience)).map((r) => r.id))
      const now = Date.now()
      for (const [k, ref] of this.references) if (ref.expires <= now) this.references.delete(k)
      for (const { result, channel, id } of references) {
        if (!allowed.has(channel)) continue
        if (this.references.size >= 2000) this.references.delete(this.references.keys().next().value!)
        result.message_ref = randomUUID()
        this.references.set(result.message_ref, { account, channel, id, audience, expires: now + lifetime })
      }
    }
    let next: string | undefined
    if (streams.some((s) => !s.done || s.ids.length)) {
      next = randomUUID()
      if (this.saved.size >= 200) this.saved.delete(this.saved.keys().next().value!)
      this.saved.set(next, { key, streams, expires: Date.now() + lifetime })
    }
    return { items, cursor: next, partial: issues.size > 0, issues: [...issues] }
  }
}
