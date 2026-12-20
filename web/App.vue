<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowUpRight, CircleAlert, LogOut } from 'lucide-vue-next'
import Access from './Access.vue'
import Workspace from './Workspace.vue'
import { api, messageOf } from './api'
import { useSession } from './useSession'

const { status, stage, serviceError, sessionNotice, refreshing, refresh, invalidate, handleAccess } =
  useSession()
const leaving = ref(false)
const logoutError = ref('')
const ready = computed(() => stage.value === 'authenticated' && status.value?.auth.state === 'ready')

async function logout() {
  if (leaving.value) return
  leaving.value = true
  logoutError.value = ''
  try {
    await api.logout()
    invalidate(false)
  } catch (error) {
    if (!handleAccess(error)) logoutError.value = messageOf(error)
  } finally {
    leaving.value = false
  }
}
</script>

<template>
  <header class="topbar">
    <div class="frame topbar-inner">
      <div class="brand">
        <img class="brand-logo" src="/hermes-mark.svg" alt="" width="43" height="43" />
        <div><strong>Hermes 频道助手</strong><small>TELEGRAM WORKSPACE</small></div>
      </div>
      <div v-if="stage === 'authenticated'" class="top-actions">
        <span v-if="status?.demo" class="tag tag-warning tag-dot">演示模式</span>
        <span v-else-if="ready && status?.auth.connected" class="tag tag-success tag-dot"
          >Telegram 已连接</span
        >
        <span v-else-if="ready" class="tag tag-warning tag-dot">Telegram 正在重连</span>
        <button
          class="button button-secondary button-small"
          type="button"
          aria-label="退出管理台"
          title="退出管理台"
          :disabled="leaving"
          @click="logout"
        >
          <LogOut :size="15" /><span>{{ leaving ? '正在退出…' : '退出管理台' }}</span>
        </button>
      </div>
    </div>
  </header>
  <div
    v-if="logoutError && stage === 'authenticated'"
    class="frame top-notice notice notice-error"
    role="alert"
  >
    <CircleAlert :size="16" />{{ logoutError }}
  </div>

  <Workspace
    v-if="ready && status"
    :status="status"
    :service-error="serviceError"
    :refresh="refresh"
    :refreshing="refreshing"
    :handle-access="handleAccess"
  />
  <Access
    v-else
    :stage="stage"
    :auth="status?.auth"
    :notice="sessionNotice"
    :service-error="serviceError"
    :refreshing="refreshing"
    :refresh="refresh"
    :handle-access="handleAccess"
  />

  <footer class="frame page-footer">
    <span class="footer-mark">HERMES / CHANNEL WORKSPACE</span>
    <span><ArrowUpRight :size="13" /> Telegram 频道 · Hermes 通知</span>
  </footer>
</template>
