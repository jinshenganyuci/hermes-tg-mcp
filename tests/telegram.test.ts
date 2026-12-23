import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { adapter } from '../src/telegram.js'
import { Fault, type Attachment, type Post } from '../src/types.js'

class Fake extends EventEmitter {
  requests: string[] = []
  member = true
  protected = false
  limited = false
  activeUsernames = ['channel_news']
  auth(_: string, extra: object = {}) {
    this.emit('update', { _: 'updateAuthorizationState', authorization_state: { _, ...extra } })
  }
  async close() {
    this.requests.push('close')
  }
  async invoke(args: { _: string; [key: string]: any }): Promise<any> {
    this.requests.push(args._)
    if (this.limited) throw { code: 429, message: 'retry after 15' }
    const msg = (id: number) => ({
      id,
      date: 1700000000,
      chat_id: -1,
      is_channel_post: true,
      content: { caption: { text: '测试说明文字' } },
    })
    switch (args._) {
      case 'getOption':
        assert.equal(args.name, 'my_id')
        return { _: 'optionValueInteger', value: '34' }
      case 'checkAuthenticationPassword':
        this.auth('authorizationStateReady')
        return {}
      case 'requestQrCodeAuthentication':
        this.auth('authorizationStateWaitOtherDeviceConfirmation', { link: 'tg://login?token=test' })
        return {}
      case 'getMe':
        return { id: 34 }
      case 'getChat':
        return {
          id: args.chat_id,
          title: '频道',
          has_protected_content: false,
          type: { _: 'chatTypeSupergroup', is_channel: args.chat_id === -1, supergroup_id: 1 },
        }
      case 'getSupergroup':
        return {
          status: { _: this.member ? 'chatMemberStatusMember' : 'chatMemberStatusLeft' },
          is_channel: true,
          usernames: { active_usernames: this.activeUsernames, disabled_usernames: ['old_channel'] },
        }
      case 'getMessage':
        return msg(args.message_id)
      case 'getMessageProperties':
        return { can_be_copied: !this.protected, can_be_forwarded: true, can_get_link: true, can_be_saved: true }
      case 'getMessageLink':
        return { link: 'https://t.me/example/' + args.message_id }
      case 'loadChats': {
        if (args.chat_list._ === 'chatListArchive')
          this.emit('update', { _: 'updateNewChat', chat: { id: -1, type: { is_channel: true } } })
        throw { code: 404 }
      }
      case 'getChatHistory':
        return { messages: [msg(3), msg(2)] }
      case 'searchChatMessages':
        return { messages: [msg(6)], next_from_message_id: 5 }
      default:
        throw Error('Unexpected TDLib call')
    }
  }
}

test('TDLib requests a QR only, rotates tokens, handles 2FA and closes without logout', async () => {
  const client = new Fake(),
    source = adapter(client)
  client.auth('authorizationStateWaitPhoneNumber')
  await tick()
  assert.equal(source.auth().state, 'qr')
  client.auth('authorizationStateWaitOtherDeviceConfirmation', { link: 'tg://login?token=new' })
  assert.equal(source.auth().qr, 'tg://login?token=new')
  client.auth('authorizationStateWaitPassword')
  assert.equal(source.auth().qr, undefined)
  await source.newQr?.()
  assert.equal(source.auth().state, 'qr')
  client.auth('authorizationStateWaitPassword')
  await source.password('synthetic')
  await tick()
  assert.equal(source.auth().account, '34')
  await source.close()
  assert.deepEqual(client.requests, [
    'requestQrCodeAuthentication',
    'requestQrCodeAuthentication',
    'checkAuthenticationPassword',
    'getOption',
    'close',
  ])
})

test('restored sessions fall back to getMe if my_id is not available', async () => {
  const client = new Fake()
  const invoke = client.invoke.bind(client)
  client.invoke = async (q) => q._ === 'getOption' ? { _: 'optionValueEmpty' } : invoke(q)
  const source = adapter(client)
  client.auth('authorizationStateReady')
  await tick()
  assert.equal(source.auth().account, '34')
  assert.deepEqual(client.requests, ['getMe'])
  await source.close()
})

test('an earlier failed QR request cannot undo a completed authorization', async () => {
  const client = new Fake()
  const invoke = client.invoke.bind(client)
  let reject!: (e: Error) => void
  client.invoke = async (q) => q._ === 'requestQrCodeAuthentication'
    ? new Promise((_, fail) => { reject = fail })
    : invoke(q)
  const source = adapter(client)
  client.auth('authorizationStateWaitPhoneNumber')
  client.auth('authorizationStateReady')
  await tick()
  reject(new Error('late response'))
  await tick()
  assert.equal(source.auth().state, 'ready')
  assert.equal(source.auth().qr, undefined)
  await source.close()
})

test('one unavailable chat or supergroup cannot hide other channels', async () => {
  const client = new Fake()
  const invoke = client.invoke.bind(client)
  client.invoke = async (q) => {
    if (q._ === 'getChat' && q.chat_id === -3) throw { code: 400, message: 'Chat not found' }
    if (q._ === 'getChat' && q.chat_id === -4) throw { code: 400, message: 'Chat is not accessible' }
    if (q._ === 'getChat' && q.chat_id === -5)
      return { id: -5, type: { _: 'chatTypeSupergroup', is_channel: true, supergroup_id: 5 } }
    if (q._ === 'getSupergroup' && q.supergroup_id === 5) throw { code: 400, message: 'Supergroup not found' }
    return invoke(q)
  }
  const source = adapter(client)
  client.auth('authorizationStateReady')
  await tick()
  for (const id of [-3, -4, -5]) client.emit('update', { _: 'updateNewChat', chat: { id, type: { is_channel: true } } })
  assert.deepEqual((await source.channels()).map((c) => c.id), ['-1'])
  await assert.rejects(source.channel('-5'), (e: Fault) => e.status === 404)
  await source.close()
})

test('channel list retries transient errors once, preserving permanent failures and rate limits', async () => {
  const client = new Fake()
  const invoke = client.invoke.bind(client)
  const source = adapter(client)
  client.auth('authorizationStateReady')
  await tick()
  let count = 0
  let code = 500
  client.invoke = async (q) => {
    if (q._ === 'loadChats' && q.chat_list._ === 'chatListMain' && ++count !== 2)
      throw { code, message: 'Chat not found' }
    return invoke(q)
  }
  assert.equal((await source.channels()).length, 1)
  assert.equal(count, 2)
  code = 400
  await assert.rejects(source.channels(), (e: Fault) => e.status === 502)
  assert.equal(count, 3)
  code = 429
  await assert.rejects(source.channels(), (e: Fault) => e.status === 429)
  assert.equal(count, 4)
  await source.close()
})

test('restored sessions enumerate archived channels and reject chats, protected posts, loss of membership and floods', async () => {
  const client = new Fake(),
    source = adapter(client)
  client.auth('authorizationStateReady')
  await tick()
  assert.equal(source.auth().state, 'ready')
  const archived = await source.channels()
  assert.deepEqual(archived.map((channel) => channel.id), ['-1'])
  assert.equal(archived[0].username, 'channel_news')
  client.activeUsernames = []
  assert.equal((await source.channel('-1')).username, undefined)
  await assert.rejects(source.channel('-2'), Fault)
  const page = await source.page('-1', '', '3', 3)
  assert.deepEqual(
    page.posts.map((p) => p.id),
    ['2'],
  )
  assert.equal(page.posts[0].text, '测试说明文字')
  assert.equal((await source.page('-1', '测试', undefined, 1)).next, '5')
  const updates: Post[] = []
  source.onPost((p) => updates.push(p))
  source.setWatched?.(['-1'])
  for (const chat_id of [-1, -2]) client.emit('update', { _: 'updateMessageContent', chat_id, message_id: 3 })
  await tick()
  assert.equal(updates.length, 1)
  client.protected = true
  assert.equal((await source.get('-1', '3'))?.text, '')
  client.member = false
  await assert.rejects(source.get('-1', '3'), Fault)
  client.limited = true
  await assert.rejects(source.channel('-1'), (e: Fault) => e.retryAfter === 15)
  await source.close()
})

const syntheticFile = (local: Record<string, unknown> = {}, id = 283, size = 800) => ({
  _: 'file', id, size, expected_size: size,
  remote: { id: 'sample-remote', unique_id: 'sample-unique' },
  local: { can_be_downloaded: true, can_be_deleted: true, download_offset: 0, downloaded_size: 0, ...local },
})
const syntheticDocument = (file = syntheticFile()) => ({
  _: 'messageDocument', caption: { text: '发布说明' },
  document: { file_name: '目录\\版本.apk', document: file },
})
const localPath = '/app/data/tdlib/files/documents/版本.apk'
const complete = () => syntheticFile({ is_downloading_completed: true, path: localPath })
const expected: Attachment = { kind: 'document', name: '版本.apk', fileId: 283, uniqueId: 'sample-unique', size: 800 }

async function withFileClient() {
  const client = new Fake(), source = adapter(client)
  client.auth('authorizationStateReady')
  client.emit('update', { _: 'updateConnectionState', state: { _: 'connectionStateReady' } })
  await tick()
  return { client, source, fallback: client.invoke.bind(client) }
}

test('file pages keep the native cursor and only return downloadable channel attachments', async () => {
  const { source, client, fallback } = await withFileClient()
  const document = syntheticDocument()
  const payload = (id: number, extra: object = {}) => ({
    id, date: 1700000000, chat_id: -1, is_channel_post: true, can_be_saved: true, content: document, ...extra,
  })
  let endpoint = 'getChatHistory'
  client.invoke = async (q) => {
    if (q._ !== endpoint) return fallback(q)
    assert.equal(q.chat_id, -1)
    if (endpoint === 'searchChatMessages') assert.equal(q.query, '版本')
    return {
      messages: [
        payload(80),
        payload(79, { can_be_saved: false }),
        payload(78, { self_destruct_type: { _: 'messageSelfDestructTypeTimer' } }),
        payload(77, { is_channel_post: false }),
        payload(76, { content: { ...document, is_secret: true } }),
        payload(75, { content: syntheticDocument(syntheticFile({}, 284, 0)) }),
        payload(74, { content: syntheticDocument(syntheticFile({ can_be_downloaded: false })) }),
        payload(73, { content: syntheticDocument({ ...syntheticFile(), remote: { id: 'https://outside.invalid', unique_id: 'sample-unique' } }) }),
        payload(72, { content: { _: 'messageVideo', video: { file_name: '发布.mp4', video: syntheticFile({}, 290) } } }),
        payload(71, { content: { _: 'messageText', text: { text: '仅文本' } } }),
      ], next_from_message_id: 65,
    }
  }
  const page = await source.page('-1', '', undefined, 20, true)
  assert.deepEqual(page.posts.map((p) => p.id), ['80', '72'])
  assert.equal(page.next, '71')
  assert.deepEqual(page.posts[0].file, expected)
  assert.equal(page.posts[1].file?.kind, 'video')
  assert.equal(page.posts[1].file?.name, '发布.mp4')
  assert.equal(client.requests.filter((r) => r === 'getMessageProperties').length, 2)
  endpoint = 'searchChatMessages'
  assert.equal((await source.page('-1', '版本', undefined, 20, true)).next, '65')
  client.protected = true
  assert.deepEqual((await source.page('-1', '版本', undefined, 20, true)).posts, [])
  client.protected = false
  endpoint = 'getChatHistory'
  const ordinary = await source.page('-1', '', undefined, 20)
  assert.equal(ordinary.posts.find((p) => p.id === '79')?.text, '发布说明')
  assert.equal(ordinary.posts.find((p) => p.id === '79')?.file, undefined)
  assert.equal(ordinary.posts.find((p) => p.id === '71')?.text, '仅文本')
  await source.close()
})

test('directly fetched photos choose the largest variant and respect chat protection', async () => {
  const { client, source, fallback } = await withFileClient()
  let restricted = false
  client.invoke = async (q) => {
    if (q._ === 'getChat') return { ...(await fallback(q)), has_protected_content: restricted }
    if (q._ === 'getMessage') return {
      ...(await fallback(q)), can_be_saved: true,
      content: { _: 'messagePhoto', photo: { sizes: [
        { width: 1920, height: 1080, photo: syntheticFile({}, 998) },
        { width: 16, height: 16, photo: syntheticFile({}, 997) },
      ] } },
    }
    return fallback(q)
  }
  assert.deepEqual((await source.get('-1', '200'))?.file, {
    ...expected, kind: 'photo', name: 'photo-200.jpg', fileId: 998,
  })
  const withPhoto = client.invoke
  client.invoke = async (q) => q._ === 'getMessageProperties'
    ? { ...(await fallback(q)), can_be_saved: false } : withPhoto(q)
  assert.equal((await source.get('-1', '200'))?.file, undefined)
  client.invoke = withPhoto
  restricted = true
  assert.equal((await source.get('-1', '200'))?.file, undefined)
  await source.close()
})

test('TDLib file download monitors updates, requires completion and removes its own cached file', async () => {
  const { client, source, fallback } = await withFileClient()
  const calls: string[] = [], bytes: number[] = []
  client.invoke = async (q) => {
    calls.push(q._)
    if (q._ === 'getFile') return syntheticFile()
    if (q._ === 'deleteFile') return { _: 'ok' }
    if (q._ !== 'downloadFile') return fallback(q)
    assert.equal(q.file_id, expected.fileId)
    assert.equal(q.synchronous, true)
    assert.equal(q.offset, 0)
    assert.equal(q.limit, 0)
    for (const file of [syntheticFile({ downloaded_size: 500 }, 55), syntheticFile({ downloaded_size: 330 }), syntheticFile({ downloaded_size: 10 })])
      client.emit('update', { _: 'updateFile', file })
    return complete()
  }
  await source.release!(expected)
  assert.equal(calls.length, 0)
  const path = await source.download!(expected, new AbortController().signal, (b) => bytes.push(b))
  assert.equal(path, localPath)
  assert.deepEqual(bytes, [330, 800])
  await source.release!({ ...expected, uniqueId: 'different' })
  assert.deepEqual(calls, ['getFile', 'downloadFile'])
  await source.release!(expected)
  assert.deepEqual(calls, ['getFile', 'downloadFile', 'getFile', 'deleteFile'])
  await source.close()
})

test('abort cancels the native transfer before its cache is released', async () => {
  const { client, source, fallback } = await withFileClient()
  const calls: string[] = []
  client.invoke = async (q) => {
    calls.push(q._)
    if (q._ === 'getFile') return syntheticFile()
    if (q._ === 'downloadFile') return new Promise(() => {})
    if (q._ === 'cancelDownloadFile') {
      assert.equal(q.only_if_pending, false)
      assert.equal(q.file_id, expected.fileId)
      return { _: 'ok' }
    }
    if (q._ === 'deleteFile') return { _: 'ok' }
    return fallback(q)
  }
  const ctrl = new AbortController()
  const done = assert.rejects(source.download!(expected, ctrl.signal, () => {}), (e: Fault) => e.code === 'CANCELLED')
  await tick()
  ctrl.abort()
  await done
  await source.release!(expected)
  assert.deepEqual(calls, ['getFile', 'downloadFile', 'cancelDownloadFile', 'getFile', 'deleteFile'])
  await source.close()
})

test('TDLib must return the same ID, size and a completed absolute file path', async () => {
  const { client, source, fallback } = await withFileClient()
  let current = { ...syntheticFile(), remote: { id: 'sample-remote', unique_id: 'different' } }
  let result: ReturnType<typeof syntheticFile> = complete()
  let started = 0
  client.invoke = async (q) => {
    if (q._ === 'getFile') return current
    if (q._ === 'downloadFile') { started++; return result }
    if (q._ === 'cancelDownloadFile' || q._ === 'deleteFile') return { _: 'ok' }
    return fallback(q)
  }
  const download = () => source.download!(expected, new AbortController().signal, () => {})
  await assert.rejects(download(), (e: Fault) => e.code === 'FILE_CHANGED')
  assert.equal(started, 0)
  current = syntheticFile()
  for (result of [
    syntheticFile({ path: '/data/partial' }),
    syntheticFile({ path: 'relative/path', is_downloading_completed: true }),
  ]) {
    await assert.rejects(download(), (e: Fault) => e.code === 'FILE_UNAVAILABLE')
    await source.release!(expected)
  }
  result = { ...complete(), size: 900 }
  await assert.rejects(download(), (e: Fault) => e.code === 'FILE_CHANGED')
  await source.release!(expected)
  assert.equal(started, 3)
  await source.close()
})
