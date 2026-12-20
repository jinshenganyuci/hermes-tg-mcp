import { createHmac } from 'node:crypto'
import { request } from 'node:https'
import type { Notify, Result } from './types.js'

export function render(results: Result[]) {
  return results.map((r) => [r.channel + ' · ' + r.time, r.excerpt, r.link].join('\n')).join('\n\n')
}

export function createNotify(config: { url: string; secret: string; ca?: string }): Notify {
  const url = new URL(config.url)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/(?:p\/[a-zA-Z0-9_.-]+\/)?webhooks\/[a-zA-Z0-9_.-]+$/.test(url.pathname) ||
    config.secret.length < 32
  ) {
    throw Error('需要固定的 HTTPS Webhook 路由和不少于 32 字符的独立密钥')
  }
  return async (results, deliveryId) => {
    const body = JSON.stringify({
      event_type: 'tg_channels',
      delivery_id: deliveryId,
      message: render(results),
    })
    const ts = String(Math.floor(Date.now() / 1000))
    const signature = createHmac('sha256', config.secret)
      .update(ts + '.' + body)
      .digest('hex')
    return new Promise<'delivered' | 'failed' | 'unknown'>((resolve) => {
      const req = request(
        url,
        {
          method: 'POST',
          ca: config.ca,
          signal: AbortSignal.timeout(12000),
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Webhook-Timestamp': ts,
            'X-Webhook-Signature-V2': signature,
          },
        },
        (res) => {
          let reply = ''
          res.setEncoding('utf8')
          res.on('error', () => resolve('unknown'))
          res.on('data', (chunk) => {
            reply += chunk
            if (reply.length > 8192) {
              resolve('unknown')
              res.destroy()
            }
          })
          res.on('end', () => {
            const code = res.statusCode ?? 0
            if ((code >= 400 && code < 500 && code !== 408) || code === 502) return resolve('failed')
            if (code === 200) {
              try {
                if (JSON.parse(reply)?.status === 'delivered') return resolve('delivered')
              } catch {}
            }
            resolve('unknown')
          })
        },
      )
      req.on('error', (err: NodeJS.ErrnoException) =>
        resolve(
          ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'].includes(err.code ?? '')
            ? 'failed'
            : 'unknown',
        ),
      )
      req.end(body)
    })
  }
}
