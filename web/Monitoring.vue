<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import {
  Activity,
  ArrowUpRight,
  BellOff,
  ChevronRight,
  CircleAlert,
  Clock,
  Info,
  LoaderCircle,
  Radio,
  Search,
  Send,
  TriangleAlert,
} from 'lucide-vue-next'
import { api, messageOf, type Channel, type Monitor, type Result, type Rule } from './api'

const props = defineProps<{
  channels: Channel[]
  rules: Rule[]
  monitor: Monitor[]
  webhook: boolean
  demo: boolean
  handleAccess: (error: unknown) => boolean
}>()
const emit = defineEmits<{ 'open-rule': [id: string] }>()
const scheduled = computed(() => {
  const channels = new Map(props.channels.map((channel) => [channel.id, channel]))
  const states = new Map(props.monitor.map((state) => [state.id, state]))
  return props.rules
    .filter((rule) => rule.mode !== 'off')
    .map((rule) => ({
      rule,
      channel: channels.get(rule.id),
      state: states.get(rule.id),
    }))
})
const totals = computed(() =>
  scheduled.value.reduce(
    (sum, { state }) => {
      sum.pending += state?.pending ?? 0
      sum.failed += state?.failed ?? 0
      sum.unknown += state?.unknown ?? 0
      return sum
    },
    { pending: 0, failed: 0, unknown: 0 },
  ),
)
const activeHits = ref('')
const hits = ref<Result[]>([])
const hitsError = ref('')
const busy = ref(false)
let sequence = 0
let activeKey = ''
function scope(id: string) {
  const row = scheduled.value.find(({ rule }) => rule.id === id)
  return row && !row.channel?.protected ? JSON.stringify([row.rule, row.channel?.id]) : ''
}
function clearHits() {
  ++sequence
  activeKey = ''
  activeHits.value = ''
  hits.value = []
  hitsError.value = ''
  busy.value = false
}
watch(
  scheduled,
  () => {
    if (activeHits.value && scope(activeHits.value) !== activeKey) clearHits()
  },
  { flush: 'sync' },
)
onDeactivated(clearHits)
onBeforeUnmount(clearHits)

async function loadHits(id: string) {
  // Clear old contents before each permission check, even when refreshing the same row.
  activeKey = scope(id)
  if (!activeKey) return
  activeHits.value = id
  const request = ++sequence
  hits.value = []
  hitsError.value = ''
  busy.value = true
  try {
    const response = await api.hits(id)
    if (request === sequence) hits.value = response.items
  } catch (error) {
    if (request === sequence && !props.handleAccess(error)) hitsError.value = messageOf(error)
  } finally {
    if (request === sequence) busy.value = false
  }
}

function linkAllowed(link: string) {
  return /^https:\/\/t\.me\/(?:c\/[0-9]+|[a-zA-Z0-9_]+)\/[0-9]+(?:\?single)?$/.test(link)
}
const format = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})
function time(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 253402300800
    ? format.format(value * 1000)
    : '暂无记录'
}
function statusText(state?: Monitor) {
  if (props.demo) return '演示规则'
  if (state?.issue || state?.failed) return '需要关注'
  if (state?.unknown) return '投递待确认'
  if (state?.pending) return '等待投递'
  if (state?.lastCheck) return '已检查'
  return '等待检查'
}
</script>

<template>
  <section class="panel monitoring-panel" aria-labelledby="monitor-title">
    <header class="panel-head">
      <div>
        <h2 id="monitor-title">监控与投递状态</h2>
        <p>查看频道的最近命中、检查时间和通知投递状态。开启时不补发旧帖，时间以北京时间显示。</p>
      </div>
      <span class="tag" :class="webhook && !demo ? 'tag-success' : 'tag-warning'"
        ><Radio :size="14" />{{ demo ? '演示环境' : webhook ? '通知通道已配置' : '通知通道待配置' }}</span
      >
    </header>
    <div class="panel-body monitor-body">
      <div v-if="demo" class="notice" role="status">
        <Info :size="16" />演示模式不会将通知发送到外部平台。
      </div>
      <div v-else-if="!webhook" class="notice notice-warn" role="status">
        <Info :size="16" />监控会持续检查，命中可在此查看。配置 Hermes 通知通道后可接收新提醒。
      </div>
      <div v-if="scheduled.length && webhook" class="monitor-metrics" aria-label="投递统计">
        <div>
          <Clock :size="18" /><span>待投递</span><strong>{{ totals.pending }}</strong>
        </div>
        <div>
          <TriangleAlert :size="18" /><span>投递失败</span><strong>{{ totals.failed }}</strong>
        </div>
        <div>
          <Activity :size="18" /><span>投递结果未知</span><strong>{{ totals.unknown }}</strong>
        </div>
      </div>
      <div v-if="scheduled.length" class="monitor-list" aria-label="监控中的频道">
        <article v-for="{ rule, channel, state } in scheduled" :key="rule.id" class="monitor-row">
          <header class="monitor-row-head">
            <div class="monitor-name">
              <span class="channel-avatar" data-tone="sage"><Radio :size="17" /></span>
              <div>
                <h3>{{ rule.alias || channel?.title || '频道 ' + rule.id }}</h3>
                <p>
                  {{ rule.mode === 'all' ? '监控全部更新' : '关键词监控'
                  }}<template v-if="rule.mode === 'keywords' && rule.keywords.length">
                    · {{ rule.keywords.join('、') }}</template
                  >
                </p>
              </div>
            </div>
            <span
              class="tag"
              :class="
                state?.issue || state?.failed
                  ? 'tag-danger'
                  : state?.unknown || state?.pending
                    ? 'tag-warning'
                    : state?.lastCheck
                      ? 'tag-success'
                      : ''
              "
              >{{ statusText(state) }}</span
            >
          </header>
          <dl class="monitor-times">
            <div>
              <dt><Clock :size="14" />最近检查</dt>
              <dd>{{ time(state?.lastCheck) }}</dd>
            </div>
            <div>
              <dt><Search :size="14" />近 24 小时命中</dt>
              <dd>{{ state?.recent ?? 0 }} 条</dd>
            </div>
            <div v-if="webhook">
              <dt><Send :size="14" />最近投递成功</dt>
              <dd>{{ time(state?.lastSent) }}</dd>
            </div>
            <div v-if="webhook">
              <dt><Activity :size="14" />待投递 / 失败 / 未知</dt>
              <dd>{{ state?.pending ?? 0 }} / {{ state?.failed ?? 0 }} / {{ state?.unknown ?? 0 }}</dd>
            </div>
          </dl>
          <div v-if="state?.issue" class="notice notice-warn">
            <CircleAlert :size="16" />{{ state.issue }}
          </div>
          <div class="monitor-actions">
            <button
              type="button"
              class="button button-secondary button-small"
              :disabled="channel?.protected"
              :aria-expanded="activeHits === rule.id"
              @click="activeHits === rule.id ? clearHits() : loadHits(rule.id)"
            >
              <Search :size="15" />{{ activeHits === rule.id ? '收起最近命中' : '查看最近命中' }}
            </button>
            <button
              type="button"
              class="button button-small button-quiet"
              @click="emit('open-rule', rule.id)"
            >
              查看频道规则 <ChevronRight :size="15" />
            </button>
          </div>
          <section
            v-if="activeHits === rule.id"
            class="monitor-hits"
            aria-label="最近命中"
            :aria-busy="busy"
          >
            <div class="monitor-actions">
              <h4 class="subpanel-title">最近命中</h4>
              <button
                type="button"
                class="button button-small button-quiet"
                :disabled="busy"
                @click="loadHits(rule.id)"
              >
                刷新命中
              </button>
            </div>
            <p class="helper">显示近 24 小时内仍可读取的命中，最多 10 条。</p>
            <p v-if="busy" class="notice" role="status">
              <LoaderCircle :size="16" class="spinning" />正在读取命中…
            </p>
            <p v-else-if="hitsError" class="notice notice-error" role="alert">
              <CircleAlert :size="16" />{{ hitsError }}
            </p>
            <ul v-else-if="hits.length" class="result-list">
              <li v-for="item in hits" :key="item.link" class="result">
                <header>
                  <strong>{{ item.channel }}</strong
                  ><time>{{ item.time }}</time>
                </header>
                <p>{{ item.excerpt }}</p>
                <small v-if="demo" class="helper">演示消息</small>
                <a
                  v-else-if="linkAllowed(item.link)"
                  :href="item.link"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  在 Telegram 查看原帖 <ArrowUpRight :size="14" />
                </a>
              </li>
            </ul>
            <p v-else class="notice" role="status"><Info :size="16" />暂无可显示的命中。</p>
          </section>
        </article>
      </div>
      <div v-else class="empty">
        <span class="empty-icon"><BellOff :size="23" /></span>
        <h3>尚未开启频道监控</h3>
        <p>在「频道与规则」中选择全部更新或关键词监控后，这里会显示对应状态。</p>
      </div>
    </div>
  </section>
</template>
