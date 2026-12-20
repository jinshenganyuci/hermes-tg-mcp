import { Fault, type Source, type Post } from './types.js'

// Entirely synthetic and isolated from real account and webhook data.
export function demoSource(now = Math.floor(Date.now() / 1000)): Source {
  const channels = ['系统更新', '开源速递', '航天日志', '设计周刊', '受限示例'].map((title, i) => ({
    id: String(i + 1),
    title,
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
      id,
      text: topics[i % 5][Math.floor(i / 5) % topics[i % 5].length],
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
    async close() {},
    async password() {
      throw new Fault('DEMO', '演示模式不接收密码')
    },
  }
}
