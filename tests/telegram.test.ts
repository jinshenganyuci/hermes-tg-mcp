import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { adapter } from '../src/telegram.js'
import { Fault, type Post } from '../src/types.js'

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
        return { can_be_copied: !this.protected, can_be_forwarded: true, can_get_link: true }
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
