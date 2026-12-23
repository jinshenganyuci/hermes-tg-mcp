import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Fault, type Source, type Post, type Result, type Channel, type Audience, type MessageDetail, type Attachment } from './types.js'

export const querySchema = z.strictObject({
  channels: z.array(z.string().regex(/^-?[0-9]{1,20}$/)).min(1).max(10),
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
export type FileRef = Reference & { file: Attachment }
const lifetime = 10 * 60 * 1000
export type Results = { items: Result[]; partial: boolean; issues: string[]; cursor?: string }
export class Search {
  private saved = new Map<string, Saved>()
  private references = new Map<string, Reference>()
  private files = new Map<string, FileRef>()
  constructor(private source: Source) {}
  private async readable(id: string) {
    const channel = await this.source.channel(id)
    if (channel.id !== id || channel.protected) throw new Fault('DENIED', '频道无法读取', 403)
    return channel
  }
  revoke(channel: string) {
    for (const [key, ref] of this.files) if (ref.channel === channel) this.files.delete(key)
    for (const [key, ref] of this.references) if (ref.channel === channel) this.references.delete(key)
    for (const [key, page] of this.saved) if (page.streams.some((s) => s.id === channel)) this.saved.delete(key)
  }
  private resolve(key: string, audience: Audience) {
    const ref = this.references.get(key)
    const auth = this.source.auth()
    if (
      !ref || ref.audience !== audience || ref.expires <= Date.now() ||
      auth.state !== 'ready' || auth.account !== ref.account
    ) throw new Fault('MESSAGE_REF', '全文引用已失效或没有访问权限，请重新查询', 403)
    if (!auth.connected) throw new Fault('OFFLINE', '请在 Telegram 恢复连接后重试', 409)
    return ref
  }
  async detail(key: string, audience: Audience): Promise<MessageDetail> {
    const ref = this.resolve(key, audience)
    await this.readable(ref.channel)
    this.resolve(key, audience)
    const post = await this.source.get(ref.channel, ref.id)
    if (!post || post.id !== ref.id || post.channelId !== ref.channel)
      throw new Fault('MISSING', '原帖已删除或不可用', 404)
    const channel = await this.readable(ref.channel)
    this.resolve(key, audience)
    const view = formatResult(channel, post)
    if (!view) throw new Fault('PROTECTED', '当前帖子受保护或没有可用链接', 403)
    // Keep line breaks, tabs, indentation and emoji sequences in release notes.
    const text = post.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, '')
    return { channel: view.channel, time: view.time, text, link: view.link }
  }
  fileRef(key: string): FileRef {
    const ref = this.files.get(key)
    if (!ref || ref.expires <= Date.now() || ref.account !== this.source.auth().account)
      throw new Fault('FILE_REF', '附件引用已失效，请重新搜索文件', 403)
    return ref
  }
  async run(input: z.input<typeof querySchema>, audience?: Audience, filesOnly = false): Promise<Results> {
    const { channels, q = '', from, to, limit, cursor } = querySchema.parse(input)
    if (from && to && from > to) throw new Fault('DATE_RANGE', '起始日期晚于结束日期')
    const ids = [...new Set(channels)]
    const { account, state, connected } = this.source.auth()
    if (!account || state !== 'ready') throw new Fault('LOGIN', '请先登录', 409)
    if (!connected) throw new Fault('OFFLINE', '请在 Telegram 恢复连接后重试', 409)
    const key = JSON.stringify([account, audience, ids, q, from, to, filesOnly])
    const needle = q.normalize('NFKC').toLowerCase()
    const matches = (p: Post) => !filesOnly || (p.file && (!needle ||
      [p.file.name, p.text].some((s) => s.normalize('NFKC').toLowerCase().includes(needle))))
    const matched = new Set<string>()
    const references: Array<{ result: Result; post: Post }> = []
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
    let budget = filesOnly ? 12 : 30,
      paused = false
    const advance = async (s: Stream) => {
      if (heads.has(s)) return
      try {
        if (!members.has(s.id)) members.set(s.id, await this.readable(s.id))
        for (;;) {
          if (!s.ids.length && s.done) return
          if (!s.ids.length && (Date.now() - started > 15000 || budget <= 0)) {
            paused = true
            return
          }
          if (!s.ids.length) {
            budget--
            // Telegram text search misses filenames on posts with no caption. Scan bounded
            // history pages and keep the real Telegram cursor even for pages with no files.
            const { posts, next } = await this.source.page(s.id, filesOnly ? '' : q, s.next,
              filesOnly ? 32 : Math.max(12, limit), filesOnly)
            if (next && next === s.next) throw new Fault('PAGING', '无法继续分页')
            s.next = next
            s.done = !next
            for (const p of posts) {
              if (p.channelId !== s.id || p.time >= high) continue
              if (p.time < low) {
                s.done = true
                break
              }
              if (!matches(p)) continue
              s.ids.push(p.id)
              cache.set(s.id + '/' + p.id, p)
            }
            continue
          }
          const id = s.ids[0]
          const p = cache.get(s.id + '/' + id) ?? (await this.source.get(s.id, id))
          if (p && p.channelId === s.id && p.id === id && p.time >= low && p.time < high && matches(p)) {
            heads.set(s, p)
            return
          }
          s.ids.shift()
        }
      } catch (e) {
        if (ids.length === 1 && e instanceof Fault) throw e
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
        matched.add(top.id)
        items.push(hit)
        if (audience) references.push({ result: hit, post })
      } else issues.add('已略过受限制或无可用链接的帖子')
      heads.delete(top)
      top.ids.shift()
    }
    // Membership or content protection can change while Telegram is returning history.
    await Promise.all([...matched].map((id) => this.readable(id)))
    const auth = this.source.auth()
    if (auth.account !== account || auth.state !== 'ready' || !auth.connected)
      throw new Fault('DENIED', '账号连接状态已变化，请重新查询', 403)
    if (audience && references.length) {
      const now = Date.now()
      for (const [k, ref] of this.references) if (ref.expires <= now) this.references.delete(k)
      for (const [k, ref] of this.files) if (ref.expires <= now) this.files.delete(k)
      for (const { result, post } of references) {
        const ref = { account, channel: post.channelId, id: post.id, audience, expires: now + lifetime }
        if (post.text.trim()) {
          if (this.references.size >= 2000) this.references.delete(this.references.keys().next().value!)
          result.message_ref = randomUUID()
          this.references.set(result.message_ref, ref)
        }
        if (audience === 'mcp' && post.file) {
          if (this.files.size >= 2000) this.files.delete(this.files.keys().next().value!)
          const { name, kind, size } = post.file
          result.file = { name, kind, size, file_ref: randomUUID() }
          this.files.set(result.file.file_ref, { ...ref, file: { ...post.file } })
        }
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
