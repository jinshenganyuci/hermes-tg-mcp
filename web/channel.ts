import type { Channel } from './api'

export function matchesChannel(channel: Channel, alias: string | undefined, input: string) {
  const needle = input.trim().toLowerCase()
  if (!needle) return true
  const username = channel.username?.toLowerCase()
  const link = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([a-z0-9_]+)(?:[/?#]|$)/.exec(needle)
  if (link) return username === link[1]
  if (needle.startsWith('@')) return username?.includes(needle.slice(1)) ?? false
  return [channel.title, channel.id, alias, username].some((value) => value?.toLowerCase().includes(needle))
}
