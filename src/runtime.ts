import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { Account } from './service.js'
import { Fault, type Source, type Notify, type Auth } from './types.js'

export const credentials = z.strictObject({
  apiId: z.number().int().positive().max(2147483647),
  apiHash: z.string().regex(/^[a-fA-F0-9]{32}$/),
})
type Config = z.infer<typeof credentials>
type Factory = (options: Config & { directory: string; key: string }) => Source
export class Runtime {
  private source?: Source
  private active?: Account
  private readonly path: string
  private readonly enc: Buffer
  private readonly tdKey: string
  private busy = false
  private readonly timer: NodeJS.Timeout
  private failure = false
  constructor(
    private dir: string,
    master: Buffer,
    private factory: Factory,
    readonly notify?: Notify,
    readonly demo = false,
  ) {
    if (master.length !== 32) throw Error('Invalid master key')
    this.enc = Buffer.from(hkdfSync('sha256', master, '', 'api-key', 32))
    this.tdKey = Buffer.from(hkdfSync('sha256', master, '', 'td-db', 32)).toString('hex')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.path = join(dir, 'application.enc')
    this.open()
    this.timer = setInterval(() => {
      void this.sync()
    }, 1500)
    this.timer.unref()
  }
  private open() {
    this.failure = false
    const directory = join(this.dir, 'tdlib')
    if (this.demo) {
      this.source = this.factory({ apiId: 0, apiHash: '', directory, key: '' })
      return
    }
    if (!existsSync(this.path)) return
    try {
      const file = readFileSync(this.path)
      const decoder = createDecipheriv('aes-256-gcm', this.enc, file.subarray(0, 12))
      decoder.setAuthTag(file.subarray(12, 28))
      const data = Buffer.concat([decoder.update(file.subarray(28)), decoder.final()])
      this.source = this.factory({
        ...credentials.parse(JSON.parse(data.toString())),
        directory,
        key: this.tdKey,
      })
    } catch {
      this.failure = true
    }
  }
  auth(): Auth {
    if (this.failure)
      return { state: 'error', connected: false, error: '会话初始化失败，请核对数据目录、密钥和应用凭据。' }
    return this.source?.auth() ?? { state: 'setup', connected: false }
  }
  async setup(value: unknown) {
    const config = credentials.parse(value)
    if (this.demo || !['setup', 'error'].includes(this.auth().state))
      throw new Fault('CONFIGURED', '账号已初始化', 409)
    await this.restart(config)
  }
  async restart(config?: Config) {
    if (this.busy || this.demo || this.source?.auth().state === 'ready')
      throw new Fault('BUSY', '当前无法重新初始化', 409)
    // TDLib can persist pending password challenges. Reopening the DB alone
    // would restore the old challenge instead of requesting another QR.
    if (!config && this.auth().state === 'password' && this.source?.newQr) return this.source.newQr()
    this.busy = true
    try {
      await this.dispose()
      if (config) {
        const iv = randomBytes(12),
          enc = createCipheriv('aes-256-gcm', this.enc, iv)
        const content = Buffer.concat([enc.update(JSON.stringify(config)), enc.final()])
        writeFileSync(this.path + '.new', Buffer.concat([iv, enc.getAuthTag(), content]), { mode: 0o600 })
        renameSync(this.path + '.new', this.path)
      }
      this.open()
    } finally {
      this.busy = false
    }
  }
  async password(password: string) {
    if (!this.source || this.auth().state !== 'password') throw new Fault('STATE', '当前不需要两步验证')
    await this.source.password(password)
  }
  async sync() {
    if (this.busy || !this.source) return
    this.busy = true
    try {
      const { state, account } = this.source.auth()
      if (this.active && (state !== 'ready' || account !== this.active.account)) {
        const old = this.active
        this.active = undefined
        await old.close()
      }
      if (!this.active && state === 'ready' && account) {
        const a = new Account(this.dir, this.source, account, this.notify)
        if (this.demo && !a.rules().length && !existsSync(join(this.dir, 'initialized'))) {
          for (const id of ['1', '2', '3'])
            await a.save({ id, mode: 'off', alias: '', keywords: [], allowModel: true, allowFullText: true })
          writeFileSync(join(this.dir, 'initialized'), 'ok')
        }
        this.active = a
      }
    } catch {
      this.failure = true
    } finally {
      this.busy = false
    }
  }
  current() {
    const auth = this.auth()
    if (!this.active || auth.state !== 'ready' || this.active.account !== auth.account)
      throw new Fault('LOGIN', '请先在管理页完成扫码登录', 409)
    return this.active
  }
  private async dispose() {
    await this.active?.close()
    this.active = undefined
    await this.source?.close()
    this.source = undefined
  }
  async close() {
    clearInterval(this.timer)
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 50))
    await this.dispose()
  }
}
