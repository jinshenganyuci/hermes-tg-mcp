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
    'getMe',
    'close',
  ])
})

test('restored sessions enumerate archived channels and reject chats, protected posts, loss of membership and floods', async () => {
  const client = new Fake(),
    source = adapter(client)
  client.auth('authorizationStateReady')
  await tick()
  assert.equal(source.auth().state, 'ready')
  assert.deepEqual(
    (await source.channels()).map((c) => c.id),
    ['-1'],
  )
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
