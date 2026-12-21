<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { BellRing, CircleAlert, ListFilter, Radio, RefreshCw, Search, Send } from 'lucide-vue-next'
import { api, messageOf, type Channel, type Status } from './api'
import Rules from './Rules.vue'
import Query from './Query.vue'
import Monitoring from './Monitoring.vue'

const props = defineProps<{
  status: Status
  refresh: () => Promise<void>
  refreshing: boolean
  serviceError: string
  handleAccess: (error: unknown) => boolean
}>()

const sections = [
  { id: 'query', label: '消息查询', icon: Search },
  { id: 'rules', label: '频道与规则', icon: ListFilter },
  { id: 'monitoring', label: '监控状态', icon: Radio },
] as const
const section = ref<(typeof sections)[number]['id']>('query')
const channels = ref<Channel[]>([])
const loading = ref(false)
const channelsError = ref('')
const preselectedRule = ref('')
const readableCount = computed(() => channels.value.filter((channel) => !channel.protected).length)
const monitoringCount = computed(() => props.status.rules.filter((rule) => rule.mode !== 'off').length)

async function loadChannels() {
  if (loading.value) return
  loading.value = true
  channelsError.value = ''
  try {
    channels.value = (await api.channels()).items
  } catch (error) {
    if (!props.handleAccess(error)) channelsError.value = '频道列表加载失败。' + messageOf(error)
  } finally {
    loading.value = false
  }
}

async function refreshAll() {
  await Promise.all([loadChannels(), props.refresh()])
}

function openRule(id: string) {
  preselectedRule.value = id
  section.value = 'rules'
}

onMounted(loadChannels)
watch(
  () => props.status.auth.connected,
  (online) => {
    if (online && channelsError.value && !channels.value.length) void loadChannels()
  },
)
</script>

<template>
  <main class="frame workspace">
    <header class="hero">
      <div>
        <p class="overline">频道工作台</p>
        <h1>Telegram 频道管理</h1>
        <p>查询已加入频道的消息，也可为关注的频道开启更新提醒。</p>
      </div>
      <button
        class="button button-secondary button-small"
        type="button"
        :disabled="loading || refreshing"
        @click="refreshAll"
      >
        <RefreshCw :size="15" :class="{ spinning: loading || refreshing }" /><span>刷新数据</span>
      </button>
    </header>

    <div v-if="status.demo" class="notice workspace-notice" role="status">
      <CircleAlert :size="16" />当前为演示模式。频道和消息均为合成数据，不连接 Telegram 或外部平台。
    </div>
    <div v-if="serviceError" class="notice notice-warn workspace-notice" role="status">
      <CircleAlert :size="16" />{{ serviceError }} 页面暂时保留上次成功读取的数据。
    </div>
    <div
      v-else-if="!status.auth.connected && !status.demo"
      class="notice notice-warn workspace-notice"
      role="status"
    >
      <CircleAlert :size="16" />Telegram 暂时离线，数据读取可能延迟。
    </div>

    <div class="tiles" aria-label="工作台概况">
      <section class="tile">
        <span class="tile-icon"><ListFilter :size="21" /></span>
        <div>
          <strong>{{ loading && !channels.length ? '…' : readableCount }}</strong
          ><span>可查询频道</span>
        </div>
      </section>
      <section class="tile">
        <span class="tile-icon"><BellRing :size="21" /></span>
        <div>
          <strong>{{ monitoringCount }}</strong
          ><span>已开启监控</span>
        </div>
      </section>
      <section class="tile">
        <span class="tile-icon"><Send :size="21" /></span>
        <div>
          <strong>{{ status.demo ? '演示环境' : status.webhook ? '已配置' : '待配置' }}</strong
          ><span>Hermes 通知通道</span>
        </div>
      </section>
    </div>

    <nav class="tabs" aria-label="工作台功能">
      <button
        v-for="item in sections"
        :key="item.id"
        type="button"
        class="tab"
        :aria-current="section === item.id ? 'page' : undefined"
        @click="section = item.id"
      >
        <component :is="item.icon" :size="16" />{{ item.label }}
      </button>
    </nav>

    <KeepAlive>
      <Rules
        v-if="section === 'rules'"
        :channels="channels"
        :rules="status.rules"
        :loading="loading"
        :channels-error="channelsError"
        :webhook="status.webhook"
        :demo="status.demo"
        :focus-id="preselectedRule"
        :refresh="refresh"
        :load-channels="loadChannels"
        :handle-access="handleAccess"
        @clear-focus="preselectedRule = ''"
      />
      <Query
        :loading="loading"
        :channels-error="channelsError"
        v-else-if="section === 'query'"
        :channels="channels"
        :rules="status.rules"
        :demo="status.demo"
        :handle-access="handleAccess"
      />
      <Monitoring
        v-else
        :channels="channels"
        :rules="status.rules"
        :monitor="status.monitor"
        :webhook="status.webhook"
        :demo="status.demo"
        :handle-access="handleAccess"
        @open-rule="openRule"
      />
    </KeepAlive>
  </main>
</template>
