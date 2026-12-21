export type Auth = {
  state: 'setup' | 'starting' | 'qr' | 'password' | 'ready' | 'error'
  connected: boolean
  qr?: string
  error?: string
  account?: string
}
export type Channel = { id: string; title: string; protected: boolean }
export type Rule = {
  id: string
  alias: string
  mode: 'off' | 'all' | 'keywords'
  keywords: string[]
  allowModel: boolean
  allowFullText?: boolean
}
// Telegram IDs are decimal strings, time is Unix seconds. Message ID is TDLib's ID, not the post URL segment.
export type Post = {
  channelId: string
  id: string
  time: number
  text: string
  protected: boolean
  link?: string
}
export type Result = { channel: string; time: string; excerpt: string; link: string; message_ref?: string }
export type MessageDetail = { channel: string; time: string; text: string; link: string }
export type Audience = 'admin' | 'mcp'
export type Page = { posts: Post[]; next?: string }
export interface Source {
  auth(): Auth
  password(value: string): Promise<void>
  newQr?(): Promise<void>
  channels(): Promise<Channel[]>
  // Return current membership or throw; reject non-channel chats.
  channel(id: string): Promise<Channel>
  page(id: string, query: string, cursor: string | undefined, limit: number): Promise<Page>
  get(id: string, messageId: string): Promise<Post | null>
  onPost(handler: (post: Post) => void): void | (() => void)
  setWatched?(ids: string[]): void
  close(): Promise<void>
}
export class Fault extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public retryAfter?: number,
  ) {
    super(message)
  }
}
export type Notify = (results: Result[], deliveryId: string) => Promise<'delivered' | 'failed' | 'unknown'>
