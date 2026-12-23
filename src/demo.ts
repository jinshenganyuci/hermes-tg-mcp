import { Fault, type Source, type Post } from './types.js'
import { mkdir, writeFile, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'

// Entirely synthetic and isolated from real account and webhook data.
export function demoSource(now = Math.floor(Date.now() / 1000), directory?: string): Source {
  const data = Buffer.from('Hermes Telegram demo attachment\n')
  const cache = directory && resolve(directory, 'files')
  const channels = ['系统更新', '开源速递', '航天日志', '设计周刊', '受限示例'].map((title, i) => ({
    id: String(i + 1),
    title,
    username: i === 0 ? 'system_news' : undefined,
    protected: i === 4,
  }))
  const topics = [
    ['Debian 13 发布安全更新，修复多个组件的问题。', '新版系统镜像已就绪，升级前请先备份。'],
    ['Docker Compose 使用指南更新了服务依赖示例。', '开源数据库新增增量备份功能。'],
    ['新一轮深空探测任务进入准备阶段。'],
    ['本期精选中文排版与无障碍配色实践。'],
    ['受保护内容'],
  ]
  const posts: Post[] = Array.from({ length: 80 }, (_, i) => {
    const c = channels[i % 5],
      id = String(200 - i)
    return {
      channelId: c.id,
      ...(i === 0 && cache ? { file: {
        kind: 'document' as const, fileId: 1, uniqueId: 'demo-only', size: data.length, name: '更新说明.txt',
      } } : {}),
      id,
      text: i === 0 ? [
        'Debian 13 发布安全更新，修复多个组件的问题。',
        '以下为合成演示内容。',
        '',
        '本次变更',
        '  • 修复升级后网络配置可能未生效的问题。',
        '  • 改进软件包管理器在弱网环境下的重试行为。',
        '  • 优化安装程序在高分辨率显示器上的字体及界面布局。',
        '',
        '升级前请备份自定义配置和重要数据，预留充足的磁盘空间。',
        '升级后检查网络连接、服务状态以及应用兼容性。',
        '如有异常，请保留日志并在测试环境中复现。',
        '演示更新日志结束。',
      ].join('\n') : topics[i % 5][Math.floor(i / 5) % topics[i % 5].length],
      time: now - 600 - i * 7200,
      protected: c.protected,
      link: 'https://t.me/demo_channel_' + c.id + '/' + id,
    }
  })
  return {
    auth: () => ({ state: 'ready', account: 'demo', connected: true }),
    channels: async () => channels,
    async channel(id) {
      const c = channels.find((c) => c.id === id)
      if (!c) throw new Fault('DENIED', '未知频道')
      return c
    },
    async page(id, q, cursor, limit) {
      const group = posts.filter((p) => p.channelId === id && p.text.toLowerCase().includes(q.toLowerCase()))
      const i = Number(cursor ?? 0)
      return {
        posts: group.slice(i, i + limit),
        next: i + limit < group.length ? String(i + limit) : undefined,
      }
    },
    async get(id, mid) {
      return posts.find((p) => p.channelId === id && p.id === mid) ?? null
    },
    onPost() {},
    ...(cache ? {
      async download(file, signal, progress) {
        if (file.uniqueId !== 'demo-only') throw new Fault('DEMO', '未知附件')
        await mkdir(cache, { recursive: true, mode: 0o700 })
        const path = resolve(cache, 'demo.txt')
        await writeFile(path, data, { signal, mode: 0o600, flag: 'wx' })
        progress(data.length)
        return path
      },
      async release() { await unlink(resolve(cache, 'demo.txt')) },
    } : {}),
    async close() {},
    async password() {
      throw new Fault('DEMO', '演示模式不接收密码')
    },
  }
}
