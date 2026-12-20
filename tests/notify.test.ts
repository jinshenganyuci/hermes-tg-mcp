import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { IncomingMessage, type ClientRequest } from 'node:http'
import https, { type RequestOptions } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { createNotify, render } from '../src/notify.js'
import type { Result } from '../src/types.js'

const secret = 'only-for-webhook-tests-0123456789'
const deliveryId = 'test-delivery-1'
const destination = 'https://127.0.0.1:1/p/test-profile/webhooks/telegram'
const results: Result[] = [
  {
    channel: '系统更新',
    time: '2026-04-15 08:00:01 +08:00',
    excerpt: '升级提示 😀',
    link: 'https://t.me/test_channel/1',
  },
  {
    channel: '开源速递',
    time: '2026-04-15 08:00:00 +08:00',
    excerpt: '版本发布',
    link: 'https://t.me/c/123/2?single',
  },
]
const message = [
  '系统更新 · 2026-04-15 08:00:01 +08:00',
  '升级提示 😀',
  'https://t.me/test_channel/1',
  '',
  '开源速递 · 2026-04-15 08:00:00 +08:00',
  '版本发布',
  'https://t.me/c/123/2?single',
].join('\n')
const accepted = JSON.stringify({ status: 'delivered' })
const seconds = () => Math.floor(Date.now() / 1000)

function assertPayload(body: Buffer, headers: object, start: number) {
  const fields = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value as unknown]),
  )
  assert.equal(fields.get('content-type'), 'application/json')
  assert.equal(Number(fields.get('content-length')), body.length)
  const raw = body.toString('utf8')
  assert.ok(body.length > raw.length)
  assert.deepEqual(JSON.parse(raw), { event_type: 'tg_channels', delivery_id: deliveryId, message })
  const timestamp = fields.get('x-webhook-timestamp')
  const signature = fields.get('x-webhook-signature-v2')
  assert.ok(typeof timestamp === 'string')
  assert.ok(typeof signature === 'string')
  assert.match(timestamp, /^\d+$/)
  assert.match(signature, /^[0-9a-f]{64}$/)
  assert.ok(Number(timestamp) >= start && Number(timestamp) <= seconds())
  const expected = createHmac('sha256', secret)
    .update(timestamp + '.')
    .update(body)
    .digest('hex')
  assert.equal(signature, expected)
}

type Reply = { code: number; body: string; location?: string }
type Call = { url: URL; options: RequestOptions; body: Buffer }
function mockWebhook(t: TestContext, replies: Reply[]): Call[] {
  const calls: Call[] = []
  const method = t.mock.method(https, 'request', (...args: unknown[]): ClientRequest => {
    const [url, options, respond] = args
    assert.ok(url instanceof URL)
    assert.ok(options && typeof options === 'object')
    assert.ok(typeof respond === 'function')
    const chunks: Buffer[] = []
    return new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk))
        callback()
      },
      final(callback) {
        const reply = replies[calls.length] ?? { code: 500, body: '' }
        calls.push({ url, options: options as RequestOptions, body: Buffer.concat(chunks) })
        const response = new IncomingMessage(new Socket())
        response.statusCode = reply.code
        if (reply.location) response.headers.location = reply.location
        respond(response)
        response.push(Buffer.from(reply.body))
        response.push(null)
        callback()
      },
    }) as unknown as ClientRequest
  })
  syncBuiltinESMExports()
  t.after(() => {
    method.mock.restore()
    syncBuiltinESMExports()
  })
  return calls
}

test('accepts only fixed HTTPS webhook routes and a sufficiently long independent secret', () => {
  for (const url of [
    'http://example.test/webhooks/telegram',
    'https://user:pass@example.test/webhooks/telegram',
    'https://example.test/webhooks/telegram?a=1',
    'https://example.test/webhooks/telegram#fragment',
    'https://example.test/elsewhere',
    'https://example.test/webhooks/telegram/extra',
  ])
    assert.throws(() => createNotify({ url, secret }), /固定的 HTTPS Webhook/, url)
  assert.throws(() => createNotify({ url: destination, secret: 'a'.repeat(31) }), /不少于 32 字符/)
  assert.doesNotThrow(() => createNotify({ url: 'https://example.test/webhooks/telegram', secret }))
  assert.doesNotThrow(() => createNotify({ url: destination, secret }))
})

test('signs the exact UTF-8 payload with all four fields and classifies webhook responses', async (t) => {
  const cases = [
    { code: 200, body: accepted, status: 'delivered' },
    { code: 200, body: JSON.stringify({ status: 'queued' }), status: 'unknown' },
    { code: 200, body: 'invalid JSON', status: 'unknown' },
    { code: 200, body: ' '.repeat(8193) + accepted, status: 'unknown' },
    { code: 204, body: '', status: 'unknown' },
    { code: 400, body: accepted, status: 'failed' },
    { code: 408, body: '', status: 'unknown' },
    { code: 429, body: '', status: 'failed' },
    { code: 500, body: '', status: 'unknown' },
    { code: 502, body: '', status: 'failed' },
    { code: 307, body: accepted, location: 'https://127.0.0.1:2/webhooks/telegram', status: 'unknown' },
  ]
  const calls = mockWebhook(t, cases)
  const send = createNotify({ url: destination, secret })
  const start = seconds()
  assert.equal(render(results), message)
  for (const scenario of cases) {
    assert.equal(await send(results, deliveryId), scenario.status, String(scenario.code))
  }
  assert.equal(calls.length, cases.length)
  for (const call of calls) {
    assert.equal(call.url.href, destination)
    assert.equal(call.options.method, 'POST')
    assert.ok(call.options.headers && !Array.isArray(call.options.headers))
    assertPayload(call.body, call.options.headers, start)
  }
})

test(
  'delivers over loopback TLS, preserves signed bytes and does not follow redirects',
  { timeout: 30_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hermes-webhook-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const keyPath = join(dir, 'key.pem')
    const certPath = join(dir, 'cert.pem')
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-sha256',
          '-nodes',
          '-batch',
          '-days',
          '1',
          '-subj',
          '/CN=127.0.0.1',
          '-addext',
          'subjectAltName=IP:127.0.0.1',
          '-keyout',
          keyPath,
          '-out',
          certPath,
        ],
        { stdio: 'ignore', timeout: 15_000 },
      )
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        t.skip('The loopback TLS test requires openssl to generate a temporary certificate')
        return
      }
      throw error
    }
    const cert = readFileSync(certPath, 'utf8')
    const calls: { path: string | undefined; method: string | undefined; headers: object; body: Buffer }[] =
      []
    let origin = ''
    const server = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
      const parts: Buffer[] = []
      req.on('data', (part: Buffer) => parts.push(part))
      req.once('end', () => {
        calls.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(parts) })
        if (req.url === '/webhooks/redirect') {
          res.writeHead(307, { location: origin + '/webhooks/unexpected' })
        } else if (req.url === '/webhooks/rejected') {
          res.writeHead(429)
        }
        res.end(accepted)
      })
    })
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()))
          server.closeAllConnections()
        }),
    )
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    origin = 'https://127.0.0.1:' + addr.port
    const send = (route: string) =>
      createNotify({ url: origin + '/webhooks/' + route, secret, ca: cert })(results, deliveryId)
    const start = seconds()
    assert.equal(await send('accepted'), 'delivered')
    assert.equal(await send('rejected'), 'failed')
    assert.equal(await send('redirect'), 'unknown')
    assert.deepEqual(
      calls.map((call) => call.path),
      ['/webhooks/accepted', '/webhooks/rejected', '/webhooks/redirect'],
    )
    for (const call of calls) {
      assert.equal(call.method, 'POST')
      assertPayload(call.body, call.headers, start)
    }
  },
)
