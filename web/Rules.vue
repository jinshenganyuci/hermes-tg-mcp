<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import {
  BellRing,
  Check,
  ChevronRight,
  CircleAlert,
  Hash,
  Info,
  ListFilter,
  LoaderCircle,
  LockKeyhole,
  Radio,
  Save,
  Search,
} from 'lucide-vue-next'
import { api, messageOf, type Channel, type Rule } from './api'
import { matchesChannel } from './channel'

type Entry = Channel & { available: boolean }
type Filter = 'all' | 'monitoring'
type Draft = {
  alias: string
  mode: Rule['mode']
  keywords: string
}
const props = defineProps<{
  channels: Channel[]
  rules: Rule[]
  loading: boolean
  channelsError: string
  webhook: boolean
  demo: boolean
  focusId: string
  refresh: () => Promise<void>
  loadChannels: () => Promise<void>
  handleAccess: (error: unknown) => boolean
}>()
const emit = defineEmits<{ 'clear-focus': [] }>()
const filters = [
  { id: 'all', text: '全部' },
  { id: 'monitoring', text: '监控中' },
] as const
const modes = [
  { id: 'off', title: '仅查询', hint: '关闭频道监控', icon: Search },
  { id: 'all', title: '全部更新', hint: '监控可分享的新帖', icon: BellRing },
  { id: 'keywords', title: '关键词', hint: '符合任一关键词', icon: Hash },
] as const
const modeLabels = { off: '仅查询', all: '全部更新', keywords: '关键词监控' } as const
const query = ref('')
const filter = ref<Filter>('all')
const selectedId = ref('')
const detail = ref<HTMLElement | null>(null)
const busy = ref(false)
const success = ref('')
const error = ref('')
const confirmRemoval = ref(false)
const ruleMap = computed(() => new Map(props.rules.map((rule) => [rule.id, rule])))
function isMonitoring(id: string) {
  const rule = ruleMap.value.get(id)
  return !!rule && rule.mode !== 'off'
}
const entries = computed<Entry[]>(() => {
  const current: Entry[] = props.channels.map((channel) => ({ ...channel, available: true }))
  const ids = new Set(current.map((channel) => channel.id))
  return [
    ...current,
    ...props.rules
      .filter((rule) => !ids.has(rule.id))
      .map((rule) => ({
        id: rule.id,
        title: rule.alias || '频道 ' + rule.id,
        protected: false,
        available: false,
      })),
  ]
})
const visible = computed(() => {
  return entries.value.filter((channel) => {
    const rule = ruleMap.value.get(channel.id)
    if (filter.value === 'monitoring' && !isMonitoring(channel.id)) return false
    return matchesChannel(channel, rule?.alias, query.value)
  })
})
const current = computed(() => entries.value.find((channel) => channel.id === selectedId.value))
const saved = computed(() => ruleMap.value.get(selectedId.value))
const editable = computed(() => !!current.value?.available && !current.value.protected)
const emptyDraft = (): Draft => ({
  alias: '',
  mode: 'off',
  keywords: '',
})
const draft = ref<Draft>(emptyDraft())
const fingerprint = (value: Draft) => JSON.stringify(value)
const baseline = ref(fingerprint(draft.value))
const dirty = computed(() => fingerprint(draft.value) !== baseline.value)
const savedFingerprint = computed(() => JSON.stringify(saved.value))
const canApply = computed(() => dirty.value && editable.value)

function resetDraft() {
  const rule = saved.value
  draft.value = rule
    ? {
        alias: rule.alias,
        mode: rule.mode,
        keywords: rule.keywords.join('\n'),
      }
    : emptyDraft()
  baseline.value = fingerprint(draft.value)
  confirmRemoval.value = false
}

watch(
  selectedId,
  () => {
    resetDraft()
    success.value = ''
    error.value = ''
  },
  { flush: 'sync' },
)
watch(savedFingerprint, () => {
  if (!dirty.value || busy.value) resetDraft()
})
watch(
  entries,
  (items) => {
    if (!selectedId.value || !items.some((channel) => channel.id === selectedId.value))
      selectedId.value = items[0]?.id ?? ''
  },
  { immediate: true },
)
watch(
  () => props.focusId,
  (id) => {
    if (!id) return
    query.value = ''
    filter.value = 'all'
    selectedId.value = id
    emit('clear-focus')
  },
  { immediate: true },
)

function nameFor(channel: Entry) {
  return ruleMap.value.get(channel.id)?.alias || channel.title
}
function initials(channel: Entry) {
  return Array.from(nameFor(channel).trim())[0]?.toLocaleUpperCase() || 'T'
}
function tone(id: string) {
  return ['sage', 'rose', 'lilac'][Array.from(id).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 3]
}
function description(channel: Entry) {
  if (channel.protected) return '内容受保护'
  if (!channel.available) return '当前未在频道列表中'
  const rule = ruleMap.value.get(channel.id)
  const original = rule?.alias ? channel.title : ''
  const handle = channel.username ? '@' + channel.username : ''
  return [original, handle].filter(Boolean).join(' · ') || modeLabels[rule?.mode ?? 'off']
}

async function select(id: string) {
  selectedId.value = id
  if (window.matchMedia('(max-width: 740px)').matches) {
    await nextTick()
    detail.value?.scrollIntoView({ block: 'start' })
  }
}

function revert() {
  resetDraft()
  error.value = ''
  success.value = ''
}

async function apply() {
  const channel = current.value
  if (!channel || busy.value || !canApply.value) return
  success.value = ''
  error.value = ''
  const keywords =
    draft.value.mode === 'keywords'
      ? Array.from(
          new Set(
            draft.value.keywords
              .split(/[\r\n,，、]+/u)
              .map((word) => word.trim())
              .filter(Boolean),
          ),
        )
      : []
  if (
    draft.value.mode === 'keywords' &&
    (keywords.length === 0 || keywords.length > 32 || keywords.some((word) => word.length > 80))
  ) {
    error.value = '请输入 1 至 32 个关键词，每个最多 80 个字符。'
    return
  }
  const update: Rule = {
    id: channel.id,
    alias: draft.value.alias.trim(),
    mode: draft.value.mode,
    keywords,
  }
  busy.value = true
  try {
    if (update.mode === 'off' && !update.alias) await api.removeRule(channel.id)
    else await api.saveRule(update)
    baseline.value = fingerprint(draft.value)
    confirmRemoval.value = false
    await props.refresh()
    if (current.value?.id === channel.id) success.value = '频道规则已保存。'
  } catch (failure) {
    if (!props.handleAccess(failure)) error.value = messageOf(failure)
  } finally {
    busy.value = false
  }
}

async function removeUnavailableRule() {
  const channel = current.value
  if (!channel || editable.value || !saved.value || busy.value) return
  if (!confirmRemoval.value) {
    confirmRemoval.value = true
    return
  }
  busy.value = true
  error.value = ''
  success.value = ''
  try {
    await api.removeRule(channel.id)
    confirmRemoval.value = false
    await props.refresh()
    if (current.value?.id === channel.id) success.value = '已移除频道规则。'
  } catch (failure) {
    if (!props.handleAccess(failure)) error.value = messageOf(failure)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="workspace-grid">
    <section class="panel" aria-labelledby="channels-title">
      <header class="panel-head">
        <div>
          <h2 id="channels-title">Telegram 频道</h2>
          <p>选择一个频道设置别名或监控。</p>
        </div>
        <span class="tag">{{ entries.length }} 个频道</span>
      </header>
      <div class="panel-body">
        <div class="list-toolbar" v-if="entries.length">
          <label class="input-search"
            ><Search :size="16" /><span class="sr-only">查找频道</span
            ><input v-model="query" class="input" type="search" placeholder="频道名、别名、@用户名或链接"
          /></label>
          <div class="filters" aria-label="监控状态筛选">
            <button
              v-for="item in filters"
              :key="item.id"
              type="button"
              class="filter"
              :aria-pressed="filter === item.id"
              @click="filter = item.id"
            >
              {{ item.text }}
            </button>
          </div>
        </div>
        <div v-if="channelsError" class="notice notice-warn list-notice" role="status">
          <CircleAlert :size="16" />
          <div>
            {{ channelsError }} <button type="button" class="text-button" @click="loadChannels">重试</button>
          </div>
        </div>
        <div v-if="visible.length" class="channel-list" aria-label="频道列表" :aria-busy="loading">
          <button
            v-for="channel in visible"
            :key="channel.id"
            type="button"
            class="channel-row"
            :aria-pressed="selectedId === channel.id"
            :disabled="busy"
            @click="select(channel.id)"
          >
            <span class="channel-avatar" :data-tone="tone(channel.id)"
              ><LockKeyhole v-if="channel.protected" :size="16" /><template v-else>{{
                initials(channel)
              }}</template></span
            >
            <span class="channel-row-text"
              ><strong :title="nameFor(channel)">{{ nameFor(channel) }}</strong
              ><small :title="description(channel)">{{ description(channel) }}</small></span
            >
            <span v-if="isMonitoring(channel.id)" class="tag tag-success"
              >监控中</span
            >
            <ChevronRight class="channel-chevron" :size="15" />
          </button>
        </div>
        <div v-else-if="!channelsError" class="empty" role="status">
          <span class="empty-icon"
            ><LoaderCircle v-if="loading" class="spinning" :size="22" /><ListFilter v-else :size="22"
          /></span>
          <h3>{{ loading ? '正在读取频道' : entries.length ? '没有符合条件的频道' : '暂无频道' }}</h3>
          <p>
            {{
              loading
                ? 'Telegram 已登录，正在加载主列表和归档频道。'
                : entries.length
                  ? '试试其他频道名称或筛选条件。'
                  : '频道会在加入 Telegram 后出现在这里。'
            }}
          </p>
        </div>
      </div>
    </section>

    <section ref="detail" class="panel rule-panel" aria-labelledby="rule-title">
      <header class="panel-head">
        <div>
          <h2 id="rule-title">{{ current ? nameFor(current) : '频道规则' }}</h2>
          <p>{{ current ? '频道默认可查，按需设置别名和监控。' : '在列表中选择一个频道。' }}</p>
        </div>
        <span
          v-if="current"
          class="tag"
          :class="
            current.protected || !current.available ? 'tag-warning' : isMonitoring(current.id) ? 'tag-success' : ''
          "
          >{{
            current.protected
              ? '内容受保护'
              : !current.available
                ? '当前不可读取'
                : modeLabels[saved?.mode ?? 'off']
          }}</span
        >
      </header>
      <div v-if="!current" class="panel-body">
        <div class="empty">
          <span class="empty-icon"><Radio :size="23" /></span>
          <h3>尚未选择频道</h3>
          <p>可为频道设置别名，也可以只监控指定关键词。</p>
        </div>
      </div>
      <form v-else class="panel-body channel-detail" @submit.prevent="apply()">
        <div v-if="current.protected" class="notice notice-warn">
          <LockKeyhole :size="16" />此频道使用了 Telegram 内容保护，无法查询或监控。
        </div>
        <div v-else-if="!current.available" class="notice notice-warn">
          <CircleAlert :size="16" />当前频道列表中没有此频道。可以刷新列表或移除此频道的规则。
        </div>
        <fieldset v-if="editable" class="editor-fields" :disabled="busy">
          <label class="field"
            ><span class="field-title">频道别名 <span class="optional">可选</span></span
            ><input v-model="draft.alias" class="input" maxlength="64" placeholder="保留 Telegram 频道原名"
          /></label>
          <fieldset class="mode-field">
            <legend class="field-title">监控方式</legend>
            <div class="modes">
              <label v-for="mode in modes" :key="mode.id" class="mode">
                <input v-model="draft.mode" type="radio" name="mode" :value="mode.id" /><component
                  :is="mode.icon"
                  :size="16"
                /><strong>{{ mode.title }}</strong
                ><span>{{ mode.hint }}</span>
              </label>
            </div>
          </fieldset>
          <label v-if="draft.mode === 'keywords'" class="field"
            ><span class="field-title">监控关键词</span
            ><textarea
              v-model="draft.keywords"
              placeholder="每行一个关键词，也可用逗号分隔"
              rows="3"
              maxlength="2720"
            ></textarea
            ><span class="helper">任一关键词匹配即记为命中。最多 32 个，每个最多 80 字符。</span></label
          >
          <p v-if="isMonitoring(current.id) && draft.mode === 'off'" class="helper">
            关闭监控会清除本频道的命中记录。
          </p>
          <div v-if="demo && draft.mode !== 'off'" class="notice">
            <Info :size="16" />演示环境可保存规则，但不会向外部平台发送消息。
          </div>
          <div v-else-if="!webhook && draft.mode !== 'off'" class="notice notice-warn">
            <CircleAlert :size="16" />监控命中可在管理台查看。要接收推送，请先配置通知通道。
          </div>
        </fieldset>
        <div v-if="confirmRemoval" class="notice notice-warn" role="status">
          <CircleAlert :size="16" />移除规则会清除该频道的别名和监控记录。
        </div>
        <div v-if="error" class="notice notice-error" role="alert"><CircleAlert :size="16" />{{ error }}</div>
        <div v-if="success" class="notice notice-good" role="status"><Check :size="16" />{{ success }}</div>
        <div v-if="editable || saved" class="panel-actions">
          <button
            v-if="dirty && editable"
            type="button"
            class="button button-quiet"
            :disabled="busy"
            @click="revert"
          >
            还原未保存的更改
          </button>
          <button
            v-if="confirmRemoval"
            type="button"
            class="button button-secondary"
            :disabled="busy"
            @click="confirmRemoval = false"
          >
            返回
          </button>
          <button
            v-if="!editable && saved"
            type="button"
            class="button button-secondary button-danger button-primary"
            :disabled="busy"
            @click="removeUnavailableRule"
          >
            <LoaderCircle v-if="busy" class="spinning" :size="16" />{{ confirmRemoval ? '确认移除规则' : '移除规则' }}
          </button>
          <button v-if="editable" class="button button-primary" :disabled="!canApply || busy">
            <LoaderCircle v-if="busy" class="spinning" :size="16" /><Save v-else :size="16" />{{
              busy ? '保存中…' : '保存规则'
            }}
          </button>
        </div>
      </form>
    </section>
  </div>
</template>
