import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Fault, type Channel, type Notify, type Post, type Result, type Rule, type Source } from './types.js'

const POLL_MS = 1000
const SCAN_INTERVAL = 60
const PAGE_SIZE = 30
const PAGES_PER_POLL = 4
const SENDS_PER_POLL = 4
const MAX_ATTEMPTS = 8
const DELIVERY_LIFETIME = 86400
const ZERO = '0'
const now = () => Math.floor(Date.now() / 1000)
const messageId = (value: string) => /^[1-9][0-9]{0,19}$/.test(value)
const later = (a: string, b: string) => a.length > b.length || (a.length === b.length && a > b)
const words = (rule: Rule) =>
  [...new Set(rule.keywords.map((word) => word.trim().toLowerCase()).filter(Boolean))].sort()
const enabled = (rule: Rule) => rule.mode === 'all' || (rule.mode === 'keywords' && words(rule).length > 0)
const signature = (rule: Rule, notify?: Notify) =>
  JSON.stringify([rule.mode, rule.mode === 'keywords' ? words(rule) : [], Boolean(notify)])
const matches = (rule: Rule, post: Post) =>
  rule.mode === 'all' ||
  (rule.mode === 'keywords' && words(rule).some((term) => post.text.toLowerCase().includes(term)))

const LOGIN = 'Telegram 暂未连接，重连后补查新帖'
const BASELINE = '尚未建立监控起点，起点确认前的帖子不发送'
const CONTINUING = '正在分批补查'
const GAP = '补查未能衔接上次进度，可能有缺口'
const PROTECTED = '频道或帖子受保护，无法发送'
const MEMBERSHIP = '无法确认频道成员身份，已暂停补查和投递'
const THROTTLED = 'Telegram 限流，等待后重试'
const READ_ERROR = 'Telegram 读取失败，稍后重试'
const SEND_ERROR = '通知发送失败'
const UNCONFIRMED = '通知结果不明，需要核对收件会话'
const NO_LINK = '帖子无可用原帖链接，已跳过'
const PERSIST_ERROR = '监控状态暂时无法保存'

class Superseded extends Error {}

type State = {
  id: string
  rule_key: string
  revision: string
  baseline: string | null
  covered: string | null
  scan_head: string | null
  scan_cursor: string | null
  scan_after: number
  telegram_after: number
  last_check: number | null
  last_sent: number | null
  scan_issue: string | null
  delivery_issue: string | null
  gap: number
}
type Delivery = {
  post_id: string
  delivery_id: string
  attempts: number
  created: number
}
type MonitorStatus = {
  id: string
  recent: number
  lastCheck?: number
  lastSent?: number
  pending: number
  failed: number
  unknown: number
  issue?: string
}

export class Monitor {
  private readonly account?: string
  private readonly initializes = new Map<string, Promise<void>>()
  private timer?: NodeJS.Timeout
  private unsubscribe?: () => void
  private worker?: Promise<void>
  private running = false
  private halted = false
  private wasOnline = false
  private sourceBackoff = 0
  private persistenceIssue = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly source: Source,
    private readonly rules: () => Rule[],
    private readonly notify: Notify | undefined,
    private readonly format: (channel: Channel, post: Post) => Result | null,
  ) {
    const auth = source.auth()
    this.account = auth.state === 'ready' ? auth.account : undefined
    db.exec(`
      CREATE TABLE IF NOT EXISTS monitor_state (
        id TEXT PRIMARY KEY, rule_key TEXT NOT NULL, revision TEXT NOT NULL,
        baseline TEXT, covered TEXT, scan_head TEXT, scan_cursor TEXT,
        scan_after INTEGER NOT NULL DEFAULT 0, telegram_after INTEGER NOT NULL DEFAULT 0,
        last_check INTEGER, last_sent INTEGER, scan_issue TEXT, delivery_issue TEXT,
        gap INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS monitor_delivery (
        channel_id TEXT NOT NULL, post_id TEXT NOT NULL,
        delivery_id TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, retry_at INTEGER,
        PRIMARY KEY (channel_id, post_id)
      );
      CREATE INDEX IF NOT EXISTS monitor_due ON monitor_delivery(channel_id, retry_at);
      CREATE INDEX IF NOT EXISTS monitor_recent ON monitor_delivery(channel_id, created DESC);
    `)
    const prior = db.prepare('SELECT MAX(telegram_after) AS until FROM monitor_state').get()
    this.sourceBackoff = Number(prior?.until ?? 0)
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.halted = false
    this.wasOnline = false
    // A crash between starting a send and recording its result leaves its outcome uncertain.
    this.db.exec("UPDATE monitor_delivery SET status = 'unknown', retry_at = NULL WHERE status = 'sending'")
    // A deployment without a route must never enqueue a backlog for a future recipient.
    if (!this.notify)
      this.db.exec(
        "UPDATE monitor_delivery SET status = 'local', retry_at = NULL, delivery_id = NULL WHERE status = 'pending' OR (status = 'failed' AND retry_at IS NOT NULL)",
      )
    const unsubscribe = this.source.onPost((post) => {
      if (!this.running || !this.isOnline()) return
      try {
        this.ingest(post)
        this.kick()
      } catch {
        this.persistenceIssue = true
      }
    })
    this.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : undefined
    this.timer = setInterval(() => this.kick(), POLL_MS)
    this.timer.unref()
    this.kick()
  }

  async stop(): Promise<void> {
    this.halted = true
    this.running = false
    clearInterval(this.timer)
    this.timer = undefined
    this.unsubscribe?.()
    this.unsubscribe = undefined
    await Promise.allSettled([this.worker, ...this.initializes.values()])
  }

  async configure(rule: Rule): Promise<void> {
    if (this.halted || !this.sameAccount()) return
    if (!enabled(rule)) {
      this.remove(rule.id)
      return
    }
    const state = this.prepareRule(rule)
    if (this.isOnline() && this.sourceBackoff <= now()) await this.initialize(state)
    this.kick()
  }

  remove(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM monitor_delivery WHERE channel_id = ?').run(id)
      this.db.prepare('DELETE FROM monitor_state WHERE id = ?').run(id)
    })
  }

  // Resolve only on an authenticated administrator request. Never cache message bodies.
  async recent(id: string): Promise<Result[]> {
    const state = this.state(id)
    if (!state || !this.sameAccount() || this.halted)
      throw new Fault('DENIED', '此频道尚未开启监控', 403)
    if (!this.isOnline()) throw new Fault('OFFLINE', LOGIN, 409)
    try {
      await this.member(state)
      const rows = this.db
        .prepare(
          `SELECT post_id FROM monitor_delivery WHERE channel_id = ? AND created > ?
           ORDER BY created DESC, length(post_id) DESC, post_id DESC LIMIT 10`,
        )
        .all(id, now() - DELIVERY_LIFETIME)
      const posts = await Promise.all(rows.map((row) => this.source.get(id, String(row.post_id))))
      const channel = await this.member(state)
      const rule = this.currentRule(state)
      const items: Result[] = []
      for (const [index, post] of posts.entries()) {
        if (!post || post.id !== rows[index].post_id || post.channelId !== id || !matches(rule, post)) continue
        const hit = this.format(channel, post)
        if (hit) items.push(hit)
      }
      return items
    } catch (error) {
      if (error instanceof Superseded) throw new Fault('DENIED', '账号或监控规则已变化，请刷新后重试', 403)
      throw error
    }
  }

  status(): MonitorStatus[] {
    if (!this.sameAccount()) return []
    return this.rules().map((rule) => {
      const state = this.state(rule.id)
      const counts = this.db
        .prepare(
          `SELECT
        COUNT(*) FILTER (WHERE status IN ('pending', 'sending')) AS pending,
        COUNT(*) FILTER (WHERE status = 'failed') AS failed,
        COUNT(*) FILTER (WHERE status = 'unknown') AS unknown
        FROM monitor_delivery WHERE channel_id = ?`,
        )
        .get(rule.id)!
      const pending = Number(counts.pending),
        failed = Number(counts.failed),
        unknown = Number(counts.unknown)
      const issues = enabled(rule)
        ? [
            this.isOnline() ? undefined : LOGIN,
            this.persistenceIssue ? PERSIST_ERROR : undefined,
            state?.scan_issue ?? (state?.baseline == null ? BASELINE : undefined),
            state?.gap ? GAP : undefined,
            state?.delivery_issue ?? (failed ? SEND_ERROR : undefined),
            unknown ? UNCONFIRMED : undefined,
          ]
        : []
      const issue = [...new Set(issues.filter(Boolean))].join('；') || undefined
      return {
        id: rule.id,
        recent: Number(
          this.db
            .prepare('SELECT COUNT(*) AS n FROM monitor_delivery WHERE channel_id = ? AND created > ?')
            .get(rule.id, now() - DELIVERY_LIFETIME)!.n,
        ),
        lastCheck: state?.last_check ?? undefined,
        lastSent: state?.last_sent ?? undefined,
        pending,
        failed,
        unknown,
        issue,
      }
    })
  }

  private state(id: string): State | undefined {
    return this.db.prepare('SELECT * FROM monitor_state WHERE id = ?').get(id) as State | undefined
  }

  private transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = body()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private sameAccount(): boolean {
    const auth = this.source.auth()
    return this.account !== undefined && auth.state === 'ready' && auth.account === this.account
  }

  private isOnline(): boolean {
    const auth = this.source.auth()
    return (
      this.account !== undefined && auth.state === 'ready' && auth.account === this.account && auth.connected
    )
  }

  private currentRule(state: State): Rule {
    if (this.halted || !this.isOnline() || this.state(state.id)?.revision !== state.revision)
      throw new Superseded()
    const rule = this.rules().find((value) => value.id === state.id)
    if (!rule || !enabled(rule) || signature(rule, this.notify) !== state.rule_key) throw new Superseded()
    return rule
  }

  private prepareRule(rule: Rule): State {
    const prior = this.state(rule.id)
    const key = signature(rule, this.notify)
    if (prior?.rule_key === key) return prior
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO monitor_state (id, rule_key, revision, scan_issue) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET rule_key = excluded.rule_key, revision = excluded.revision,
          baseline = NULL, covered = NULL, scan_head = NULL, scan_cursor = NULL, scan_after = 0,
          last_check = NULL, scan_issue = excluded.scan_issue, delivery_issue = NULL, gap = 0`,
        )
        .run(rule.id, key, randomUUID(), BASELINE)
      this.db
        .prepare("DELETE FROM monitor_delivery WHERE channel_id = ? AND status IN ('pending', 'failed', 'local')")
        .run(rule.id)
    })
    return this.state(rule.id)!
  }

  private kick(): void {
    if (!this.running || this.worker) return
    this.worker = Promise.resolve()
      .then(() => this.poll())
      .then(
        () => {
          this.persistenceIssue = false
        },
        () => {
          this.persistenceIssue = true
        },
      )
      .finally(() => {
        this.worker = undefined
      })
  }

  private async poll(): Promise<void> {
    if (!this.running || !this.isOnline()) {
      this.wasOnline = false
      return
    }
    const reconnect = !this.wasOnline
    this.wasOnline = true
    const active = this.rules().filter(enabled)
    const ids = new Set(active.map((rule) => rule.id))
    for (const row of this.db.prepare('SELECT id FROM monitor_state').all()) {
      const id = String(row.id)
      if (!ids.has(id)) this.remove(id)
    }
    // Separate discovery and delivery so a backlog does not delay checks of other channels.
    for (const rule of active) {
      if (!this.running || !this.isOnline() || this.sourceBackoff > now()) return
      const current = this.rules().find((item) => item.id === rule.id)
      if (!current || !enabled(current)) continue
      const state = this.prepareRule(current)
      if (state.baseline === null) await this.initialize(state)
      else if (state.scan_after <= now() || (reconnect && state.scan_issue === null)) await this.scan(state)
    }
    if (!this.notify) return
    for (const rule of active) {
      if (!this.running || !this.isOnline() || this.sourceBackoff > now()) return
      const state = this.state(rule.id)
      if (state && state.baseline !== null && state.telegram_after <= now()) await this.deliver(state)
    }
  }

  private async member(state: State): Promise<Channel> {
    this.currentRule(state)
    const channel = await this.source.channel(state.id)
    this.currentRule(state)
    if (channel.id !== state.id) throw new Fault('DENIED', MEMBERSHIP, 403)
    if (channel.protected) throw new Fault('PROTECTED', PROTECTED, 403)
    return channel
  }

  private initialize(state: State): Promise<void> {
    if (state.baseline !== null || state.scan_after > now()) return Promise.resolve()
    const existing = this.initializes.get(state.revision)
    if (existing) return existing
    const task = this.baseline(state).finally(() => this.initializes.delete(state.revision))
    this.initializes.set(state.revision, task)
    return task
  }

  private async baseline(state: State): Promise<void> {
    try {
      await this.member(state)
      const page = await this.source.page(state.id, '', undefined, PAGE_SIZE)
      this.currentRule(state)
      const head = page.posts.find((post) => post.channelId === state.id && messageId(post.id))?.id ?? ZERO
      if (head === ZERO && page.next) throw new Fault('PAGING', GAP)
      this.db
        .prepare(
          `UPDATE monitor_state SET baseline = ?, covered = ?, scan_after = ?,
        last_check = ?, scan_issue = NULL, telegram_after = 0 WHERE revision = ?`,
        )
        .run(head, head, now() + SCAN_INTERVAL, now(), state.revision)
    } catch (error) {
      this.recordReadError(state, error, false)
    }
  }

  private async scan(state: State): Promise<void> {
    let cursor = state.scan_cursor ?? undefined
    let head = state.scan_head
    const covered = state.covered ?? ZERO
    try {
      await this.member(state)
      for (let i = 0; i < PAGES_PER_POLL; i++) {
        this.currentRule(state)
        const page = await this.source.page(state.id, '', cursor, PAGE_SIZE)
        const rule = this.currentRule(state)
        const posts = page.posts.filter((post) => post.channelId === state.id && messageId(post.id))
        if (
          page.next &&
          (page.next === cursor ||
            (cursor && messageId(cursor) && messageId(page.next) && !later(cursor, page.next)))
        ) {
          throw new Fault('PAGING', GAP)
        }
        // Empty filtered pages can precede the first usable post.
        head = posts.reduce((latest, post) => (later(post.id, latest) ? post.id : latest), head ?? covered)
        const cutoff = posts.some((post) => !later(post.id, covered))
        const done = cutoff || !page.next
        const gap = done && !cutoff && covered !== ZERO
        this.transaction(() => {
          // Re-examine overlapping posts on the latest page to recover recent edits as well.
          for (const post of posts)
            if (later(post.id, covered) || cursor === undefined) this.consider(state, rule, post)
          this.db
            .prepare(
              `UPDATE monitor_state SET
            covered = ?, scan_head = ?, scan_cursor = ?, scan_after = ?, last_check = ?, scan_issue = ?,
            telegram_after = 0, gap = MAX(gap, ?) WHERE revision = ?`,
            )
            .run(
              done ? head : covered,
              done ? null : head,
              done ? null : (page.next ?? null),
              now() + (done ? SCAN_INTERVAL : 0),
              now(),
              done ? null : CONTINUING,
              Number(gap),
              state.revision,
            )
        })
        if (done) return
        cursor = page.next
      }
    } catch (error) {
      this.recordReadError(state, error, false)
    }
  }

  private ingest(post: Post): void {
    const state = this.state(post.channelId)
    if (!state || state.baseline === null) return
    try {
      this.consider(state, this.currentRule(state), post)
    } catch (error) {
      if (!(error instanceof Superseded)) throw error
    }
  }

  private consider(state: State, rule: Rule, post: Post): void {
    if (post.channelId !== state.id || !messageId(post.id) || !later(post.id, state.baseline ?? ZERO)) return
    if (post.protected) {
      this.db
        .prepare('UPDATE monitor_state SET delivery_issue = ? WHERE revision = ?')
        .run(PROTECTED, state.revision)
      return
    }
    if (!matches(rule, post)) return
    const time = now()
    if (!this.notify) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO monitor_delivery (channel_id, post_id, status, created) VALUES (?, ?, 'local', ?)",
        )
        .run(state.id, post.id, time)
      return
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO monitor_delivery (channel_id, post_id, delivery_id, status, created, retry_at)
      VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
      .run(state.id, post.id, randomUUID(), time, time)
  }

  private readIssue(error: unknown): { issue: string; delay: number; throttle: boolean; paging: boolean } {
    if (error instanceof Fault) {
      if (Number.isFinite(error.retryAfter) && error.retryAfter! > 0) {
        return {
          issue: THROTTLED,
          delay: Math.max(1, Math.ceil(error.retryAfter!)),
          throttle: true,
          paging: false,
        }
      }
      if (error.code === 'PROTECTED')
        return { issue: PROTECTED, delay: SCAN_INTERVAL, throttle: false, paging: false }
      if (error.status === 403 || error.status === 404)
        return { issue: MEMBERSHIP, delay: SCAN_INTERVAL, throttle: false, paging: false }
      if (error.code === 'PAGING') return { issue: GAP, delay: SCAN_INTERVAL, throttle: false, paging: true }
    }
    return { issue: READ_ERROR, delay: 10, throttle: false, paging: false }
  }

  private recordReadError(state: State, error: unknown, delivery: boolean): void {
    if (error instanceof Superseded) return
    try {
      this.currentRule(state)
    } catch (invalidated) {
      if (invalidated instanceof Superseded) return
      throw invalidated
    }
    const { issue, delay, throttle, paging } = this.readIssue(error)
    const until = now() + delay
    if (throttle) this.sourceBackoff = Math.max(this.sourceBackoff, until)
    this.db
      .prepare(
        `UPDATE monitor_state SET scan_issue = ?, scan_after = MAX(scan_after, ?),
      telegram_after = ?, gap = MAX(gap, ?) WHERE revision = ?`,
      )
      .run(issue, until, until, Number(paging), state.revision)
    if (delivery)
      this.db
        .prepare('UPDATE monitor_state SET delivery_issue = ? WHERE revision = ?')
        .run(issue, state.revision)
  }

  private async deliver(state: State): Promise<void> {
    if (!this.notify) return
    for (let i = 0; i < SENDS_PER_POLL; i++) {
      if (!this.running || !this.isOnline() || this.sourceBackoff > now()) return
      const item = this.db
        .prepare(
          `SELECT post_id, delivery_id, attempts, created FROM monitor_delivery
        WHERE channel_id = ? AND retry_at <= ? AND status IN ('pending', 'failed')
        ORDER BY retry_at, length(post_id), post_id LIMIT 1`,
        )
        .get(state.id, now()) as Delivery | undefined
      if (!item) return
      if (item.created + DELIVERY_LIFETIME <= now()) {
        this.db
          .prepare(
            "UPDATE monitor_delivery SET status = 'failed', retry_at = NULL, delivery_id = NULL WHERE delivery_id = ?",
          )
          .run(item.delivery_id)
        continue
      }
      let result: Result | null
      try {
        await this.member(state)
        const post = await this.source.get(state.id, item.post_id)
        const channel = await this.member(state)
        const rule = this.currentRule(state)
        if (
          !post ||
          post.id !== item.post_id ||
          post.channelId !== state.id ||
          post.protected ||
          !matches(rule, post)
        ) {
          this.discard(item, state, post?.protected ? PROTECTED : undefined)
          continue
        }
        result = this.format(channel, post)
        if (!result) {
          this.discard(item, state, NO_LINK)
          continue
        }
      } catch (error) {
        this.recordReadError(state, error, true)
        return
      }
      this.currentRule(state)
      const started = this.db
        .prepare(
          `UPDATE monitor_delivery SET status = 'sending', attempts = attempts + 1, retry_at = NULL
        WHERE delivery_id = ? AND status IN ('pending', 'failed')`,
        )
        .run(item.delivery_id)
      if (!started.changes) continue
      let outcome: Awaited<ReturnType<Notify>>
      try {
        outcome = await this.notify([result], item.delivery_id)
      } catch {
        outcome = 'unknown'
      }
      if (outcome !== 'failed' && outcome !== 'delivered') outcome = 'unknown'
      const attempt = item.attempts + 1
      const retry =
        outcome === 'failed' && attempt < MAX_ATTEMPTS
          ? Math.min(item.created + DELIVERY_LIFETIME, now() + Math.min(3600, 15 * 2 ** (attempt - 1)))
          : null
      this.transaction(() => {
        const saved = this.db
          .prepare(
            `UPDATE monitor_delivery SET status = ?, retry_at = ?, delivery_id = ?
          WHERE delivery_id = ? AND status = 'sending'`,
          )
          .run(outcome, retry, retry === null ? null : item.delivery_id, item.delivery_id)
        if (!saved.changes) return
        const issue = outcome === 'unknown' ? UNCONFIRMED : SEND_ERROR
        if (outcome === 'delivered') {
          this.db
            .prepare('UPDATE monitor_state SET last_sent = ?, delivery_issue = NULL WHERE id = ?')
            .run(now(), state.id)
        } else {
          this.db.prepare('UPDATE monitor_state SET delivery_issue = ? WHERE id = ?').run(issue, state.id)
        }
      })
    }
  }

  private discard(item: Delivery, state: State, issue?: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM monitor_delivery WHERE delivery_id = ?').run(item.delivery_id)
      this.db
        .prepare('UPDATE monitor_state SET delivery_issue = ? WHERE revision = ?')
        .run(issue ?? null, state.revision)
    })
  }
}
