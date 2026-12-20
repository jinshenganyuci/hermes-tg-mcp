<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ArrowRight,
  CircleAlert,
  Fingerprint,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-vue-next'
import { api, messageOf, type Auth } from './api'

const props = defineProps<{
  stage: 'checking' | 'login' | 'authenticated' | 'unavailable'
  auth?: Auth
  notice: string
  serviceError: string
  refreshing: boolean
  refresh: () => Promise<void>
  handleAccess: (error: unknown) => boolean
}>()
const token = ref('')
const apiId = ref('')
const apiHash = ref('')
const password = ref('')
const error = ref('')
const busy = ref(false)
const changeConfig = ref(false)
const state = computed(() => (props.stage === 'authenticated' ? props.auth?.state : props.stage))
const setup = computed(() => state.value === 'setup' || (state.value === 'error' && changeConfig.value))
const qrImage = computed(() => {
  const image = props.auth?.qr
  return image?.startsWith('data:image/png;base64,') ? image : undefined
})

watch(state, () => {
  token.value = ''
  apiId.value = ''
  apiHash.value = ''
  password.value = ''
  error.value = ''
  changeConfig.value = false
})

async function act(action: () => Promise<unknown>, isLogin = false) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
    await props.refresh()
  } catch (failure) {
    if (isLogin || !props.handleAccess(failure)) error.value = messageOf(failure)
  } finally {
    busy.value = false
  }
}

function login() {
  if (token.value.trim()) void act(() => api.login(token.value.trim()), true)
}

function saveSetup() {
  const id = Number(apiId.value.trim())
  const hash = apiHash.value.trim()
  if (
    !/^[0-9]+$/.test(apiId.value.trim()) ||
    !Number.isInteger(id) ||
    id < 1 ||
    id > 2147483647 ||
    !/^[0-9a-f]{32}$/i.test(hash)
  ) {
    error.value = '请输入有效的数字 API ID 和 32 位十六进制 API Hash。'
    return
  }
  void act(async () => {
    await api.setup(id, hash)
    apiHash.value = ''
    apiId.value = ''
    changeConfig.value = false
  })
}

function verifyPassword() {
  if (!password.value) return
  const value = password.value
  password.value = ''
  void act(() => api.password(value))
}

function cancelConfig() {
  changeConfig.value = false
  error.value = ''
  apiId.value = ''
  apiHash.value = ''
}
</script>

<template>
  <main class="frame login-shell">
    <section class="intro-panel" aria-labelledby="welcome-title">
      <p class="overline">Hermes × Telegram</p>
      <h1 id="welcome-title">关注你的频道<span>重要更新，及时收到</span></h1>
      <p>
        从已加入的 Telegram 频道挑选关注内容，在这里查询消息，也可让 Hermes
        将符合规则的更新直接送到已绑定的平台。
      </p>
      <img src="/relay.svg" alt="" class="intro-art" width="560" height="330" />
      <div class="intro-footer">
        <span><ShieldCheck :size="16" /> 按频道授权</span>
        <span><SlidersHorizontal :size="16" /> 自定义监控</span>
        <span><Radio :size="16" /> Hermes 直送</span>
      </div>
    </section>

    <section class="access-panel" aria-labelledby="access-title" :aria-busy="busy || state === 'checking'">
      <template v-if="state === 'login'">
        <div class="access-icon"><Fingerprint :size="24" /></div>
        <div class="access-heading">
          <h2 id="access-title">登录管理台</h2>
          <p>输入部署时配置的管理访问令牌。</p>
        </div>
        <form class="form-stack" @submit.prevent="login">
          <div v-if="notice" class="notice" role="status"><CircleAlert :size="16" />{{ notice }}</div>
          <label class="field">
            <span class="field-title">访问令牌</span>
            <input
              v-model="token"
              class="input"
              name="token"
              type="password"
              placeholder="输入管理访问令牌"
              autocomplete="off"
              spellcheck="false"
              required
              maxlength="256"
              :disabled="busy"
            />
          </label>
          <div v-if="error" class="notice notice-error" role="alert">
            <CircleAlert :size="16" />{{ error }}
          </div>
          <button class="button button-block" :disabled="busy || !token.trim()">
            <LoaderCircle v-if="busy" class="spinning" :size="17" /><span>{{
              busy ? '登录中…' : '登录'
            }}</span
            ><ArrowRight v-if="!busy" :size="16" />
          </button>
        </form>
        <p class="access-note"><LockKeyhole :size="14" /> 仅供已获授权的管理员使用</p>
      </template>

      <template v-else-if="setup">
        <div class="access-icon"><SlidersHorizontal :size="23" /></div>
        <div class="access-heading">
          <h2 id="access-title">配置 Telegram 应用</h2>
          <p>填写 Telegram 应用凭据后，即可使用手机扫码登录。</p>
        </div>
        <form class="form-stack" @submit.prevent="saveSetup">
          <label class="field">
            <span class="field-title">API ID</span>
            <input
              v-model="apiId"
              class="input"
              name="api-id"
              inputmode="numeric"
              placeholder="数字 API ID"
              maxlength="10"
              autocomplete="off"
              required
              :disabled="busy"
            />
          </label>
          <label class="field">
            <span class="field-title">API Hash</span>
            <input
              v-model="apiHash"
              class="input"
              name="api-hash"
              type="password"
              placeholder="32 位 API Hash"
              maxlength="32"
              autocomplete="off"
              spellcheck="false"
              required
              :disabled="busy"
            />
          </label>
          <p class="helper">
            可在 Telegram 官方的
            <a href="https://my.telegram.org/apps" target="_blank" rel="noopener noreferrer">API 开发工具</a>
            中获取。
          </p>
          <div v-if="error" class="notice notice-error" role="alert">
            <CircleAlert :size="16" />{{ error }}
          </div>
          <button class="button button-block" :disabled="busy">
            <LoaderCircle v-if="busy" class="spinning" :size="17" />{{ busy ? '保存中…' : '保存并开始登录'
            }}<ArrowRight v-if="!busy" :size="16" />
          </button>
          <button
            v-if="changeConfig"
            type="button"
            class="button button-quiet"
            :disabled="busy"
            @click="cancelConfig"
          >
            返回
          </button>
        </form>
      </template>

      <template v-else-if="state === 'qr'">
        <div class="access-icon"><QrCode :size="23" /></div>
        <div class="access-heading">
          <h2 id="access-title">扫码连接 Telegram</h2>
          <p>使用已登录 Telegram 的手机完成授权。</p>
        </div>
        <img
          v-if="qrImage"
          :src="qrImage"
          class="qr-image"
          alt="Telegram 登录二维码"
          width="320"
          height="320"
        />
        <div v-else class="notice" role="status">
          <LoaderCircle class="spinning" :size="16" />正在准备二维码…
        </div>
        <ol class="auth-steps">
          <li>打开手机上的 Telegram，进入「设置」。</li>
          <li>选择「设备」，再选择「连接桌面设备」。</li>
          <li>扫描此二维码，按手机上的提示确认。</li>
        </ol>
        <div v-if="auth?.error || error" class="notice notice-error" role="alert">
          <CircleAlert :size="16" />{{ error || auth?.error }}
        </div>
        <button
          type="button"
          class="button button-secondary button-block"
          :disabled="busy"
          @click="act(api.retry)"
        >
          <RefreshCw :size="16" :class="{ spinning: busy }" />重新生成二维码
        </button>
        <p class="access-note"><ShieldCheck :size="14" /> 授权完成后会自动进入管理台。</p>
      </template>

      <template v-else-if="state === 'password'">
        <div class="access-icon"><KeyRound :size="23" /></div>
        <div class="access-heading">
          <h2 id="access-title">完成两步验证</h2>
          <p>输入 Telegram 账号设置的两步验证密码。</p>
        </div>
        <form class="form-stack" @submit.prevent="verifyPassword">
          <label class="field">
            <span class="field-title">两步验证密码</span>
            <input
              v-model="password"
              type="password"
              class="input"
              name="telegram-password"
              placeholder="输入 Telegram 两步验证密码"
              autocomplete="off"
              required
              maxlength="512"
              :disabled="busy"
            />
          </label>
          <div v-if="auth?.error || error" class="notice notice-error" role="alert">
            <CircleAlert :size="16" />{{ error || auth?.error }}
          </div>
          <button class="button button-block" :disabled="busy || !password">
            <LoaderCircle v-if="busy" class="spinning" :size="17" />{{ busy ? '正在验证…' : '验证并继续'
            }}<ArrowRight v-if="!busy" :size="16" />
          </button>
          <button type="button" class="button button-quiet" :disabled="busy" @click="act(api.retry)">
            <RefreshCw :size="15" />重新扫码
          </button>
        </form>
      </template>

      <template v-else>
        <div class="access-icon">
          <CircleAlert v-if="state === 'error' || state === 'unavailable'" :size="23" /><LoaderCircle
            v-else
            class="spinning"
            :size="23"
          />
        </div>
        <div class="access-heading">
          <h2 id="access-title">
            {{
              state === 'error'
                ? 'Telegram 连接异常'
                : state === 'unavailable'
                  ? '暂时无法打开管理台'
                  : state === 'starting'
                    ? '正在连接 Telegram'
                    : '正在检查管理会话'
            }}
          </h2>
          <p>
            {{
              state === 'starting'
                ? '连接成功后将显示二维码或进入管理台。'
                : state === 'checking'
                  ? '正在读取服务状态，请稍候。'
                  : '可重试连接，再检查相关设置。'
            }}
          </p>
        </div>
        <div v-if="error || auth?.error || serviceError" class="notice notice-error" role="alert">
          <CircleAlert :size="16" />{{ error || auth?.error || serviceError }}
        </div>
        <div v-if="state === 'error' || state === 'starting'" class="access-actions">
          <button
            type="button"
            class="button button-secondary button-block"
            :disabled="busy"
            @click="act(api.retry)"
          >
            <RefreshCw :size="16" :class="{ spinning: busy }" />重新连接 Telegram
          </button>
          <button
            v-if="state === 'error'"
            type="button"
            class="button button-quiet"
            :disabled="busy"
            @click="changeConfig = true"
          >
            修改应用凭据
          </button>
        </div>
        <button
          v-if="state === 'unavailable'"
          type="button"
          class="button button-secondary button-block access-retry"
          :disabled="refreshing"
          @click="refresh"
        >
          <RefreshCw :size="16" :class="{ spinning: refreshing }" />重新读取状态
        </button>
      </template>
      <div
        v-if="serviceError && (setup || state === 'qr' || state === 'password')"
        class="notice notice-warn access-retry"
        role="status"
      >
        <CircleAlert :size="16" />{{ serviceError }}
      </div>
    </section>
  </main>
</template>
