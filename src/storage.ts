import { randomUUID } from 'node:crypto'
import { constants as flags, type BigIntStats } from 'node:fs'
import { link, mkdir, open, unlink, type FileHandle } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { Fault } from './types.js'

const unsafeSegment = /[^\p{L}\p{M}\p{N}_.-]/u
const maxNameBytes = 180
const maxFolderBytes = 768
const code = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code

function truncate(value: string, bytes: number) {
  let result = ''
  for (const point of value) {
    bytes -= Buffer.byteLength(point)
    if (bytes < 0) break
    result += point
  }
  return result
}

// Telegram names are display data. Keep paths safe to pass to Hermes as a MEDIA reference.
export function safeName(name: string): string {
  const clean = (name.split(/[\\/]/).at(-1) ?? '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '_')
    .replace(/^\.+|\.+$/g, '')
  const ext = extname(clean)
  if (Buffer.byteLength(clean) <= maxNameBytes) return clean || 'attachment'
  if (!ext || Buffer.byteLength(ext) > 24) return truncate(clean, maxNameBytes).replace(/\.+$/g, '') || 'attachment'
  return truncate(clean.slice(0, -ext.length), maxNameBytes - Buffer.byteLength(ext)) + ext
}

export function relativeFolder(folder: string): string {
  const path = folder.normalize('NFC')
  if (path === '') return path
  const segments = path.split('/')
  if (
    Buffer.byteLength(path) > maxFolderBytes || segments.length > 12 ||
    segments.some((s) => !s || unsafeSegment.test(s) || s.startsWith('.') || s.endsWith('.') || Buffer.byteLength(s) > maxNameBytes)
  ) throw new Fault('DOWNLOAD_FOLDER', '保存位置只能填下载目录内的相对路径，目录名可用文字、数字、点、下划线和连字符')
  return path
}

const entry = (dir: FileHandle, name: string) => '/proc/self/fd/' + dir.fd + '/' + name
const close = (file?: FileHandle) => file?.close().catch(() => {})
const directoryFlags = flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW
const readFlags = flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK
const savedIdentity = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')

async function directory(root: string, parts: string[], create: boolean): Promise<FileHandle> {
  const base = resolve(root).split('/').filter(Boolean)
  let dir = await open('/', directoryFlags)
  try {
    for (const [i, name] of [...base, ...parts].entries()) {
      const path = entry(dir, name)
      if (create && i >= base.length) {
        try {
          await mkdir(path, { mode: 0o700 })
        } catch (e) {
          if (code(e) !== 'EEXIST') throw e
        }
      }
      const next = await open(path, directoryFlags)
      const previous = dir
      dir = next
      await previous.close()
    }
    return dir
  } catch (e) {
    await close(dir)
    throw e
  }
}

export async function saveFile(options: {
  root: string
  folder: string
  name: string
  sourceRoot: string
  source: string
  size: number
  signal: AbortSignal
  verify: () => Promise<void>
  onIdentity?: (identity: string) => void
}): Promise<string> {
  const { root, sourceRoot, source, size, signal, verify } = options
  const folder = relativeFolder(options.folder)
  const parts = folder ? folder.split('/') : []
  const name = safeName(options.name)
  const path = relative(resolve(sourceRoot), source)
  if (
    !isAbsolute(source) || source !== resolve(source) || source.includes('\0') ||
    !path || path === '..' || path.startsWith('../') || isAbsolute(path) ||
    !Number.isSafeInteger(size) || size < 0
  ) throw new Fault('DOWNLOAD_SOURCE', '下载源位置或文件大小无效', 502)

  let sourceDir: FileHandle | undefined
  let targetDir: FileHandle | undefined
  let input: FileHandle | undefined
  let output: FileHandle | undefined
  let tmp: string | undefined
  const checkCancel = () => {
    if (signal.aborted) throw new Fault('DOWNLOAD_CANCELLED', '下载已取消', 409)
  }
  try {
    checkCancel()
    const sourceParts = path.split('/')
    const sourceName = sourceParts.pop()!
    sourceDir = await directory(sourceRoot, sourceParts, false)
    // O_NONBLOCK also avoids hanging on a FIFO in a corrupt cache.
    input = await open(entry(sourceDir, sourceName), readFlags)
    const original = await input.stat({ bigint: true })
    if (!original.isFile() || original.size !== BigInt(size))
      throw new Fault('DOWNLOAD_SOURCE', 'Telegram 文件尚未完整下载', 502)

    targetDir = await directory(root, parts, true)
    checkCancel()
    const staging = entry(targetDir, '.hermes-' + randomUUID() + '.part')
    output = await open(staging, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600)
    tmp = staging
    const buffer = Buffer.alloc(256 * 1024)
    let bytes = 0
    for (;;) {
      checkCancel()
      // Read up to one extra byte to detect growth without copying data past the size limit.
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - bytes + 1), bytes)
      if (bytesRead === 0) break
      if (bytes + bytesRead > size) throw new Fault('DOWNLOAD_SOURCE', '下载源文件大小已变化', 502)
      for (let offset = 0; offset < bytesRead;) {
        checkCancel()
        const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, bytes + offset)
        if (!bytesWritten) throw new Fault('DOWNLOAD_STORAGE', '文件写入未完成', 500)
        offset += bytesWritten
      }
      bytes += bytesRead
    }
    const verified = await input.stat({ bigint: true })
    if (bytes !== size || original.size !== verified.size || original.ctimeNs !== verified.ctimeNs || original.mtimeNs !== verified.mtimeNs)
      throw new Fault('DOWNLOAD_SOURCE', '下载源文件在保存期间发生变化', 502)
    // Some NAS filesystems add owner execute on create even for mode 0600.
    await output.chmod(0o600)
    if (((await output.stat()).mode & 0o777) !== 0o600)
      throw new Fault('DOWNLOAD_STORAGE', '下载目录无法应用私有文件权限', 500)
    await output.sync()
    checkCancel()
    await verify()
    checkCancel()
    // Detect an external rename of the target directory during a long transfer.
    const currentDir = await directory(root, parts, false)
    try {
      const [current, originalDir] = await Promise.all([currentDir.stat({ bigint: true }), targetDir.stat({ bigint: true })])
      if (current.ino !== originalDir.ino || current.dev !== originalDir.dev)
        throw new Fault('DOWNLOAD_FOLDER', '保存目录已变化，请重试', 409)
    } finally {
      await close(currentDir)
    }

    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length)
    for (let n = 0; n < 1000; n++) {
      checkCancel()
      const candidate = n ? stem + '-' + n + ext : name
      try {
        // A hard link in the same directory publishes the complete file without replacing existing data.
        await link(tmp, entry(targetDir, candidate))
      } catch (e) {
        if (code(e) !== 'EEXIST') throw e
        continue
      }
      await unlink(tmp)
      tmp = undefined
      // Publishing and removing the temporary hard link change ctime. Capture identity after both.
      if (options.onIdentity) options.onIdentity(savedIdentity(await output.stat({ bigint: true })))
      return folder ? folder + '/' + candidate : candidate
    }
    throw new Fault('DOWNLOAD_CONFLICT', '同名文件过多，请选择其他保存目录', 409)
  } catch (e) {
    if (e instanceof Fault) throw e
    checkCancel()
    if (code(e) === 'ENOSPC' || code(e) === 'EDQUOT')
      throw new Fault('DOWNLOAD_SPACE', '保存空间不足，请清理下载目录', 507)
    throw new Fault('DOWNLOAD_STORAGE', '无法保存文件，请检查下载目录权限或路径', 500)
  } finally {
    await close(output)
    if (tmp) await unlink(tmp).catch(() => {})
    await close(input)
    await close(targetDir)
    await close(sourceDir)
  }
}

export async function openSavedFile(root: string, relativePath: string, identity: string): Promise<FileHandle> {
  let dir: FileHandle | undefined
  let handle: FileHandle | undefined
  const unavailable = () => new Fault('DOWNLOAD_FILE', '下载文件已移动、修改或不可读取', 404)
  try {
    const parts = relativePath.split('/')
    const name = parts.pop() ?? ''
    const folder = parts.join('/')
    if (
      relativePath.startsWith('/') || !name || unsafeSegment.test(name) || name.startsWith('.') || name.endsWith('.') ||
      Buffer.byteLength(name) > maxNameBytes + 4 || relativeFolder(folder) !== folder
    ) throw unavailable()
    dir = await directory(root, parts, false)
    handle = await open(entry(dir, name), readFlags)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || savedIdentity(info) !== identity) throw unavailable()
    return handle
  } catch {
    await close(handle)
    throw unavailable()
  } finally {
    await close(dir)
  }
}
