import { randomUUID } from 'node:crypto'
import { statfs } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import { type FileRef, formatResult, type Search } from './search.js'
import { openSavedFile, relativeFolder, saveFile } from './storage.js'
import { Fault, type Source } from './types.js'

const wait = z.number().int().min(0).max(20).default(8)
export const downloadSchema = z.strictObject({
  file_ref: z.string().uuid(),
  folder: z.string().max(768).default('').describe('下载根目录内的相对子目录，如 软件/AGI。省略保存在根目录。'),
  wait_seconds: wait,
})
export const idSchema = z.strictObject({ download_id: z.string().uuid() })
export const statusSchema = idSchema.extend({ wait_seconds: wait })
const retention = 60 * 60 * 1000
const maxSize = 4 * 1024 ** 3

type Job = {
  id: string
  ref: FileRef
  folder: string
  ctrl: AbortController
  bytes: number
  status: 'downloading' | 'completed' | 'failed' | 'cancelled'
  done?: Promise<void>
  expires: number
  path?: string
  identity?: string
  error?: Fault
}

// One transfer per account. The HTTP transport is stateless, jobs live across requests.
export class Downloads {
  private jobs = new Map<string, Job>()
  private active?: Job
  private closed = false
  constructor(
    private source: Source, private account: string, private search: Search,
    private root: string, private sourceRoot: string,
  ) {}
  private check() {
    const auth = this.source.auth()
    if (this.closed || auth.state !== 'ready' || auth.account !== this.account)
      throw new Fault('LOGIN', '登录账号已变化', 409)
  }
  private async verify(ref: FileRef) {
    this.check()
    if (ref.account !== this.account || !this.source.auth().connected)
      throw new Fault('OFFLINE', '请在 Telegram 恢复连接后重试', 409)
    const post = await this.source.get(ref.channel, ref.id)
    const channel = await this.source.channel(ref.channel)
    this.check()
    if (!post || post.id !== ref.id || channel.id !== ref.channel || !formatResult(channel, post) ||
        !this.source.auth().connected || !post.file)
      throw new Fault('FILE_DENIED', '帖子不可用、受保护或不允许下载', 403)
    const file = post.file
    if (file.uniqueId !== ref.file.uniqueId || file.size !== ref.file.size || file.name !== ref.file.name ||
        file.kind !== ref.file.kind)
      throw new Fault('FILE_CHANGED', '附件已变化，请重新搜索文件', 409)
    return file
  }
  private async transfer(job: Job) {
    const { signal } = job.ctrl
    let timeout = false
    const timer = setTimeout(() => { timeout = true; job.ctrl.abort() }, 2 * 60 * 60 * 1000).unref()
    try {
      const file = await this.verify(job.ref)
      const [dest, cache] = await Promise.all([statfs(this.root), statfs(dirname(dirname(this.sourceRoot)))])
      if (Math.min(dest.bavail * dest.bsize, cache.bavail * cache.bsize) < file.size * 2 + 64 * 1024 ** 2)
        throw new Fault('DOWNLOAD_SPACE', '下载及暂存空间不足', 507)
      signal.throwIfAborted()
      try {
        const source = await this.source.download!(file, signal, (n) => { job.bytes = n })
        job.path = await saveFile({
          source, sourceRoot: this.sourceRoot, root: this.root, folder: job.folder,
          name: file.name, size: file.size, signal,
          verify: async () => { await this.verify(job.ref) },
          onIdentity: (identity) => { job.identity = identity },
        })
        job.bytes = file.size
        job.status = 'completed'
      } finally {
        await this.source.release?.(file).catch(() => {})
      }
    } catch (err) {
      if (signal.aborted && !timeout) job.status = 'cancelled'
      else {
        job.status = 'failed'
        job.error = timeout ? new Fault('TIMEOUT', '下载超时，请重新搜索并下载', 504)
          : err instanceof Fault ? err : new Fault('DOWNLOAD_FAILED', '下载未完成，请检查连接和目录权限', 502)
      }
    } finally {
      clearTimeout(timer)
      job.expires = Date.now() + retention
      this.active = undefined
    }
  }
  private find(id: string) {
    this.check()
    const job = this.jobs.get(id)
    if (!job || job.expires <= Date.now()) throw new Fault('DOWNLOAD_ID', '任务不存在或已过期', 404)
    return job
  }
  async start(input: z.output<typeof downloadSchema>) {
    this.check()
    const folder = relativeFolder(input.folder)
    const ref = this.search.fileRef(input.file_ref)
    if (!this.source.download) throw new Fault('DISABLED', '当前服务不支持文件下载', 409)
    if (!Number.isSafeInteger(ref.file.size) || ref.file.size <= 0 || ref.file.size > maxSize)
      throw new Fault('FILE_SIZE', '仅支持大小明确且不超过 4 GiB 的文件', 413)
    if (this.active) {
      if (this.active.ref === ref && this.active.folder === folder) return this.status(this.active.id, input.wait_seconds)
      throw new Fault('DOWNLOAD_BUSY', '已有下载在进行，请稍后重试', 409, 8)
    }
    for (const [id, j] of this.jobs) if (j.expires <= Date.now()) this.jobs.delete(id)
    if (this.jobs.size >= 200) this.jobs.delete(this.jobs.keys().next().value!)
    const job: Job = {
      id: randomUUID(), ref, folder, ctrl: new AbortController(), status: 'downloading', bytes: 0, expires: Infinity,
    }
    this.jobs.set(job.id, job)
    this.active = job
    job.done = this.transfer(job)
    return this.status(job.id, input.wait_seconds)
  }
  async status(id: string, seconds: number) {
    const job = this.find(id)
    if (seconds > 0 && job.status === 'downloading') {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([job.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, seconds * 1000) })])
      } finally { clearTimeout(timer) }
    }
    this.check()
    const { status, bytes, path, error } = job
    return {
      download_id: id, status, downloaded_bytes: bytes, size: job.ref.file.size,
      ...(path && status === 'completed' ? { path: 'downloads/' + path } : {}),
      ...(status === 'downloading' ? { next: '使用 download_status 等待完成，勿重复启动。' } : {}),
      ...(error ? { code: error.code, error: error.message, retryAfter: error.retryAfter } : {}),
    }
  }
  async cancel(id: string) {
    const job = this.find(id)
    if (job.status === 'downloading') job.ctrl.abort()
    return this.status(id, 5)
  }
  async open(id: string) {
    const job = this.find(id)
    if (job.status !== 'completed' || !job.path || !job.identity)
      throw new Fault('NOT_READY', '文件尚未就绪', 409)
    await this.verify(job.ref)
    const handle = await openSavedFile(this.root, job.path, job.identity)
    try {
      this.find(id)
      return { name: basename(job.path), size: job.ref.file.size, stream: handle.createReadStream() }
    } catch (e) {
      await handle.close()
      throw e
    }
  }
  async close() {
    this.closed = true
    this.active?.ctrl.abort()
    await this.active?.done
    this.jobs.clear()
  }
}
