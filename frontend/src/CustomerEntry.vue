<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import CustomerFields from './CustomerFields.vue'
import { blankCustomer, customerContact, customerPlatforms, customerWrite, stages, type Customer, type CustomerApi, type CustomerEntryPoint } from './customerTypes'
import { platformIcons } from './platformIcons'

type ConversationInfo = { owner: string; notes: string }
const props = defineProps<{ api: CustomerApi; source?: CustomerEntryPoint }>()
const emit = defineEmits<{ close: []; view: [id: string] }>()
const dialog = ref<HTMLDialogElement>()
const createTitle = ref<HTMLElement>()
const current = ref<Customer | null>(null)
const customers = ref<Customer[]>([])
const draft = ref(blankCustomer(props.source))
const creating = ref(!props.source)
const match = ref('')
const lookup = ref('')
const loading = ref(Boolean(props.source))
const saving = ref(false)
const ready = ref(!props.source)
const error = ref('')
const noteMessage = ref('')
const conversation = ref<ConversationInfo>({ owner: '', notes: '' })
const initialConversation = ref<ConversationInfo | null>(null)
const noteChanged = computed(() => initialConversation.value && (conversation.value.owner !== initialConversation.value.owner ||
  conversation.value.notes !== initialConversation.value.notes))
const linked = computed(() => {
  const entry = props.source
  if (!entry) return false
  return current.value?.sources.some(origin => entry.kind === 'inquiry'
    ? origin.kind === 'inquiry' && origin.lead_id === entry.lead_id
    : origin.kind === 'chat' && origin.platform === entry.platform &&
      origin.account === entry.account && origin.conversation_id === entry.conversation_id) ?? false
})
const options = computed(() => customers.value.filter(customer => customer.id === match.value ||
  [customer.name, customerContact(customer), customer.equipment].some(value => value.toLowerCase().includes(lookup.value.trim().toLowerCase()))))

onMounted(async () => {
  dialog.value?.showModal()
  const source = props.source
  if (!source) return
  try {
    const [resolved, info] = await Promise.all([
      props.api<Customer | null>('/customers/resolve', customerWrite('POST', { source })),
      source.kind === 'chat' ? props.api<ConversationInfo>('/customers/conversation-info', customerWrite('POST', source)) : undefined,
    ])
    current.value = resolved
    if (info) {
      conversation.value = { ...info }
      initialConversation.value = info
      draft.value.profile.owner = info.owner
    }
    ready.value = true
    if (!resolved) customers.value = await props.api<Customer[]>('/customers')
  } catch (issue) {
    error.value = (issue as Error).message
  } finally {
    loading.value = false
  }
})

async function startCreate() {
  match.value = ''
  draft.value.profile.owner = conversation.value.owner
  creating.value = true
  await nextTick()
  createTitle.value?.focus()
}

function cancelCreate() {
  if (props.source) creating.value = false
  else emit('close')
}

async function saveNote() {
  if (saving.value || !noteChanged.value || props.source?.kind !== 'chat') return
  saving.value = true
  error.value = noteMessage.value = ''
  try {
    const info = await props.api<ConversationInfo>('/customers/conversation-info', customerWrite('PUT', { source: props.source, ...conversation.value }))
    initialConversation.value = info
    conversation.value = { ...info }
    noteMessage.value = '会话资料已保存'
  } catch (issue) {
    error.value = (issue as Error).message
  } finally {
    saving.value = false
  }
}

async function save(details = false) {
  if (saving.value || !ready.value || (details && !draft.value.name.trim())) return
  saving.value = true
  error.value = ''
  try {
    const source = props.source
    const record = source
      ? await props.api<Customer>('/customers/link', customerWrite('POST', {
        source, customer_id: current.value?.id || match.value || null, details: details ? draft.value : undefined,
      }))
      : await props.api<Customer>('/customers', customerWrite('POST', draft.value))
    emit('view', record.id)
  } catch (issue) {
    error.value = (issue as Error).message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <dialog ref="dialog" class="customer-dialog" :class="{ 'customer-sidebar': !creating }" aria-labelledby="customer-entry-title" @cancel.prevent="saving || emit('close')">
    <template v-if="creating">
      <form class="customer-layout" @submit.prevent="save(true)">
        <header>
          <h2 id="customer-entry-title" ref="createTitle" tabindex="-1">新增客户线索</h2>
          <button type="button" class="entry-button close" aria-label="关闭" :disabled="saving" @click="cancelCreate">×</button>
        </header>
        <div class="customer-body">
          <CustomerFields v-model="draft" :lock-platform="Boolean(source)" :lock-account="source?.kind === 'chat'" />
          <p v-if="error" class="customer-error" role="alert">{{ error }}</p>
        </div>
        <footer>
          <button type="button" class="entry-button" :disabled="saving" @click="cancelCreate">取消</button>
          <button type="submit" class="entry-button accent" :disabled="saving || !draft.name.trim()">{{ saving ? '正在保存…' : '保存客户' }}</button>
        </footer>
      </form>
    </template>
    <div v-else class="customer-layout">
      <header>
        <h2 id="customer-entry-title">客户资料</h2>
        <button type="button" class="entry-button close" aria-label="关闭" :disabled="saving" @click="emit('close')">×</button>
      </header>
      <div class="customer-body sidebar-body">
        <div v-if="source" class="customer-person">
          <img v-if="source.kind === 'chat' && source.avatar" :src="source.avatar" alt="" referrerpolicy="no-referrer" />
          <span v-else class="monogram" aria-hidden="true">{{ Array.from(source.name)[0] }}</span>
          <div><strong>{{ source.name }}</strong><small><img :src="platformIcons[source.platform]" alt="" />{{ customerPlatforms[source.platform] }}</small></div>
        </div>
        <p v-if="loading" role="status">正在查询客户资料…</p>
        <p v-if="error" class="customer-error" role="alert">{{ error }}</p>
        <form v-if="source?.kind === 'chat' && initialConversation" class="sidebar-section" @submit.prevent="saveNote">
          <label>会话负责人<input v-model="conversation.owner" maxlength="100" placeholder="未分配" /></label>
          <label>内部备注<textarea v-model="conversation.notes" maxlength="3000" rows="4" placeholder="仅在本工作台可见" /></label>
          <div class="note-actions"><small v-if="noteMessage" role="status">{{ noteMessage }}</small><button class="entry-button" :disabled="saving || !noteChanged">保存会话资料</button></div>
        </form>
        <section v-if="ready" class="sidebar-section">
          <h3>客户档案</h3>
          <div v-if="current" class="customer-card">
            <strong>{{ current.name }}</strong><span>{{ stages[current.stage] }} · {{ current.sources.length }} 个来源</span>
            <small v-if="customerContact(current)">{{ customerContact(current) }}</small>
          </div>
          <p v-else>未建立客户档案</p>
          <div class="archive-actions">
            <button v-if="current && linked" class="entry-button accent" @click="emit('view', current.id)">查看客户档案</button>
            <button v-else-if="current" class="entry-button accent" :disabled="saving" @click="save()">关联到此档案</button>
            <button v-else class="entry-button accent" :disabled="saving" @click="startCreate">＋ 建立客户档案</button>
          </div>
          <details v-if="!current && customers.length" class="existing">
            <summary>关联已有客户</summary>
            <label>查找客户<input v-model="lookup" type="search" placeholder="姓名、联系方式或设备" /></label>
            <label>已有档案<select v-model="match"><option value="">请选择</option><option v-for="customer in options" :key="customer.id" :value="customer.id">{{ customer.name }}{{ customerContact(customer) ? ' · ' + customerContact(customer) : '' }}</option></select></label>
            <button class="entry-button" :disabled="saving || !match" @click="save()">关联客户</button>
          </details>
        </section>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.customer-dialog { width: min(680px, calc(100vw - 28px)); max-height: calc(100dvh - 28px); border: 1px solid #d5e2f3; border-radius: 12px; color: #172f4b; padding: 0; overflow: hidden; }
.customer-dialog::backdrop { background: #14254061; }
.customer-sidebar { position: fixed; inset: 0 0 0 auto; margin: 0; width: min(390px, 100%); height: 100dvh; max-height: none; border-radius: 12px 0 0 12px; }
.customer-layout { display: flex; flex-direction: column; max-height: inherit; }
.customer-sidebar .customer-layout { height: 100%; }
header, footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 13px 20px; border-bottom: 1px solid #e1eaf6; }
header { background: #f6f9fd; }
footer { border-top: 1px solid #e1eaf6; border-bottom: 0; justify-content: flex-end; }
.customer-body { min-height: 0; overflow-y: auto; padding: 17px 20px; overscroll-behavior: contain; }
h2, h3, p { margin: 0; }
h2 { font-size: 18px; }
h3 { font-size: 14px; }
.entry-button { min-height: 36px; border: 1px solid #d5e2f3; border-radius: 6px; padding: 5px 11px; background: #fff; color: #24446a; font-weight: 650; }
.entry-button:hover:not(:disabled) { border-color: #9eb9e6; }
.entry-button.accent { background: #2255ba; border-color: #2255ba; color: #fff; }
.entry-button.close { width: 35px; padding: 0; font-size: 20px; font-weight: 400; }
.customer-person { display: flex; align-items: center; gap: 10px; padding-bottom: 17px; }
.customer-person > img, .monogram { width: 42px; height: 42px; border-radius: 50%; object-fit: cover; }
.monogram { display: grid; place-items: center; background: #edf4ff; color: #2255ba; font-weight: 700; }
.customer-person small { display: flex; align-items: center; gap: 4px; margin-top: 4px; }
.customer-person small img { width: 15px; height: 15px; border-radius: 3px; }
.sidebar-section { display: grid; gap: 10px; padding: 15px 0; border-top: 1px solid #e1eaf6; }
.sidebar-section label { display: grid; gap: 5px; color: #45607d; font-size: 13px; }
.sidebar-section :is(input, textarea, select) { width: 100%; min-height: 36px; border: 1px solid #d5e2f3; border-radius: 6px; padding: 6px 8px; background: #fff; color: #172f4b; }
.sidebar-section textarea { resize: vertical; }
.note-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.customer-card { display: grid; gap: 5px; padding: 11px; background: #f2f7ff; border-radius: 7px; }
.customer-card span, small, .sidebar-section p { color: #526d8b; }
.existing { color: #45607d; font-size: 13px; }
.existing summary { cursor: pointer; }
.existing :is(label, button) { margin-top: 8px; }
.customer-error { color: #a33037; margin-top: 8px; }
</style>
