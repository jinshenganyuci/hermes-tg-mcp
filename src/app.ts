import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import QRCode from 'qrcode'
import { z } from 'zod'
import { registerMcp } from './mcp.js'
import { idSchema } from './downloads.js'
import { querySchema } from './search.js'
import { messageSchema, ruleSchema } from './service.js'
import { Fault } from './types.js'
import type { Runtime } from './runtime.js'

export type Settings = {
  host: string
  adminHash: string
  mcpHash: string
  publicDir?: string
  https?: { cert: Buffer; key: Buffer }
}
export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const check = (key: unknown, expected: string) =>
  typeof key === 'string' &&
  key.length <= 256 &&
  timingSafeEqual(Buffer.from(digest(key)), Buffer.from(expected))
const name = '__Host-htg'
const cookie = (req: FastifyRequest) =>
  req.headers.cookie
    ?.split(/;\s*/)
    .find((c) => c.startsWith(name + '='))
    ?.slice(name.length + 1) || ''
const flags = '; Path=/; SameSite=Strict; Secure; HttpOnly; Max-Age='
const ttl = 12 * 3600
export function createApp(r: Runtime, settings: Settings) {
  if (
    !settings.host ||
    ![settings.adminHash, settings.mcpHash].every((k) => /^[a-f0-9]{64}$/.test(k)) ||
    settings.adminHash === settings.mcpHash
  )
    throw Error('配置有误，请核对访问地址与独立令牌')
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024,
    requestTimeout: 30000,
    ...(settings.https ? { https: settings.https } : {}),
  }) as unknown as FastifyInstance
  const sessions = new Map<string, number>(),
    failures = new Map<string, { n: number; until: number }>()
  const cleanup = setInterval(() => {
    for (const [key, time] of sessions) if (time <= Date.now()) sessions.delete(key)
    for (const [key, fail] of failures) if (fail.until <= Date.now()) failures.delete(key)
  }, 60000).unref()
  app.addHook('onClose', async () => {
    clearInterval(cleanup)
    await r.close()
  })
  const reject = (req: FastifyRequest) => {
    const f = failures.get(req.ip)
    if (!f || f.until <= Date.now()) failures.set(req.ip, { n: 1, until: Date.now() + 60000 })
    else f.n++
    throw new Fault('AUTH', '访问令牌无效', 401)
  }
  app.addHook('onRequest', async (req) => {
    const path = req.routeOptions.url
    if (path === '/health') return
    const host = req.headers.host?.toLowerCase()
    const origin = req.headers.origin
    if (
      host !== settings.host ||
      ((origin !== undefined || (req.method === 'POST' && path !== '/mcp')) && origin !== 'https://' + host)
    )
      throw new Fault('ORIGIN', '访问地址或来源无效', 403)
    const mcp = path === '/mcp' || path === '/mcp/files/:download_id'
    if (!mcp && !path?.startsWith('/api/')) return
    const f = failures.get(req.ip)
    if (f && f.until > Date.now() && f.n >= 12) throw new Fault('RATE_LIMIT', '请稍后再试', 429)
    if (mcp) {
      const h = req.headers.authorization
      if (!h?.startsWith('Bearer ') || !check(h.slice(7), settings.mcpHash)) reject(req)
    } else if (path !== '/api/login' && (sessions.get(cookie(req)) ?? 0) <= Date.now())
      throw new Fault('AUTH', '请登录管理页', 401)
  })
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.headers({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
    })
    return payload
  })
  app.setErrorHandler((err, _, rep) => {
    if (err instanceof Fault) return rep.code(err.status).send({ code: err.code, error: err.message })
    if (
      err instanceof z.ZodError ||
      (err instanceof Error && 'statusCode' in err && Number(err.statusCode) < 500)
    )
      return rep.code(400).send({ code: 'VALIDATION', error: '请检查输入格式与长度' })
    return rep.code(500).send({ code: 'INTERNAL', error: '操作未完成，请查看连接状态' })
  })
  app.setNotFoundHandler((_, rep) => rep.code(404).send({ code: 'NOT_FOUND', error: '路径不存在' }))
  app.get('/health', async (_, reply) => reply.code(204).send())
  app.post('/api/login', async (req, rep) => {
    if (!check((req.body as { token?: string })?.token, settings.adminHash)) return reject(req)
    sessions.delete(cookie(req))
    const id = randomBytes(32).toString('hex')
    sessions.set(id, Date.now() + ttl * 1000)
    return rep.header('set-cookie', name + '=' + id + flags + ttl).send({ ok: true })
  })
  app.post('/api/logout', async (req, rep) => {
    sessions.delete(cookie(req))
    return rep.header('set-cookie', name + '=' + flags + '0').send({ ok: true })
  })
  app.get('/api/status', async () => {
    await r.sync()
    const { account, qr, ...auth } = r.auth()
    const a = auth.state === 'ready' ? r.current() : undefined
    return {
      auth: {
        ...auth,
        qr: auth.state === 'qr' && qr ? await QRCode.toDataURL(qr, { width: 320, margin: 4 }) : undefined,
      },
      rules: a?.rules() ?? [],
      monitor: a?.monitor.status() ?? [],
      demo: r.demo,
      webhook: !!r.notify,
    }
  })
  app.post('/api/setup', async (req) => {
    await r.setup(req.body)
    return { ok: true }
  })
  app.post('/api/retry', async () => {
    await r.restart()
    return { ok: true }
  })
  app.post('/api/password', async (req) => {
    const { password } = z.strictObject({ password: z.string().min(1).max(512) }).parse(req.body)
    await r.password(password)
    return { ok: true }
  })
  app.get('/api/channels', async () => ({ items: await r.current().source.channels() }))
  app.post('/api/rule', async (req) => {
    await r.current().save(ruleSchema.parse(req.body))
    return { ok: true }
  })
  app.post('/api/remove', async (req) => {
    r.current().remove(z.strictObject({ id: z.string() }).parse(req.body).id)
    return { ok: true }
  })
  app.post('/api/search', async (req) => r.current().search.run(querySchema.parse(req.body), 'admin'))
  app.post('/api/message', async (req) => r.current().getMessage(messageSchema.parse(req.body), 'admin'))
  app.post('/api/hits', async (req) => {
    const { id } = z.strictObject({ id: z.string().max(64) }).parse(req.body)
    return { items: await r.current().monitor.recent(id) }
  })
  app.get('/mcp/files/:download_id', { exposeHeadRoute: false }, async (req, reply) => {
    const { download_id } = idSchema.parse(req.params)
    const { name, size, stream } = await r.current().downloads.open(download_id)
    return reply.type('application/octet-stream').header('content-length', size)
      .header('x-file-name', encodeURIComponent(name)).header('content-disposition', 'attachment').send(stream)
  })
  registerMcp(app, r)
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  }
  if (settings.publicDir)
    for (const path of readdirSync(settings.publicDir, { recursive: true, encoding: 'utf8' })) {
      const type = types[extname(path)]
      if (!type || !/^[a-z0-9_/.-]+$/i.test(path)) continue
      const bytes = readFileSync(join(settings.publicDir, path))
      app.get(path === 'index.html' ? '/' : '/' + path, async (_, rep) => rep.type(type).send(bytes))
    }
  return app
}
