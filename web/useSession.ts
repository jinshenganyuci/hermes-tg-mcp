import { onBeforeUnmount, onMounted, ref } from 'vue'
import { api, ApiError, messageOf, type Status } from './api'

export function useSession() {
  const status = ref<Status | null>(null)
  const stage = ref<'checking' | 'login' | 'authenticated' | 'unavailable'>('checking')
  const serviceError = ref('')
  const sessionNotice = ref('')
  const refreshing = ref(false)
  let version = 0
  let refreshVersion = 0
  let timer: number | undefined
  let disposed = false

  function invalidate(expired: boolean) {
    version++
    status.value = null
    stage.value = 'login'
    serviceError.value = ''
    sessionNotice.value = expired ? '管理会话已结束，请重新输入访问令牌。' : ''
  }

  function handleAccess(error: unknown): boolean {
    if (error instanceof ApiError && error.status === 401) {
      invalidate(stage.value === 'authenticated')
      return true
    }
    return false
  }

  async function refresh(quiet = false) {
    if (quiet && (refreshing.value || stage.value === 'login' || document.hidden)) return
    const requestVersion = ++refreshVersion
    const sessionVersion = version
    refreshing.value = true
    try {
      const next = await api.status()
      if (disposed || sessionVersion !== version || requestVersion !== refreshVersion) return
      status.value = next
      stage.value = 'authenticated'
      serviceError.value = ''
      sessionNotice.value = ''
    } catch (error) {
      if (disposed || sessionVersion !== version || requestVersion !== refreshVersion || handleAccess(error))
        return
      serviceError.value = messageOf(error)
      if (stage.value !== 'authenticated') stage.value = 'unavailable'
    } finally {
      if (requestVersion === refreshVersion) refreshing.value = false
    }
  }

  function poll() {
    if (disposed) return
    if (stage.value !== 'login') void refresh(true)
    timer = window.setTimeout(poll, status.value?.auth.state === 'ready' ? 7000 : 2200)
  }

  const onVisibility = () => {
    if (!document.hidden) void refresh(true)
  }

  onMounted(() => {
    poll()
    document.addEventListener('visibilitychange', onVisibility)
  })
  onBeforeUnmount(() => {
    disposed = true
    window.clearTimeout(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  })

  return { status, stage, serviceError, sessionNotice, refreshing, refresh, invalidate, handleAccess }
}
