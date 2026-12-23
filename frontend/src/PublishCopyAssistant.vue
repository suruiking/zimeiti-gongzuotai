<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'

type Copy = { title: string; description: string }
type Suggestion = Copy & { tags?: string[] }
type Target = { id: string; name: string }
const props = defineProps<{
  copy: Copy
  platform: string
  label: string
  platforms: Target[]
  sources: Record<string, Copy>
  api: <T>(route: string, init?: RequestInit) => Promise<T>
}>()
const emit = defineEmits<{ apply: [copies: Record<string, Suggestion>]; 'open-settings': [] }>()
const dialog = ref<HTMLDialogElement>()
const scope = ref(props.platform)
const context = ref('')
const suggestions = ref<Record<string, Suggestion>>({})
const failures = ref<Record<string, string>>({})
const preview = ref(props.platform)
const addSuggestedTags = ref(false)
const configuration = ref<'checking' | 'ready' | 'missing' | 'unknown'>('checking')
const busy = ref(false)
const error = ref('')
let request: AbortController | undefined

const allTargets = computed(() => [{ id: 'common', name: '通用文案' }, ...props.platforms])
const targets = computed(() => scope.value === 'all' ? allTargets.value : allTargets.value.filter(target => target.id === scope.value))
const hasCopy = (copy?: Copy) => !!(copy?.title.trim() || copy?.description.trim())
function sourceFor(platform: string) {
  if (hasCopy(props.sources[platform])) return props.sources[platform]
  if (hasCopy(props.sources.common)) return props.sources.common
  return props.copy
}
const polishing = computed(() => targets.value.some(target => hasCopy(sourceFor(target.id))))
const actionText = computed(() => hasCopy(props.copy) ? 'AI 润色' : 'AI 生成')
const readyCount = computed(() => Object.keys(suggestions.value).length)
const finishedCount = computed(() => readyCount.value + Object.keys(failures.value).length)
const suggestion = computed(() => suggestions.value[preview.value])
const canGenerate = computed(() => !busy.value && configuration.value !== 'missing' &&
  configuration.value !== 'checking' && (polishing.value || !!context.value.trim()) && targets.value.length > 0)
const canApply = computed(() => !busy.value && readyCount.value > 0 &&
  Object.values(suggestions.value).every(copy => copy.title.trim() && copy.description.trim()))

function resetRequest() {
  request?.abort()
  request = undefined
  busy.value = false
}

function chooseScope(value: string) {
  scope.value = value
  preview.value = value === 'all' ? 'common' : value
  suggestions.value = {}
  failures.value = {}
  error.value = ''
  addSuggestedTags.value = value === 'all'
}

async function open() {
  if (!dialog.value || dialog.value.open) return
  resetRequest()
  chooseScope(props.platform)
  context.value = ''
  configuration.value = 'checking'
  dialog.value.showModal()
  const current = new AbortController()
  request = current
  try {
    const settings = await props.api<{ configured: boolean }>('/ai/settings', { signal: current.signal })
    if (request === current) configuration.value = settings.configured ? 'ready' : 'missing'
  } catch {
    if (request === current) configuration.value = 'unknown'
  }
}

async function generate() {
  if (!canGenerate.value) return
  resetRequest()
  const current = new AbortController()
  request = current
  busy.value = true
  error.value = ''
  suggestions.value = {}
  failures.value = {}
  const jobs = targets.value.map(target => ({
    platform: target.id,
    ...sourceFor(target.id),
    context: context.value.trim(),
  }))
  async function generateOne(body: typeof jobs[number]) {
    try {
      const result = await props.api<Suggestion>('/publish/copy-suggestion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: current.signal,
      })
      if (request === current) suggestions.value[body.platform] = result
    } catch (e) {
      if (request === current) failures.value[body.platform] = (e as Error).message
    }
  }
  try {
    // Bound parallel requests so a batch does not flood the shared AI service.
    for (let index = 0; index < jobs.length && request === current; index += 2) {
      await Promise.all(jobs.slice(index, index + 2).map(generateOne))
    }
    if (request === current && !readyCount.value && scope.value === 'all') error.value = '本次文案生成失败，可以重新生成。'
  } finally {
    if (request === current) busy.value = false
  }
}

function apply() {
  if (!canApply.value) return
  emit('apply', Object.fromEntries(Object.entries(suggestions.value).map(([platform, copy]) => [platform, {
    title: copy.title.trim(),
    description: copy.description.trim(),
    tags: addSuggestedTags.value ? copy.tags : undefined,
  }])))
  dialog.value?.close()
}

function openSettings() {
  dialog.value?.close()
  emit('open-settings')
}

onBeforeUnmount(resetRequest)
</script>

<template>
  <button class="publish-button publish-ai-trigger" type="button" @click="open">{{ actionText }}</button>
  <dialog ref="dialog" class="publish-ai-dialog" aria-labelledby="publish-ai-title" @close="resetRequest">
    <header class="publish-panel-heading">
      <h2 id="publish-ai-title">{{ polishing ? 'AI 润色' : 'AI 生成文案' }}</h2>
    </header>
    <form @submit.prevent="generate">
      <div class="publish-cover-options" role="group" aria-label="生成范围">
        <button class="publish-button" type="button" :aria-pressed="scope === 'common'" :disabled="busy" @click="chooseScope('common')">通用文案</button>
        <button v-if="platform !== 'common'" class="publish-button" type="button" :aria-pressed="scope === platform" :disabled="busy" @click="chooseScope(platform)">{{ label }}文案</button>
        <button class="publish-button" type="button" :aria-pressed="scope === 'all'" :disabled="busy || !platforms.length" @click="chooseScope('all')">一键生成各平台</button>
      </div>
      <p v-if="scope === 'all'" class="publish-help">同时生成通用稿和各平台独立稿，采用后会替换对应版本的标题和简介。</p>
      <label class="field">
        {{ polishing ? '补充素材说明（可选）' : '素材说明' }}
        <textarea v-model="context" rows="3" maxlength="800" :disabled="busy"
          placeholder="例如 床垫围边机试机，拍的是厚面料走边，写得像师傅在讲" />
      </label>
      <p class="publish-help">{{ polishing ? '可以加一句你想要的口吻，例如更口语、像工厂现场介绍。' : '写下视频里拍了什么，也可以指定口吻，例如开头抓人一点。' }}</p>
      <p v-if="configuration === 'missing'" class="field-error" role="status">
        请先在 AI 设置绑定 DeepSeek。
        <button type="button" class="publish-link" @click="openSettings">去 AI 设置</button>
      </p>
      <p v-if="error" class="field-error" role="alert">{{ error }}</p>
      <p v-if="scope === 'all' && (busy || finishedCount)" class="publish-help" role="status">
        已生成 {{ readyCount }} / {{ targets.length }} 份文案<span v-if="Object.keys(failures).length">，{{ Object.keys(failures).length }} 份失败</span>{{ busy ? '，正在生成…' : '' }}
      </p>
      <div v-if="scope === 'all' && (busy || finishedCount)" class="publish-tabs" role="group" aria-label="生成文案预览">
        <button v-for="target in targets" :key="target.id" type="button" :aria-pressed="preview === target.id" @click="preview = target.id">
          {{ target.name }}{{ suggestions[target.id] ? ' ✓' : failures[target.id] ? ' !' : ' …' }}
        </button>
      </div>
      <p v-if="failures[preview]" class="field-error" role="alert">{{ failures[preview] }}</p>
      <fieldset v-if="suggestion" class="publish-ai-preview" :disabled="busy">
        <legend>文案建议</legend>
        <label class="field">建议标题<input v-model="suggestion.title" maxlength="100" /></label>
        <label class="field">建议简介<textarea v-model="suggestion.description" rows="5" maxlength="2000" /></label>
        <ul v-if="suggestion.tags?.length" class="publish-topic-list" aria-label="建议话题">
          <li v-for="tag in suggestion.tags" :key="tag">#{{ tag }}</li>
        </ul>
      </fieldset>
      <label v-if="Object.values(suggestions).some(copy => copy.tags?.length)" class="publish-ai-tag-option">
        <input v-model="addSuggestedTags" type="checkbox" :disabled="busy" /> 同时添加各版本的建议话题
      </label>
      <div class="dialog-actions">
        <button type="button" class="publish-button" @click="dialog?.close()">关闭</button>
        <button type="submit" class="publish-button" :class="{ 'is-primary': !readyCount }" :disabled="!canGenerate">
          {{ busy ? '正在生成…' : configuration === 'checking' ? '正在检查配置…' : finishedCount ? '重新生成' : scope === 'all' ? '生成通用及各平台文案' : polishing ? '生成润色建议' : '生成建议' }}
        </button>
        <button v-if="readyCount" type="button" class="publish-button is-primary" :disabled="!canApply" @click="apply">
          {{ scope === 'all' ? '采用 ' + readyCount + ' 份文案' : addSuggestedTags ? '采用文案并添加话题' : '采用标题和简介' }}
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.publish-ai-tag-option { display: flex; align-items: center; gap: 7px; margin-top: 12px; font-size: 13px; }
.publish-ai-tag-option input { width: auto; }
</style>
