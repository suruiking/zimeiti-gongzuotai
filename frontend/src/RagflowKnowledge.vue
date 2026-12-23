<script setup lang="ts">
import { onMounted, ref } from 'vue'

type Config = { address?: string; dataset_id?: string; dataset_name?: string }
type Dataset = { id: string; name: string }
type Match = { id: string; title: string; content: string }
const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T> }>()
const route = '/customer-service/ragflow'
const config = ref<Config>({})
const address = ref('')
const key = ref('')
const selected = ref('')
const datasets = ref<Dataset[]>()
const question = ref('')
const matches = ref<Match[]>()
const busy = ref(false)
const error = ref('')
const notice = ref('')

function applyConfig(value: Config) {
  config.value = value
  address.value = value.address ?? ''
  selected.value = value.dataset_id ?? ''
  datasets.value = undefined
  key.value = ''
  matches.value = undefined
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = notice.value = ''
  try { await action() }
  catch (err) { error.value = err instanceof Error ? err.message : 'RAGFlow 操作失败。' }
  finally { busy.value = false }
}

function request<T>(suffix: string, method: string, body?: object) {
  return props.api<T>(route + suffix, {
    method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
}

onMounted(() => run(async () => applyConfig(await props.api<Config>(route))))

function loadDatasets() {
  return run(async () => {
    datasets.value = await request<Dataset[]>('/datasets', 'POST', { address: address.value, api_key: key.value })
    selected.value = datasets.value.some(dataset => dataset.id === config.value.dataset_id) ? config.value.dataset_id ?? '' : ''
    if (!datasets.value.length) notice.value = '这个 API Key 没有可访问的知识库。'
  })
}

function saveSelection() {
  return run(async () => {
    applyConfig(await request<Config>('', 'PUT', { address: address.value, api_key: key.value, dataset_id: selected.value }))
    notice.value = '已保存。客服拟稿会检索这个知识库。'
  })
}

function testRetrieval() {
  return run(async () => {
    matches.value = undefined
    matches.value = await request<Match[]>('/test', 'POST', { question: question.value.trim() })
  })
}
</script>

<template>
  <section class="ragflow-settings" aria-labelledby="ragflow-heading">
    <div class="ragflow-heading">
      <div>
        <h2 id="ragflow-heading">RAGFlow 知识库</h2>
        <p>{{ config.dataset_name ? '当前使用 · ' + config.dataset_name : '接入你已有的产品知识库，供客服拟稿时检索。' }}</p>
      </div>
      <button v-if="config.dataset_id" type="button" class="support-link" :disabled="busy"
        @click="run(async () => { applyConfig(await request<Config>('', 'DELETE')); notice = '已断开 RAGFlow。' })">断开</button>
    </div>
    <form class="ragflow-form" @submit.prevent="loadDatasets">
      <label class="field">服务地址<input v-model="address" type="url" required maxlength="500" placeholder="http://127.0.0.1:9380"
        :disabled="busy" @input="datasets = undefined"></label>
      <label class="field">API Key<input v-model="key" type="password" autocomplete="off" maxlength="500"
        :placeholder="config.address === address ? '已保存，留空可沿用' : '输入 RAGFlow API Key'"
        :disabled="busy" @input="datasets = undefined"></label>
      <button class="secondary" :disabled="busy">读取知识库</button>
    </form>
    <form v-if="datasets?.length" class="ragflow-form ragflow-selection" @submit.prevent="saveSelection">
      <label class="field">产品知识库<select v-model="selected" required :disabled="busy">
        <option value="" disabled>请选择知识库</option>
        <option v-for="dataset in datasets" :key="dataset.id" :value="dataset.id">{{ dataset.name }}</option>
      </select></label>
      <button class="support-primary" :disabled="busy || !selected">保存接入</button>
    </form>
    <form v-if="config.dataset_id" class="ragflow-form ragflow-selection" @submit.prevent="testRetrieval">
      <label class="field">检索问题<input v-model="question" required maxlength="500" :disabled="busy" placeholder="例如 WV16 能加工多宽？"></label>
      <button class="secondary" :disabled="busy || !question.trim()">测试检索</button>
    </form>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error" class="field-error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="matches && !matches.length">本次检索没有匹配到资料。</p>
    <ul v-if="matches?.length" class="support-articles">
      <li v-for="match in matches" :key="match.id"><div><strong>{{ match.title }}</strong><p>{{ match.content }}</p></div></li>
    </ul>
  </section>
</template>

<style scoped>
.ragflow-settings { padding: 20px; border-bottom: 1px solid var(--line, #d8e4f2); }
.ragflow-heading, .ragflow-form { display: flex; gap: 12px; justify-content: space-between; flex-wrap: wrap; }
.ragflow-heading { align-items: start; margin-bottom: 12px; }
.ragflow-heading h2 { margin: 0; font-size: 16px; }
.ragflow-settings p { margin: 6px 0 0; overflow-wrap: anywhere; }
.ragflow-form { align-items: end; justify-content: start; }
.ragflow-form .field { flex: 1 1 230px; margin: 0; }
.ragflow-form input, .ragflow-form select { width: 100%; }
.ragflow-selection { margin-top: 12px; }
</style>
