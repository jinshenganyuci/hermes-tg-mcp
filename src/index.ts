import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Runtime } from './runtime.js'
import { createApp } from './app.js'
import { createTelegram } from './telegram.js'
import { demoSource } from './demo.js'
import { createNotify } from './notify.js'

process.umask(0o077)
const file = (name: string) => join('secrets', name)
const read = (name: string) => readFileSync(file(name), 'utf8').trim()
async function main() {
  const demo = process.env.TG_DEMO === '1'
  const notify =
    !demo && existsSync(file('webhook.url'))
      ? createNotify({
          url: read('webhook.url'),
          secret: read('webhook.secret'),
          ca: existsSync(file('webhook-ca.pem')) ? read('webhook-ca.pem') : undefined,
        })
      : undefined
  const runtime = new Runtime(
    demo ? 'data/demo' : 'data/live',
    Buffer.from(read('master.key'), 'hex'),
    demo ? ({ directory }) => demoSource(undefined, directory) : createTelegram,
    notify,
    demo,
  )
  await runtime.sync()
  const app = createApp(runtime, {
    host: (process.env.TG_HOST || '').toLowerCase(),
    publicDir: 'dist/web',
    adminHash: read('admin.sha256'),
    mcpHash: read('mcp.sha256'),
    https: { key: readFileSync(file('tls.key')), cert: readFileSync(file('tls.crt')) },
  })
  const stop = async () => {
    await app.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  await app.listen({ host: '0.0.0.0', port: 8787 })
  console.info('Hermes 频道助手已启动' + (demo ? '（演示数据）' : ''))
}
main().catch(() => {
  console.error('启动失败，请核对部署参数、目录权限、证书和密钥。')
  process.exit(1)
})
