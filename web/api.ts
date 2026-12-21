import type { Auth, Channel, MessageDetail, Result, Rule } from '../src/types.js'

export type { Auth, Channel, MessageDetail, Result, Rule }
export type Monitor = {
  id: string
  lastCheck?: number
  lastSent?: number
  pending: number
  failed: number
  unknown: number
  recent: number
  issue?: string
}
export type Status = { auth: Auth; demo: boolean; webhook: boolean; rules: Rule[]; monitor: Monitor[] }
export type SearchQuery = {
  channels: string[]
  q?: string
  from?: string
  to?: string
  limit?: number
  cursor?: string
}
export type SearchPage = { items: Result[]; cursor?: string; partial: boolean; issues: string[] }

type Ok = { ok: true }
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(endpoint: string, body?: object, signal?: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await fetch('/api/' + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers:
        body === undefined
          ? { Accept: 'application/json' }
          : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'NETWORK', '无法连接服务，请检查网络后重试。')
  }
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = data as { code?: unknown; error?: unknown } | null
    throw new ApiError(
      response.status,
      typeof detail?.code === 'string' ? detail.code : 'HTTP',
      typeof detail?.error === 'string' ? detail.error : '服务暂时无法完成请求，请稍后重试。',
    )
  }
  if (!data || typeof data !== 'object')
    throw new ApiError(response.status, 'RESPONSE', '服务返回了无法读取的内容，请稍后重试。')
  return data as T
}

export const api = {
  status: () => request<Status>('status'),
  login: (token: string) => request<Ok>('login', { token }),
  logout: () => request<Ok>('logout', {}),
  setup: (apiId: number, apiHash: string) => request<Ok>('setup', { apiId, apiHash }),
  password: (password: string) => request<Ok>('password', { password }),
  retry: () => request<Ok>('retry', {}),
  channels: () => request<{ items: Channel[] }>('channels'),
  saveRule: (rule: Rule) => request<Ok>('rule', rule),
  removeRule: (id: string) => request<Ok>('remove', { id }),
  search: (query: SearchQuery) => request<SearchPage>('search', query),
  message: (message_ref: string, signal?: AbortSignal) =>
    request<MessageDetail>('message', { message_ref }, signal),
  hits: (id: string) => request<{ items: Result[] }>('hits', { id }),
}

export const messageOf = (error: unknown): string =>
  error instanceof ApiError ? error.message : '操作未完成，请稍后重试。'
