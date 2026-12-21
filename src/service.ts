import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { Fault, type Audience, type Notify, type Rule, type Source } from './types.js'
import { Search, formatResult, querySchema } from './search.js'
import { Monitor } from './monitor.js'
import { render } from './notify.js'

const identifier = z.string().regex(/^-?[0-9]{1,20}$/)
export const ruleSchema = z.strictObject({
  id: identifier,
  alias: z.string().trim().max(64).default(''),
  mode: z.enum(['off', 'keywords', 'all']),
  keywords: z.array(z.string().trim().min(1).max(80)).max(32),
  allowModel: z.boolean().default(false),
  allowFullText: z.boolean().default(false),
}).refine((rule) => !rule.allowFullText || rule.allowModel, '请先允许 Hermes 查询片段')
export const messageSchema = z.strictObject({ message_ref: z.string().uuid() })
export const mcpSchema = querySchema.extend({
  request_id: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,96}$/)
    .optional(),
})
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export class Account {
  private readonly db: DatabaseSync
  readonly search: Search
  readonly monitor: Monitor
  private closed = false
  constructor(
    directory: string,
    readonly source: Source,
    readonly account: string,
    private notify?: Notify,
  ) {
    this.db = new DatabaseSync(join(directory, 'rules-' + hash(account) + '.sqlite'))
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY, rule TEXT NOT NULL); CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, fingerprint TEXT, reply TEXT, created INTEGER)',
    )
    this.search = new Search(source, this.rules)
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
      .map((row) => ruleSchema.parse(JSON.parse(String(row.rule))))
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
  async query(raw: z.input<typeof mcpSchema>) {
    const { request_id, ...input } = mcpSchema.parse(raw)
    const permissions = () =>
      input.channels.map((id) => {
        const rule = this.rules().find((r) => r.id === id)
        if (!rule) throw new Fault('DENIED', '查询包含未获授权的频道', 403)
        return rule.allowModel
      })
    if (permissions().every(Boolean)) {
      const page = await this.search.run(input, 'mcp')
      if (!permissions().every(Boolean)) throw new Fault('DENIED', '访问范围已变化', 403)
      return { ...page, mode: 'inline' }
    }
    if (!this.notify) throw new Fault('WEBHOOK_REQUIRED', '当前频道仅允许直送，请先配置 Hermes 通知路由', 409)
    if (!request_id) throw new Fault('REQUEST_ID', '直接投递必须传 request_id，重试应使用相同编号')
    const fingerprint = hash(JSON.stringify(input)),
      id = hash(request_id)
    this.db.prepare('DELETE FROM requests WHERE created < ?').run(Date.now() - 86400000)
    const prior = this.db.prepare('SELECT * FROM requests WHERE id=?').get(id)
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Fault('CONFLICT', '请求编号已用于其他查询', 409)
      return JSON.parse(String(prior.reply))
    }
    const delivery = randomUUID()
    this.db
      .prepare('INSERT INTO requests VALUES(?,?,?,?)')
      .run(id, fingerprint, JSON.stringify({ mode: 'direct', status: 'unknown', delivery }), Date.now())
    let started = false
    try {
      const { items, ...meta } = await this.search.run(input)
      this.requireAccount()
      const groups: (typeof items)[] = []
      for (const item of items) {
        const last = groups.at(-1)
        if (!last || Buffer.byteLength(render([...last, item])) > 3000) groups.push([item])
        else last.push(item)
      }
      let status = 'empty',
        sent = 0
      for (const [index, batch] of groups.entries()) {
        this.requireAccount()
        permissions()
        for (const channelId of new Set(input.channels)) {
          const target = await this.source.channel(channelId)
          if (target.protected || target.id !== channelId) throw new Fault('DENIED', '投递权限已变化', 403)
        }
        this.requireAccount()
        permissions()
        started = true
        status = await this.notify(batch, delivery + '-' + index)
        if (status !== 'delivered') break
        sent += batch.length
      }
      const reply = { ...meta, mode: 'direct', delivery, status, sent }
      this.db.prepare('UPDATE requests SET reply=? WHERE id=?').run(JSON.stringify(reply), id)
      return reply
    } catch (e) {
      if (!started && !this.closed) this.db.prepare('DELETE FROM requests WHERE id=?').run(id)
      throw e
    }
  }
  async close() {
    await this.monitor.stop()
    this.closed = true
    this.db.close()
  }
}
