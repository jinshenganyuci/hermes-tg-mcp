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
  ShieldCheck,
} from 'lucide-vue-next'
import { api, messageOf, type Channel, type Rule } from './api'

type Entry = Channel & { available: boolean }
type Filter = 'all' | 'allowed' | 'unconfigured'
type Draft = {
  enabled: boolean
  alias: string
  mode: Rule['mode']
  keywords: string
  allowModel: boolean
  allowFullText: boolean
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
  { id: 'allowed', text: '已授权' },
  { id: 'unconfigured', text: '未授权' },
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
  const needle = query.value.trim().toLocaleLowerCase()
  return entries.value.filter((channel) => {
    const rule = ruleMap.value.get(channel.id)
    if (filter.value === 'allowed' && !rule) return false
    if (filter.value === 'unconfigured' && rule) return false
    if (!needle) return true
    return [channel.title, channel.id, rule?.alias].some((value) =>
      value?.toLocaleLowerCase().includes(needle),
    )
  })
})
const current = computed(() => entries.value.find((channel) => channel.id === selectedId.value))
const saved = computed(() => ruleMap.value.get(selectedId.value))
const editable = computed(() => !!current.value?.available && !current.value.protected)
const emptyDraft = (): Draft => ({
  enabled: false,
  alias: '',
  mode: 'off',
  keywords: '',
  allowModel: false,
  allowFullText: false,
})
const draft = ref<Draft>(emptyDraft())
const fingerprint = (value: Draft) => JSON.stringify(value)
const baseline = ref(fingerprint(draft.value))
const dirty = computed(() => fingerprint(draft.value) !== baseline.value)
const savedFingerprint = computed(() => JSON.stringify(saved.value))
const canApply = computed(
  () => dirty.value && ((draft.value.enabled && editable.value) || (!draft.value.enabled && !!saved.value)),
)

function resetDraft() {
  const rule = saved.value
  draft.value = rule
    ? {
        enabled: true,
        alias: rule.alias,
        mode: rule.mode,
        keywords: rule.keywords.join('\n'),
        allowModel: rule.allowModel,
        allowFullText: rule.allowModel && rule.allowFullText === true,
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
  () => draft.value.allowModel,
  (allowed) => {
    if (!allowed) draft.value.allowFullText = false
  },
  { flush: 'sync' },
)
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
  return rule?.alias ? channel.title : rule ? modeLabels[rule.mode] : '未授权'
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

async function apply(removeConfirmed = false) {
  const channel = current.value
  if (!channel || busy.value || !canApply.value) return
  const removing = !draft.value.enabled && !!saved.value
  if (removing && !removeConfirmed) {
    confirmRemoval.value = true
    return
  }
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
    draft.value.enabled &&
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
    allowModel: draft.value.allowModel,
    allowFullText: draft.value.allowModel && draft.value.allowFullText,
  }
  busy.value = true
  try {
    if (removing) await api.removeRule(channel.id)
    else await api.saveRule(update)
    baseline.value = fingerprint(draft.value)
    confirmRemoval.value = false
    await props.refresh()
    if (current.value?.id === channel.id)
      success.value = removing ? '已取消频道授权及监控。' : '频道规则已保存。'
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
          <p>选择一个频道，查看或修改授权。</p>
        </div>
        <span class="tag">{{ entries.length }} 个频道</span>
      </header>
      <div class="panel-body">
        <div class="list-toolbar" v-if="entries.length">
          <label class="input-search"
            ><Search :size="16" /><span class="sr-only">查找频道</span
            ><input v-model="query" class="input" type="search" placeholder="查找频道名称或别名"
          /></label>
          <div class="filters" aria-label="授权状态筛选">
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
            <span v-if="ruleMap.has(channel.id) && !channel.protected" class="tag tag-success channel-status"
              >已授权</span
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
                  ? '试试其他名称或授权状态。'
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
          <p>{{ current ? '管理消息查询权限与监控方式。' : '在列表中选择一个频道。' }}</p>
        </div>
        <span
          v-if="current"
          class="tag"
          :class="
            saved && editable ? 'tag-success' : current.protected || !current.available ? 'tag-warning' : ''
          "
          >{{
            current.protected
              ? '内容受保护'
              : !current.available
                ? '当前不可读取'
                : saved
                  ? '已授权'
                  : '未授权'
          }}</span
        >
      </header>
      <div v-if="!current" class="panel-body">
        <div class="empty">
          <span class="empty-icon"><Radio :size="23" /></span>
          <h3>尚未选择频道</h3>
          <p>在此配置频道别名、消息查询权限和监控。</p>
        </div>
      </div>
      <form v-else class="panel-body channel-detail" @submit.prevent="apply()">
        <div v-if="current.protected" class="notice notice-warn">
          <LockKeyhole :size="16" />此频道使用了 Telegram 内容保护，无法添加到查询和监控。
        </div>
        <div v-else-if="!current.available" class="notice notice-warn">
          <CircleAlert :size="16" />当前频道列表中没有此频道。可以刷新列表，或取消已有授权。
        </div>
        <label v-if="editable || saved" class="option permission-option">
          <input
            v-model="draft.enabled"
            type="checkbox"
            :disabled="busy || (draft.enabled === false && !editable && !saved)"
            @change="confirmRemoval = false"
          />
          <span
            ><strong>授权查询此频道</strong
            ><small>允许管理台和 Hermes 查询已授权的频道。取消授权也会关闭此频道的监控。</small></span
          >
        </label>
        <fieldset v-if="editable && draft.enabled" class="editor-fields" :disabled="busy">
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
          <label class="option permission-option">
            <input v-model="draft.allowModel" type="checkbox" />
            <span
              ><strong>允许查询片段进入 Hermes 模型</strong
              ><small
                >默认关闭，查询结果直送已绑定的平台。开启后，Hermes 模型可以读取帖子的简短片段。</small
              ></span
            >
          </label>
          <label v-if="draft.allowModel" class="option permission-option">
            <input v-model="draft.allowFullText" type="checkbox" />
            <span
              ><strong>允许 Hermes 按需读取全文</strong
              ><small>默认关闭。仅在频道及相关内容允许这样使用时开启。网页查看全文不需要此权限。</small></span
            >
          </label>
          <div v-if="demo && (draft.mode !== 'off' || !draft.allowModel)" class="notice">
            <Info :size="16" />演示环境可保存规则，但不会向外部平台发送消息。
          </div>
          <div v-else-if="!webhook && (draft.mode !== 'off' || !draft.allowModel)" class="notice notice-warn">
            <CircleAlert :size="16" />监控命中可在管理台查看。推送及 Hermes 查询直送需要配置通知通道。
          </div>
        </fieldset>
        <div v-if="confirmRemoval" class="notice notice-warn" role="status">
          <CircleAlert :size="16" />取消授权后，管理台和 Hermes 将无法继续查询此频道。本频道的监控也会停止。
        </div>
        <div v-if="error" class="notice notice-error" role="alert"><CircleAlert :size="16" />{{ error }}</div>
        <div v-if="success" class="notice notice-good" role="status"><Check :size="16" />{{ success }}</div>
        <div v-if="editable || saved" class="panel-actions">
          <button
            v-if="dirty && !confirmRemoval"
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
            v-if="confirmRemoval"
            type="button"
            class="button button-secondary button-danger button-primary"
            :disabled="busy"
            @click="apply(true)"
          >
            <LoaderCircle v-if="busy" class="spinning" :size="16" />确认取消授权
          </button>
          <button v-else class="button button-primary" :disabled="!canApply || busy">
            <LoaderCircle v-if="busy" class="spinning" :size="16" /><Save v-else :size="16" />{{
              busy ? '保存中…' : '保存规则'
            }}
          </button>
        </div>
      </form>
    </section>
  </div>
</template>
