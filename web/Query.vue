<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import {
  ArrowDown,
  ArrowUpRight,
  CircleAlert,
  ClipboardList,
  FileText,
  Filter,
  Info,
  LoaderCircle,
  Search,
} from 'lucide-vue-next'
import {
  api,
  ApiError,
  messageOf,
  type Channel,
  type MessageDetail,
  type Result,
  type Rule,
  type SearchQuery,
} from './api'

const props = defineProps<{
  channels: Channel[]
  rules: Rule[]
  loading: boolean
  channelsError: string
  demo: boolean
  handleAccess: (error: unknown) => boolean
}>()
const emit = defineEmits<{ 'open-rules': [] }>()
const chosen = ref<string[]>([])
const channelFilter = ref('')
const keyword = ref('')
const from = ref('')
const to = ref('')
const limit = ref(10)
const results = ref<Result[]>([])
const cursor = ref<string>()
const issues = ref<string[]>([])
const partial = ref(false)
const busy = ref(false)
const searched = ref(false)
const error = ref('')
const applied = ref<string>()
const appliedChannels = ref<string[]>([])
let requestVersion = 0
const expanded = ref<number>()
const detail = ref<MessageDetail>()
const detailLoading = ref(false)
const detailError = ref('')
let detailRequest: AbortController | undefined

const available = computed(() => {
  const channels = new Map(props.channels.map((channel) => [channel.id, channel]))
  return props.rules.flatMap((rule) => {
    const channel = channels.get(rule.id)
    if (!channel || channel.protected) return []
    return [{ id: rule.id, title: rule.alias || channel.title, original: channel.title }]
  })
})
const visible = computed(() => {
  const needle = channelFilter.value.trim().toLocaleLowerCase()
  return available.value.filter((channel) =>
    [channel.title, channel.original, channel.id].some((name) => name.toLocaleLowerCase().includes(needle)),
  )
})
const query = computed<SearchQuery>(() => ({
  channels: [...chosen.value],
  q: keyword.value.trim() || undefined,
  from: from.value || undefined,
  to: to.value || undefined,
  limit: limit.value,
}))
const fieldKey = computed(() => JSON.stringify(query.value))
const changed = computed(() => applied.value !== undefined && applied.value !== fieldKey.value)
const datesValid = computed(() => !from.value || !to.value || from.value <= to.value)
const appliedRules = computed(() =>
  JSON.stringify(props.rules.filter((rule) => appliedChannels.value.includes(rule.id))),
)

function closeMessage() {
  detailRequest?.abort()
  detailRequest = undefined
  expanded.value = undefined
  detail.value = undefined
  detailError.value = ''
  detailLoading.value = false
}

async function readMessage(index: number, reference?: string) {
  if (!reference || busy.value || changed.value) return
  closeMessage()
  expanded.value = index
  detailLoading.value = true
  const request = new AbortController()
  detailRequest = request
  try {
    const message = await api.message(reference, request.signal)
    if (detailRequest === request) detail.value = message
  } catch (failure) {
    if (detailRequest !== request || props.handleAccess(failure)) return
    detailError.value = messageOf(failure)
  } finally {
    if (detailRequest === request) {
      detailRequest = undefined
      detailLoading.value = false
    }
  }
}

watch([fieldKey, appliedRules], closeMessage, { flush: 'sync' })
onDeactivated(closeMessage)
onBeforeUnmount(closeMessage)

function resetResults() {
  closeMessage()
  results.value = []
  issues.value = []
  cursor.value = undefined
  partial.value = false
  searched.value = false
  applied.value = undefined
  appliedChannels.value = []
}

watch(available, (updated) => {
  const ids = new Set(updated.map((channel) => channel.id))
  if (chosen.value.some((id) => !ids.has(id))) chosen.value = chosen.value.filter((id) => ids.has(id))
  if (appliedChannels.value.some((id) => !ids.has(id))) {
    requestVersion++
    resetResults()
    busy.value = false
    error.value = '频道访问范围已变化，请重新选择频道后查询。'
  }
})

function linkAllowed(link: string) {
  return /^https:\/\/t\.me\/(?:c\/[0-9]+|[a-zA-Z0-9_]+)\/[0-9]+(?:\?single)?$/.test(link)
}

function sourceLink(item: Result, index: number) {
  return expanded.value === index && detail.value ? detail.value.link : item.link
}

function toggleMessage(index: number, reference?: string) {
  if (expanded.value === index) closeMessage()
  else void readMessage(index, reference)
}

async function search(more = false) {
  if (busy.value || !chosen.value.length || !datesValid.value || (more && (!cursor.value || changed.value)))
    return
  const base = query.value
  const next = more ? cursor.value : undefined
  const version = ++requestVersion
  closeMessage()
  if (!more) resetResults()
  appliedChannels.value = base.channels
  busy.value = true
  error.value = ''
  try {
    const page = await api.search({ ...base, cursor: next })
    if (version !== requestVersion) return
    results.value = more ? [...results.value, ...page.items] : page.items
    issues.value = [...new Set([...issues.value, ...page.issues])]
    cursor.value = page.cursor
    partial.value = partial.value || page.partial
    applied.value = JSON.stringify(base)
    searched.value = true
  } catch (failure) {
    if (version !== requestVersion || props.handleAccess(failure)) return
    error.value = messageOf(failure)
    if (failure instanceof ApiError && failure.code === 'CURSOR') cursor.value = undefined
    if (failure instanceof ApiError && failure.code === 'DENIED') resetResults()
  } finally {
    if (version === requestVersion) busy.value = false
  }
}
</script>

<template>
  <div class="workspace-grid">
    <section class="panel search-query" aria-labelledby="query-title">
      <header class="panel-head">
        <div>
          <h2 id="query-title">查询条件</h2>
          <p>可按频道、关键词和日期筛选历史消息。</p>
        </div>
      </header>
      <form class="panel-body" @submit.prevent="search()">
        <fieldset class="mode-field" :disabled="busy">
          <legend class="field-title">查询频道</legend>
          <div class="query-selection">
            <span class="helper">仅可查询已授权且内容未受保护的频道。</span
            ><span class="tag">{{ chosen.length }} / 10</span>
          </div>
          <template v-if="available.length">
            <label v-if="available.length > 6" class="input-search query-filter"
              ><Filter :size="16" /><span class="sr-only">筛选可查询频道</span
              ><input v-model="channelFilter" class="input" type="search" placeholder="查找可查询频道"
            /></label>
            <div class="channel-chip-list">
              <label
                v-for="channel in visible"
                :key="channel.id"
                class="channel-chip"
                :title="channel.original"
              >
                <input
                  v-model="chosen"
                  type="checkbox"
                  :value="channel.id"
                  :disabled="chosen.length >= 10 && !chosen.includes(channel.id)"
                /><span>{{ channel.title }}</span>
              </label>
              <p v-if="!visible.length" class="helper">没有符合条件的频道。</p>
            </div>
          </template>
          <div v-else class="notice query-filter" role="status">
            <Info :size="16" />
            <div>
              {{
                loading
                  ? '正在读取可查询频道…'
                  : channelsError
                    ? '暂时无法读取频道列表。'
                    : '还没有可查询的频道。'
              }}
              <button v-if="!loading" type="button" class="text-button" @click="emit('open-rules')">
                {{ channelsError ? '查看频道列表' : '前往授权' }}
              </button>
            </div>
          </div>
        </fieldset>
        <label class="field"
          ><span class="field-title">关键词 <span class="optional">可选</span></span
          ><input
            v-model="keyword"
            type="search"
            class="input"
            placeholder="留空则查询全部消息"
            maxlength="128"
            :disabled="busy"
        /></label>
        <div class="form-row date-row">
          <label class="field"
            ><span class="field-title">起始日期 <span class="optional">可选</span></span
            ><input v-model="from" class="input" type="date" :disabled="busy"
          /></label>
          <label class="field"
            ><span class="field-title">结束日期 <span class="optional">可选</span></span
            ><input v-model="to" class="input" type="date" :disabled="busy"
          /></label>
        </div>
        <p v-if="!datesValid" class="notice notice-error" role="alert">
          <CircleAlert :size="16" />起始日期不能晚于结束日期。
        </p>
        <label class="field">
          <span class="field-title">每页条数</span>
          <select v-model.number="limit" class="input" :disabled="busy">
            <option :value="10">10 条</option>
            <option :value="20">20 条</option>
            <option :value="30">30 条</option>
          </select>
        </label>
        <button class="button button-block" :disabled="busy || !chosen.length || !datesValid">
          <LoaderCircle v-if="busy" class="spinning" :size="16" /><Search v-else :size="16" />{{
            busy ? '查询中…' : '查询消息'
          }}
        </button>
        <p class="helper">日期和结果时间均使用北京时间。</p>
      </form>
    </section>

    <section class="panel search-results" aria-labelledby="results-title" :aria-busy="busy">
      <header class="panel-head">
        <div>
          <h2 id="results-title">查询结果</h2>
          <p>按发布时间由近到远显示摘要。</p>
        </div>
        <span v-if="searched" class="tag">已找到 {{ results.length }} 条</span>
      </header>
      <div class="panel-body results-body" aria-live="polite">
        <div v-if="error" class="notice notice-error" role="alert"><CircleAlert :size="16" />{{ error }}</div>
        <div v-if="changed" class="notice" role="status">
          <Info :size="16" />查询条件已修改。重新查询后会更新结果。
        </div>
        <div v-if="partial" class="notice notice-warn" role="status">
          <CircleAlert :size="16" />
          <div>
            <strong>部分结果无法读取</strong>
            <ul v-if="issues.length" class="issue-list">
              <li v-for="issue in issues" :key="issue">{{ issue }}</li>
            </ul>
          </div>
        </div>
        <ul v-if="results.length" class="result-list">
          <li v-for="(item, index) in results" :key="item.link + '-' + index" class="result">
            <header>
              <strong>{{ expanded === index && detail ? detail.channel : item.channel }}</strong
              ><time>{{ expanded === index && detail ? detail.time : item.time }}</time>
            </header>
            <p v-if="expanded !== index || !detail">{{ item.excerpt }}</p>
            <div class="result-actions">
              <button
                v-if="item.message_ref && !changed"
                type="button"
                class="button button-secondary button-small"
                :disabled="busy"
                :aria-expanded="expanded === index"
                :aria-controls="expanded === index ? 'query-message-' + index : undefined"
                @click="toggleMessage(index, item.message_ref)"
              >
                <FileText :size="15" />{{ expanded === index ? '收起全文' : '查看全文' }}
              </button>
              <small v-if="demo" class="helper">演示消息</small>
              <a
                v-else-if="linkAllowed(sourceLink(item, index))"
                :href="sourceLink(item, index)"
                target="_blank"
                rel="noopener noreferrer"
              >
                在 Telegram 查看原帖 <ArrowUpRight :size="14" />
              </a>
            </div>
            <div
              v-if="expanded === index"
              :id="'query-message-' + index"
              class="message-detail"
              :aria-busy="detailLoading"
            >
              <p v-if="detailLoading" class="notice" role="status">
                <LoaderCircle :size="16" class="spinning" />正在读取原帖…
              </p>
              <div v-else-if="detailError" class="notice notice-error" role="alert">
                <CircleAlert :size="16" />
                <div>
                  {{ detailError }}
                  <button type="button" class="text-button" @click="readMessage(index, item.message_ref)">
                    重试
                  </button>
                </div>
              </div>
              <template v-else-if="detail">
                <p v-if="detail.text.trim()" class="message-text" dir="auto">{{ detail.text }}</p>
                <p v-else class="helper">这条帖子没有正文或媒体说明。</p>
              </template>
            </div>
          </li>
        </ul>
        <div v-else class="empty">
          <span class="empty-icon"
            ><LoaderCircle v-if="busy" class="spinning" :size="22" /><ClipboardList v-else :size="22"
          /></span>
          <h3>{{ busy ? '正在查询消息' : searched ? '未查到匹配的消息' : '查询结果将在这里显示' }}</h3>
          <p>
            {{
              busy
                ? '读取历史消息可能需要几秒。'
                : searched
                  ? cursor
                    ? '可以继续读取下一页，或调整筛选条件。'
                    : '可以试试其他关键词或放宽日期范围。'
                  : '先在查询条件里选择至少一个频道。'
            }}
          </p>
        </div>
        <button
          v-if="cursor && !changed"
          type="button"
          class="button button-secondary load-more"
          :disabled="busy"
          @click="search(true)"
        >
          <LoaderCircle v-if="busy" class="spinning" :size="16" /><ArrowDown v-else :size="16" />{{
            busy ? '读取中…' : '继续加载'
          }}
        </button>
      </div>
    </section>
  </div>
</template>
