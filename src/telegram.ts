import * as tdl from 'tdl'
import { getTdjson } from 'prebuilt-tdlib'
import { Fault, type Attachment, type Auth, type Channel, type Post, type Source } from './types.js'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

type Packet = { _: string; [key: string]: any }
interface Client {
  invoke(q: Packet): Promise<Packet>
  on(event: string, fn: (v: Packet) => void): unknown
  close(): Promise<void>
}
let configured = false
export function createTelegram(opts: {
  apiId: number
  apiHash: string
  directory: string
  key: string
}): Source {
  if (!configured) {
    tdl.configure({ tdjson: getTdjson(), verbosityLevel: 0 })
    configured = true
  }
  const client = tdl.createClient({
    apiId: opts.apiId,
    apiHash: opts.apiHash,
    databaseDirectory: opts.directory,
    filesDirectory: join(opts.directory, 'files'),
    databaseEncryptionKey: Buffer.from(opts.key, 'hex').toString('base64'),
    tdlibParameters: {
      device_model: 'Hermes Channel Reader',
      application_version: '0.4.0',
      system_language_code: 'zh',
      use_message_database: false,
      use_chat_info_database: false,
      use_file_database: false,
      use_secret_chats: false,
    },
  })
  return adapter(client as unknown as Client)
}

function attachment(m: Packet): Attachment | undefined {
  const content = m.content
  if (m.can_be_saved !== true || m.self_destruct_type || content?.is_secret) return
  let kind: Attachment['kind']
  let media: any, f: any, extension: string
  switch (content?._) {
    case 'messageDocument': kind = 'document'; media = content.document; f = media?.document; extension = 'bin'; break
    case 'messageAudio': kind = 'audio'; media = content.audio; f = media?.audio; extension = 'mp3'; break
    case 'messageAnimation': kind = 'animation'; media = content.animation; f = media?.animation; extension = media?.mime_type === 'image/gif' ? 'gif' : 'mp4'; break
    case 'messagePhoto': {
      kind = 'photo'; extension = 'jpg'
      const sizes = content.photo?.sizes
      if (!Array.isArray(sizes)) return
      const size = sizes.reduce((best, s) => !best || s.width * s.height > best.width * best.height ? s : best, undefined)
      f = size?.photo
      break
    }
    case 'messageVideo': kind = 'video'; media = content.video; f = media?.video; extension = 'mp4'; break
    case 'messageVideoNote': kind = 'video_note'; f = content.video_note?.video; extension = 'mp4'; break
    case 'messageVoiceNote':
      kind = 'voice'; media = content.voice_note; f = media?.voice
      extension = media?.mime_type === 'audio/mpeg' ? 'mp3' : media?.mime_type === 'audio/mp4' ? 'm4a' : 'ogg'
      break
    default: return
  }
  // An approximate size cannot be used for disk limits or complete-file checks.
  // Do not accept a URL presented as a TDLib file or trigger external retrieval.
  if (
    f?._ !== 'file' || !Number.isSafeInteger(f.id) || f.id <= 0 || !Number.isSafeInteger(f.size) || f.size <= 0 ||
    typeof f.remote?.unique_id !== 'string' || !f.remote.unique_id || /^https?:/i.test(f.remote?.id ?? '') ||
    (f.local?.can_be_downloaded !== true && f.local?.is_downloading_completed !== true)
  ) return
  const original = typeof media?.file_name === 'string'
    ? media.file_name.split(/[/\\]/).at(-1)?.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '').trim()
    : undefined
  const name = original && original !== '.' && original !== '..' ? original : [kind, m.id].join('-') + '.' + extension
  return { kind, name, size: f.size, fileId: f.id, uniqueId: f.remote.unique_id }
}

export function adapter(client: Client): Source {
  let auth: Auth = { state: 'starting', connected: false },
    closed = false,
    floodUntil = 0,
    epoch = 0
  const handlers = new Set<(p: Post) => void>()
  const chats = new Set<string>()
  const downloads = new Map<number, { update: (f: Packet) => void; stop: (error: Fault) => void }>()
  const leases = new Map<number, { epoch: number; uniqueId: string }>()
  // With the optional TDLib chat cache off, a restarted service must load channel
  // metadata even when nobody has opened the management page yet.
  let loading: Promise<void> | undefined
  function loadLists() {
    if (!loading)
      loading = (async () => {
        for (const list of ['chatListMain', 'chatListArchive']) {
          for (let i = 0; i < 150; i++) {
            try {
              await readMetadata({ _: 'loadChats', chat_list: { _: list }, limit: 100 })
            } catch (e) {
              if (e instanceof Fault && e.status === 404) break
              throw e
            }
          }
        }
      })().finally(() => {
        loading = undefined
      })
    return loading
  }
  let watching = new Set<string>()
  const fail = (message: string) => {
    if (!closed) auth = { state: 'error', connected: false, error: message }
    for (const task of downloads.values()) task.stop(new Fault('STATE', 'Telegram 登录状态已变化', 409))
  }
  async function invoke(args: Packet, timeout: number) {
    if (!timeout) return client.invoke(args)
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        client.invoke(args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Fault('TIMEOUT', 'Telegram 连接超时', 504)), timeout)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  async function call(args: Packet, timeout = 12000) {
    if (closed) throw new Fault('CLOSED', '会话已关闭', 409)
    if (floodUntil > Date.now())
      throw new Fault('RATE_LIMIT', '请稍后再试', 429, Math.ceil((floodUntil - Date.now()) / 1000))
    try {
      return await invoke(args, timeout)
    } catch (e) {
      if (e instanceof Fault) throw e
      const err = e as { code?: number; message?: string }
      if (err?.code === 429) {
        const delay = Number(err.message?.match(/(?:retry after |FLOOD_WAIT_)([0-9]+)/i)?.[1] ?? 60)
        floodUntil = Date.now() + delay * 1000
        throw new Fault('RATE_LIMIT', 'Telegram 限流', 429, delay)
      }
      if (err?.code === 404) throw new Fault('MISSING', '内容不可用', 404)
      // A stale entry in updateNewChat can outlive its local metadata. Only these
      // specific 400 responses identify a missing item, not a failed list request.
      if (err?.code === 400) {
        if (args._ === 'getChat' && ['Chat not found', 'Chat is not accessible'].includes(err.message ?? ''))
          throw new Fault('MISSING', '频道不可访问', 404)
        if (args._ === 'getSupergroup' && err.message === 'Supergroup not found')
          throw new Fault('MISSING', '频道不可访问', 404)
      }
      if (err?.code === 500 || err?.code === 502 || err?.code === 503)
        throw new Fault('TEMPORARY', 'Telegram 暂时无法读取数据，请稍后重试', 502)
      throw new Fault('TELEGRAM', 'Telegram 请求未完成，请检查账号、权限及网络', 502)
    }
  }
  async function readMetadata(args: Packet) {
    const version = epoch
    try {
      return await call(args)
    } catch (e) {
      if (!(e instanceof Fault && (e.code === 'TEMPORARY' || e.code === 'TIMEOUT'))) throw e
      await delay(750)
      if (closed || version !== epoch) throw new Fault('STATE', '账号状态已变化', 409)
      return call(args)
    }
  }
  async function authorization(s: Packet, version: number) {
    switch (s._) {
      case 'authorizationStateWaitTdlibParameters':
        return
      case 'authorizationStateWaitPhoneNumber':
        auth = { state: 'starting', connected: auth.connected }
        await call({ _: 'requestQrCodeAuthentication', other_user_ids: [] })
        break
      case 'authorizationStateWaitOtherDeviceConfirmation':
        auth = { state: 'qr', connected: auth.connected, qr: s.link }
        break
      case 'authorizationStateWaitPassword':
        auth = { state: 'password', connected: auth.connected }
        break
      case 'authorizationStateReady': {
        // my_id is local to the authorized TDLib session. With the optional user
        // cache disabled, getMe may need a slow network fetch during a cold start.
        auth = { state: 'starting', connected: auth.connected }
        const option = await readMetadata({ _: 'getOption', name: 'my_id' })
        if (closed || epoch !== version) return
        const id = option._ === 'optionValueInteger' && /^[1-9][0-9]*$/.test(option.value)
          ? option.value
          : (await call({ _: 'getMe' }, 45000)).id
        if (!/^[1-9][0-9]*$/.test(String(id))) throw new Fault('ACCOUNT', '暂时无法读取账号')
        if (epoch === version) auth = { state: 'ready', connected: auth.connected, account: String(id) }
        break
      }
      default:
        fail('登录已结束或需要其他验证，请重新扫码。')
    }
  }
  const chatId = (s: string) => {
    if (!/^-?[0-9]+$/.test(s) || !Number.isSafeInteger(Number(s)) || auth.state !== 'ready')
      throw new Fault('DENIED', '无权读取', 403)
    return Number(s)
  }
  async function channel(id: string): Promise<Channel> {
    if (!chats.has(id) && auth.state === 'ready') await loadLists()
    const c = await readMetadata({ _: 'getChat', chat_id: chatId(id) })
    if (String(c.id) !== id || c.type?._ !== 'chatTypeSupergroup' || c.type.is_channel !== true)
      throw new Fault('DENIED', '仅支持频道', 403)
    const sg = await readMetadata({ _: 'getSupergroup', supergroup_id: c.type.supergroup_id })
    const status = sg.status
    if (
      !sg.is_channel ||
      !(
        ['chatMemberStatusAdministrator', 'chatMemberStatusMember'].includes(status?._) ||
        (['chatMemberStatusCreator', 'chatMemberStatusRestricted'].includes(status?._) && status.is_member)
      )
    )
      throw new Fault('DENIED', '已离开频道', 403)
    chats.add(id)
    const username = sg.usernames?.active_usernames?.[0]
    return { id, title: c.title, username, protected: c.has_protected_content === true }
  }
  async function post(c: Channel, m: Packet, file = attachment(m)): Promise<Post> {
    if (String(m.chat_id) !== c.id || !m.is_channel_post) throw new Fault('DENIED', '非频道帖子', 403)
    const out: Post = { channelId: c.id, id: String(m.id), time: m.date, protected: true, text: '' }
    if (c.protected || m.self_destruct_type) return out
    const ref = { chat_id: m.chat_id, message_id: m.id }
    const props = await call({ _: 'getMessageProperties', ...ref })
    if (!props.can_be_copied || !props.can_be_forwarded || !props.can_get_link) return out
    const link = await call({ _: 'getMessageLink', ...ref })
    return {
      ...out,
      protected: false,
      text: m.content?.text?.text ?? m.content?.caption?.text ?? '',
      link: link.link,
      ...(file && props.can_be_saved === true ? { file } : {}),
    }
  }
  async function get(id: string, mid: string) {
    const c = await channel(id)
    try {
      return await post(c, await call({ _: 'getMessage', chat_id: chatId(id), message_id: Number(mid) }))
    } catch (e) {
      if (e instanceof Fault && e.status === 404) return null
      throw e
    }
  }
  const fileIdentity = (f: Packet, expected: Attachment) =>
    f._ === 'file' && f.id === expected.fileId && f.remote?.unique_id === expected.uniqueId &&
      !/^https?:/i.test(f.remote?.id ?? '')
  const changed = () => new Fault('FILE_CHANGED', 'Telegram 文件或大小已变化，请重新查询', 409)
  async function download(file: Attachment, signal: AbortSignal, progress: (bytes: number) => void) {
    if (signal.aborted) throw new Fault('CANCELLED', '下载已取消', 409)
    if (auth.state !== 'ready' || !auth.connected || closed) throw new Fault('OFFLINE', 'Telegram 未连接', 409)
    if (downloads.has(file.fileId) || leases.has(file.fileId)) throw new Fault('BUSY', '该文件正在处理', 409)
    const version = epoch
    let lastBytes = -1
    let rejectStop!: (e: Fault) => void
    let running = false
    const stopped = new Promise<never>((_, reject) => { rejectStop = reject })
    const onAbort = () => rejectStop(new Fault('CANCELLED', '下载已取消', 409))
    const report = (value: unknown) => {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > lastBytes) {
        if (value > file.size) throw changed()
        lastBytes = value
        progress(value)
      }
    }
    downloads.set(file.fileId, {
      stop: rejectStop,
      update(f) {
        if (!running || !fileIdentity(f, file)) return
        try {
          // Download offsets are zero for these transfers. Ignore updates from
          // unrelated partial reads until TDLib reports the full-file offset.
          if (f.local?.download_offset === 0) report(f.local.downloaded_size)
        } catch (e) {
          rejectStop(e instanceof Fault ? e : changed())
        }
      },
    })
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const current = await Promise.race([call({ _: 'getFile', file_id: file.fileId }), stopped])
      if (!fileIdentity(current, file) || current.size !== file.size) throw changed()
      if (current.local?.can_be_downloaded !== true && current.local?.is_downloading_completed !== true)
        throw new Fault('FILE_UNAVAILABLE', 'Telegram 文件已不可下载', 404)
      if (signal.aborted) throw new Fault('CANCELLED', '下载已取消', 409)
      if (closed || version !== epoch || auth.state !== 'ready') throw new Fault('STATE', 'Telegram 登录状态已变化', 409)
      leases.set(file.fileId, { epoch: version, uniqueId: file.uniqueId })
      running = true
      const f = await Promise.race([
        call({ _: 'downloadFile', file_id: file.fileId, priority: 16, offset: 0, limit: 0, synchronous: true }, 0),
        stopped,
      ])
      if (signal.aborted) throw new Fault('CANCELLED', '下载已取消', 409)
      if (closed || version !== epoch || auth.state !== 'ready') throw new Fault('STATE', 'Telegram 登录状态已变化', 409)
      if (!fileIdentity(f, file) || f.size !== file.size) throw changed()
      if (f.local?.is_downloading_completed !== true || typeof f.local.path !== 'string' || !isAbsolute(f.local.path))
        throw new Fault('FILE_UNAVAILABLE', 'Telegram 未返回完整文件', 404)
      report(file.size)
      return f.local.path
    } catch (e) {
      if (running && !closed) {
        // Local TDLib control requests must still work when a remote read has
        // triggered flood protection. Wait for cancellation before cache cleanup.
        await invoke({ _: 'cancelDownloadFile', file_id: file.fileId, only_if_pending: false }, 3000).catch(() => {})
      }
      throw e
    } finally {
      signal.removeEventListener('abort', onAbort)
      downloads.delete(file.fileId)
    }
  }
  async function release(file: Attachment) {
    const lease = leases.get(file.fileId)
    if (!lease || lease.uniqueId !== file.uniqueId || downloads.has(file.fileId)) return
    try {
      if (lease.epoch !== epoch || closed || auth.state !== 'ready') return
      const current = await invoke({ _: 'getFile', file_id: file.fileId }, 3000)
      if (lease.epoch === epoch && !closed && auth.state === 'ready' &&
          fileIdentity(current, file) && current.local?.can_be_deleted === true)
        await invoke({ _: 'deleteFile', file_id: file.fileId }, 3000)
    } finally {
      if (leases.get(file.fileId) === lease) leases.delete(file.fileId)
    }
  }
  client.on('error', () => fail('初始化失败，请核对应用凭据及网络。'))
  client.on('update', (u) => {
    if (closed) return
    if (u._ === 'updateAuthorizationState') {
      const version = ++epoch
      for (const task of downloads.values()) task.stop(new Fault('STATE', 'Telegram 登录状态已变化', 409))
      leases.clear()
      void authorization(u.authorization_state, version).catch(() => {
        if (version !== epoch) return
        fail(u.authorization_state._ === 'authorizationStateReady'
          ? 'Telegram 已授权，但暂时无法读取账号。请重新连接。'
          : '无法完成登录，请核对应用凭据及网络。')
      })
    }
    if (u._ === 'updateFile' && u.file) downloads.get(u.file.id)?.update(u.file)
    if (u._ === 'updateConnectionState') auth.connected = u.state?._ === 'connectionStateReady'
    if (u._ === 'updateNewChat' && u.chat?.type?.is_channel) chats.add(String(u.chat.id))
    if (!handlers.size || auth.state !== 'ready') return
    if (!['updateNewMessage', 'updateMessageContent', 'updateMessageEdited'].includes(u._)) return
    const id = String(u.message?.chat_id ?? u.chat_id)
    if (!watching.has(id) || u.message?.is_channel_post === false) return
    void get(id, String(u.message?.id ?? u.message_id))
      .then((p) => {
        if (p) for (const fn of handlers) fn(p)
      })
      .catch(() => {})
  })
  return {
    auth: () => ({ ...auth }),
    channel,
    get,
    download,
    release,
    async newQr() {
      if (auth.state !== 'password') throw new Fault('STATE', '登录状态已变化，请刷新管理页')
      await call({ _: 'requestQrCodeAuthentication', other_user_ids: [] })
    },
    async password(value) {
      if (auth.state !== 'password') throw new Fault('STATE', '当前不需要密码')
      try {
        await call({ _: 'checkAuthenticationPassword', password: value })
      } catch (e) {
        if (e instanceof Fault && e.retryAfter) throw e
        throw new Fault('PASSWORD', '验证失败，请核对两步验证密码')
      }
    },
    async channels() {
      await loadLists()
      const result: Channel[] = []
      for (const id of chats) {
        try {
          result.push(await channel(id))
        } catch (e) {
          if (!(e instanceof Fault && [403, 404].includes(e.status))) throw e
        }
      }
      return result
    },
    async page(id, q, cursor, limit, filesOnly) {
      const c = await channel(id)
      const base = {
        chat_id: chatId(id),
        from_message_id: Number(cursor ?? 0),
        limit: Math.min(100, limit + (cursor && !q ? 1 : 0)),
        offset: 0,
      }
      const res = await call(
        q
          ? { _: 'searchChatMessages', ...base, query: q }
          : { _: 'getChatHistory', ...base, only_local: false },
      )
      const rows: Packet[] = res.messages.filter((m: Packet) => q || String(m.id) !== cursor)
      const next = q
        ? res.next_from_message_id
          ? String(res.next_from_message_id)
          : undefined
        : rows.length
          ? String(rows.at(-1)!.id)
          : undefined
      const posts = await Promise.all(rows.filter((m) => m.is_channel_post).flatMap((m) => {
        const file = attachment(m)
        if (filesOnly && !file) return []
        return [post(c, m, file)]
      }))
      if (filesOnly) return { posts: posts.filter((p) => p.file), next }
      return { posts, next }
    },
    setWatched(ids) {
      watching = new Set(ids)
    },
    onPost(fn) {
      handlers.add(fn)
      return () => {
        handlers.delete(fn)
      }
    },
    async close() {
      closed = true
      for (const task of downloads.values()) task.stop(new Fault('CLOSED', '会话已关闭', 409))
      leases.clear()
      handlers.clear()
      await client.close()
    },
  }
}
