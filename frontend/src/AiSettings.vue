<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

type Settings = { configured: boolean; source: 'environment' | 'workbench' | null; model: string }

const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T> }>()
const emit = defineEmits<{ 'open-inquiries': [] }>()
const settings = ref<Settings>()
const keyInput = ref('')
const busy = ref<'load' | 'bind' | 'remove' | null>('load')
const error = ref('')
const message = ref('')
const status = computed(() => !settings.value ? (busy.value === 'load' ? '正在检查…' : '状态未知')
  : settings.value.source === 'environment' ? '已从系统配置读取'
  : settings.value.configured ? '已绑定' : '未绑定')

async function load() {
  busy.value = 'load'
  error.value = ''
  try { settings.value = await props.api<Settings>('/ai/settings') }
  catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = null }
}

async function bind() {
  if (busy.value || !keyInput.value.trim()) return
  busy.value = 'bind'
  error.value = ''
  message.value = ''
  try {
    settings.value = await props.api<Settings>('/ai/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: keyInput.value.trim() }),
    })
    keyInput.value = ''
    message.value = '已验证并保存 API Key。'
  } catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = null }
}

async function remove() {
  if (busy.value) return
  busy.value = 'remove'
  error.value = ''
  message.value = ''
  try {
    settings.value = await props.api<Settings>('/ai/settings', { method: 'DELETE' })
    keyInput.value = ''
    message.value = settings.value.configured ? '已移除本机保存的 Key，现使用系统配置。' : '已移除本机保存的 Key。'
  } catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = null }
}

onMounted(load)
</script>

<template>
  <section class="panel ai-panel" aria-labelledby="deepseek-heading">
    <div class="section-heading provider-heading">
      <div>
        <h2 id="deepseek-heading">DeepSeek</h2>
        <p v-if="settings" class="data-meta">{{ settings.model }}</p>
      </div>
      <span class="status connection-status" :data-connected="settings?.configured" role="status">{{ status }}</span>
    </div>
    <form class="key-form" @submit.prevent="bind">
      <label class="field">
        {{ settings?.configured ? '更换 API Key' : 'API Key' }}
        <input v-model="keyInput" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
          maxlength="512" required :disabled="busy !== null" placeholder="粘贴 DeepSeek API Key" />
      </label>
      <div class="key-actions">
        <button type="submit" class="primary" :disabled="busy !== null || !keyInput.trim()">
          {{ busy === 'bind' ? '正在验证…' : '验证并保存' }}
        </button>
        <button v-if="settings?.source === 'workbench'" type="button" class="text-button danger" :disabled="busy !== null" @click="remove">
          移除本机保存的 Key
        </button>
      </div>
    </form>
    <p v-if="error" class="field-error" role="alert">
      {{ error }}
      <button v-if="!settings" type="button" class="text-button" :disabled="busy !== null" @click="load">重试</button>
    </p>
    <p v-if="message" class="data-meta" role="status">{{ message }}</p>
    <button v-if="settings?.configured" type="button" class="text-button inquiries-link" @click="emit('open-inquiries')">
      前往询盘线索
    </button>
  </section>
</template>

<style scoped>
.ai-panel { max-width: 620px; }
.provider-heading { padding-bottom: 14px; margin-bottom: 12px; border-bottom: 1px solid var(--line); }
.connection-status { flex-shrink: 0; }
.connection-status[data-connected="true"] { background: #e2f0e7; color: #245a35; }
.key-form { display: grid; gap: 12px; }
.key-form .field { margin-top: 0; }
.key-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; }
.key-actions .text-button, .inquiries-link { font-size: 13px; }
.inquiries-link { margin-top: 18px; }
</style>
