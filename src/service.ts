import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { Fault, type Audience, type Notify, type Rule, type Source } from './types.js'
import { Search, formatResult, querySchema } from './search.js'
import { Monitor } from './monitor.js'
import { Downloads } from './downloads.js'

const identifier = z.string().regex(/^-?[0-9]{1,20}$/)
export const ruleSchema = z.strictObject({
  id: identifier,
  alias: z.string().trim().max(64).default(''),
  mode: z.enum(['off', 'keywords', 'all']),
  keywords: z.array(z.string().trim().min(1).max(80)).max(32),
})
// Only restore aliases and monitoring settings from older databases.
const storedRule = z.object(ruleSchema.shape)
export const messageSchema = z.strictObject({ message_ref: z.string().uuid() })
export const listSchema = z.strictObject({ q: z.string().trim().max(256).optional() })
export const mcpSchema = querySchema.extend({
  channels: z.array(z.string().trim().min(1).max(256)).min(1).max(10),
})

// Resolve handles only within the user's current membership. Never fetch a URL or join a chat.
const handle = (name: string) => name.match(/^(?:@|(?:https?:\/\/)?t\.me\/(?:s\/)?)([a-z0-9_]+)\/?$/i)?.[1]?.toLowerCase()
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export class Account {
  private readonly db: DatabaseSync
  readonly search: Search
  readonly downloads: Downloads
  readonly monitor: Monitor
  private closed = false
  constructor(
    directory: string,
    readonly source: Source,
    readonly account: string,
    notify?: Notify,
    root = 'downloads',
  ) {
    this.db = new DatabaseSync(join(directory, 'rules-' + hash(account) + '.sqlite'))
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY, rule TEXT NOT NULL)',
    )
    this.search = new Search(source)
    this.downloads = new Downloads(source, account, this.search, root, join(directory, 'tdlib', 'files'))
    this.monitor = new Monitor(this.db, source, this.rules, notify, formatResult)
    this.updateWatch()
    this.monitor.start()
  }
  private updateWatch() {
    this.source.setWatched?.(
      this.rules()
        .filter((r) => r.mode !== 'off')
        .map((r) => r.id),
    )
  }
  rules = (): Rule[] => {
    if (this.closed || this.source.auth().account !== this.account || this.source.auth().state !== 'ready')
      return []
    return this.db
      .prepare('SELECT rule FROM rules ORDER BY rowid')
      .all()
      .map((row) => storedRule.parse(JSON.parse(String(row.rule))))
  }
  private requireAccount() {
    if (this.closed || this.source.auth().state !== 'ready' || this.source.auth().account !== this.account)
      throw new Fault('LOGIN', '账号已离线，请重新登录', 409)
  }
  async save(r: Rule) {
    r = ruleSchema.parse(r)
    if (r.mode === 'keywords' && !r.keywords.length) throw new Fault('EMPTY', '请填写监控关键词')
    const c = await this.source.channel(r.id)
    this.requireAccount()
    if (c.protected || c.id !== r.id) throw new Fault('PROTECTED', '该频道禁止分享内容', 403)
    this.db.prepare('INSERT OR REPLACE INTO rules(id,rule) VALUES(?,?)').run(r.id, JSON.stringify(r))
    this.search.revoke(r.id)
    this.updateWatch()
    await this.monitor.configure(r)
  }
  remove(id: string) {
    this.requireAccount()
    this.db.prepare('DELETE FROM rules WHERE id=?').run(identifier.parse(id))
    this.search.revoke(id)
    this.updateWatch()
    this.monitor.remove(id)
  }
  async getMessage(raw: z.input<typeof messageSchema>, audience: Audience) {
    this.requireAccount()
    const { message_ref } = messageSchema.parse(raw)
    return this.search.detail(message_ref, audience)
  }
  async listChannels(q = '') {
    this.requireAccount()
    const channels = await this.source.channels()
    this.requireAccount()
    const aliases = new Map(this.rules().map((r) => [r.id, r.alias]))
    const needle = q.trim().toLowerCase()
    const username = handle(needle)
    return channels
      .filter((c) => !c.protected)
      .map(({ id, title, username }) => ({
        id, title, username, alias: aliases.get(id) || title, mode: 'inline', full_text: true,
      }))
      .filter((c) => username
        ? c.username?.toLowerCase() === username
        : [c.id, c.title, c.alias, c.username].some((s) => s?.toLowerCase().includes(needle)))
  }
  async query(raw: z.input<typeof mcpSchema>, filesOnly = false) {
    this.requireAccount()
    const input = mcpSchema.parse(raw)
    if (input.channels.some((name) => !identifier.safeParse(name).success)) {
      const available = await this.listChannels()
      input.channels = input.channels.map((name) => {
        if (identifier.safeParse(name).success) return name
        const username = handle(name)
        const matches = available.filter((c) => username
          ? c.username?.toLowerCase() === username
          : !/^(?:@|https?:|t\.me\/)/i.test(name) &&
            [c.alias, c.title, c.username].some((s) => s?.trim().toLowerCase() === name.toLowerCase()))
        if (!matches.length) throw new Fault('MISSING', '未找到已加入且可读取的频道，请用 list_channels 查找', 404)
        if (matches.length > 1) throw new Fault('AMBIGUOUS', '频道重名，请用 list_channels 确认频道编号', 409)
        return matches[0].id
      })
    }
    this.requireAccount()
    const page = await this.search.run(input, 'mcp', filesOnly)
    this.requireAccount()
    return { ...page, mode: 'inline' }
  }
  async close() {
    await this.downloads.close()
    await this.monitor.stop()
    this.closed = true
    this.db.close()
  }
}
