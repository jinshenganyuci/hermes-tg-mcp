export type Auth = {
  state: 'setup' | 'starting' | 'qr' | 'password' | 'ready' | 'error'
  connected: boolean
  qr?: string
  error?: string
  account?: string
}
export type Channel = { id: string; title: string; username?: string; protected: boolean }
export type Rule = {
  id: string
  alias: string
  mode: 'off' | 'all' | 'keywords'
  keywords: string[]
}
// Only name, kind and size leave the service. IDs are account-local.
export type Attachment = {
  kind: 'document' | 'photo' | 'video' | 'audio' | 'animation' | 'voice' | 'video_note'
  name: string
  size: number
  fileId: number
  uniqueId: string
}
export type FileView = Pick<Attachment, 'name' | 'kind' | 'size'> & { file_ref: string }
// Telegram IDs are decimal strings, time is Unix seconds. Message ID is TDLib's ID, not the post URL segment.
export type Post = {
  channelId: string
  id: string
  time: number
  text: string
  protected: boolean
  link?: string
  file?: Attachment
}
export type Result = { channel: string; time: string; excerpt: string; link: string; message_ref?: string; file?: FileView }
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
  page(id: string, query: string, cursor: string | undefined, limit: number, filesOnly?: boolean): Promise<Page>
  download?(file: Attachment, signal: AbortSignal, progress: (bytes: number) => void): Promise<string>
  release?(file: Attachment): Promise<void>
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
