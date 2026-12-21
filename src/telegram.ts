import * as tdl from 'tdl'
import { getTdjson } from 'prebuilt-tdlib'
import { Fault, type Auth, type Channel, type Post, type Source } from './types.js'
import { join } from 'node:path'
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
      application_version: '0.3.0',
      system_language_code: 'zh',
      use_message_database: false,
      use_chat_info_database: false,
      use_file_database: false,
      use_secret_chats: false,
    },
  })
  return adapter(client as unknown as Client)
}
export function adapter(client: Client): Source {
  let auth: Auth = { state: 'starting', connected: false },
    closed = false,
    floodUntil = 0,
    epoch = 0
  const handlers = new Set<(p: Post) => void>()
  const chats = new Set<string>()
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
  }
  async function call(args: Packet, timeout = 12000) {
    if (closed) throw new Fault('CLOSED', '会话已关闭', 409)
    if (floodUntil > Date.now())
      throw new Fault('RATE_LIMIT', '请稍后再试', 429, Math.ceil((floodUntil - Date.now()) / 1000))
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        client.invoke(args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Fault('TIMEOUT', 'Telegram 连接超时', 504)), timeout)
        }),
      ])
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
    } finally {
      clearTimeout(timer)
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
  async function post(c: Channel, m: Packet): Promise<Post> {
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
  client.on('error', () => fail('初始化失败，请核对应用凭据及网络。'))
  client.on('update', (u) => {
    if (closed) return
    if (u._ === 'updateAuthorizationState') {
      const version = ++epoch
      void authorization(u.authorization_state, version).catch(() => {
        if (version !== epoch) return
        fail(u.authorization_state._ === 'authorizationStateReady'
          ? 'Telegram 已授权，但暂时无法读取账号。请重新连接。'
          : '无法完成登录，请核对应用凭据及网络。')
      })
    }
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
    async page(id, q, cursor, limit) {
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
      const posts = await Promise.all(rows.filter((m) => m.is_channel_post).map((m) => post(c, m)))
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
      handlers.clear()
      await client.close()
    },
  }
}
