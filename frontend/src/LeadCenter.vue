<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { customerContact, customerPlatforms, customerSourcePlatforms, customerWrite, intents, stages, type Customer, type CustomerApi, type CustomerDetails, type CustomerOrigin } from './customerTypes'
import CustomerFields from './CustomerFields.vue'
import { platformIcons } from './platformIcons'

const props = defineProps<{ api: CustomerApi; customerId?: string }>()
const emit = defineEmits<{ source: [origin: CustomerOrigin]; inquiries: []; inbox: []; 'new-customer': []; deleted: [id: string] }>()
const customers = ref<Customer[]>([])
const selected = ref('')
const draft = ref<CustomerDetails>()
const detailPanel = ref<HTMLDialogElement>()
const deleteDialog = ref<HTMLDialogElement>()
const deleteTarget = ref<Customer>()
const deleting = ref(false)
const deleteError = ref('')
const deleteFeedback = ref('')
const addButton = ref<HTMLButtonElement>()
const failedAvatars = ref(new Set<string>())
const query = ref('')
const stage = ref<keyof typeof stages | ''>('')
const platform = ref<keyof typeof customerSourcePlatforms | ''>('')
const dueOnly = ref(false)
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const feedback = ref('')
const active = computed(() => customers.value.find(customer => customer.id === selected.value))
const isDue = (customer: Customer) => !!customer.next_followup_at && !['won', 'closed'].includes(customer.stage) &&
  Date.parse(customer.next_followup_at) <= Date.now()
const due = computed(() => customers.value.filter(isDue).length)
const stageTabs = computed(() => [
  { value: '', label: '全部', count: customers.value.length },
  ...Object.entries(stages).map(([value, label]) => ({ value: value as keyof typeof stages, label,
    count: customers.value.filter(customer => customer.stage === value).length })),
] as const)
const sourcePlatforms = (customer: Customer) => [...new Set([
  ...(customer.profile.source_platform ? [customer.profile.source_platform] : []),
  ...customer.sources.map(source => source.platform),
])]
const searchText = computed(() => query.value.trim().toLowerCase())
const filtered = computed(() => customers.value.filter(customer => (!stage.value || customer.stage === stage.value) &&
  (!platform.value || sourcePlatforms(customer).includes(platform.value)) &&
  (!dueOnly.value || isDue(customer)) &&
  [customer.name, customer.contact, customer.equipment, customer.profile.company, customer.profile.phone, customer.profile.wechat,
    customer.profile.email, ...sourcePlatforms(customer).map(key => customerSourcePlatforms[key])]
    .some(value => value.toLowerCase().includes(searchText.value))))

function resetFilters() {
  query.value = stage.value = platform.value = ''
  dueOnly.value = false
}

function edit(customer?: Customer) {
  feedback.value = ''
  error.value = ''
  selected.value = customer?.id ?? ''
  if (!customer) { draft.value = undefined; return }
  const { name, contact, equipment, intent, stage, next_followup_at, notes, profile } = customer
  draft.value = { name, contact, equipment, intent, stage, next_followup_at, notes, profile: { ...profile } }
}

function closeDetail() {
  if (!saving.value) edit()
}

async function load() {
  loading.value = true
  try {
    customers.value = await props.api<Customer[]>('/customers')
    if (props.customerId) edit(customers.value.find(customer => customer.id === props.customerId))
  } catch (issue) {
    error.value = (issue as Error).message
  } finally { loading.value = false }
}
onMounted(load)
watch(() => props.customerId, id => { if (id) void load() })
watch(selected, id => {
  const dialog = detailPanel.value
  if (id && dialog && !dialog.open) dialog.showModal()
  else if (!id && dialog?.open) dialog.close()
}, { flush: 'post' })

const localDate = computed({
  get: () => {
    const value = draft.value?.next_followup_at
    if (!value) return ''
    const date = new Date(value)
    return new Date(date.valueOf() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
  },
  set: (value: string) => {
    if (draft.value) draft.value.next_followup_at = value ? new Date(value).toISOString() : null
  },
})
function time(value: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '未安排'
}
async function save() {
  if (!draft.value || !active.value || saving.value) return
  saving.value = true
  error.value = feedback.value = ''
  try {
    const customer = await props.api<Customer>('/customers/' + active.value.id, customerWrite('PATCH', draft.value))
    customers.value = [customer, ...customers.value.filter(row => row.id !== customer.id)]
    edit(customer)
    feedback.value = '已保存客户资料'
  } catch (issue) {
    error.value = (issue as Error).message
  } finally { saving.value = false }
}

async function requestDelete(customer: Customer) {
  if (saving.value || deleting.value || loading.value) return
  deleteTarget.value = customer
  deleteError.value = deleteFeedback.value = ''
  await nextTick()
  deleteDialog.value?.showModal()
}

function closeDelete() {
  if (!deleting.value) deleteDialog.value?.close()
}

async function confirmDelete() {
  const target = deleteTarget.value
  if (!target || deleting.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    await props.api<{ ok: boolean }>('/customers/' + target.id, { method: 'DELETE' })
    deleteDialog.value?.close()
    if (selected.value === target.id) edit()
    customers.value = customers.value.filter(customer => customer.id !== target.id)
    emit('deleted', target.id)
    deleteFeedback.value = `已删除「${target.name}」的档案`
    await nextTick()
    addButton.value?.focus()
  } catch (issue) {
    deleteError.value = (issue as Error).message
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <section class="lead-center" aria-labelledby="lead-center-title">
    <header class="lead-heading">
      <h1 id="lead-center-title">线索中心</h1>
      <button ref="addButton" type="button" class="lead-button lead-button-blue" @click="emit('new-customer')">＋ 新增线索</button>
    </header>

    <p v-if="deleteFeedback" class="lead-delete-feedback" role="status">{{ deleteFeedback }}</p>
    <section class="lead-register" aria-label="客户列表">
      <div class="lead-stages" role="group" aria-label="按跟进阶段筛选">
        <button v-for="tab in stageTabs" :key="tab.value" type="button" :aria-pressed="stage === tab.value" @click="stage = tab.value">
          {{ tab.label }} <span v-if="tab.count">{{ tab.count }}</span>
        </button>
      </div>
      <div class="lead-controls">
        <label class="lead-search"><span class="lead-search-icon" aria-hidden="true"></span>
          <input v-model="query" aria-label="搜索客户" type="search" placeholder="搜索姓名、联系方式、设备或平台…" />
        </label>
        <div class="lead-filters">
          <select v-model="platform" aria-label="按平台筛选">
            <option value="">全部平台</option>
            <option v-for="(label, key) in customerSourcePlatforms" :key="key" :value="key">{{ label }}</option>
          </select>
          <button type="button" class="lead-button lead-due-filter" :class="{ 'has-due': due > 0 }" :aria-pressed="dueOnly" @click="dueOnly = !dueOnly">
            跟进到期 <span class="due-count">{{ due }}</span>
          </button>
        </div>
      </div>

      <div class="lead-table" tabindex="0" role="region" aria-label="客户档案表格">
        <table role="table" class="compact-table" aria-label="客户档案">
          <thead role="rowgroup">
            <tr role="row"><th role="columnheader" scope="col">客户 / 设备</th><th role="columnheader" scope="col">联系方式</th><th role="columnheader" scope="col">来源渠道</th><th role="columnheader" scope="col">采购意向</th><th role="columnheader" scope="col">跟进阶段</th><th role="columnheader" scope="col">下次跟进</th><th role="columnheader" scope="col">操作</th></tr>
          </thead>
          <tbody role="rowgroup">
            <tr role="row" v-for="customer in filtered" :key="customer.id" :class="{ 'row-active': selected === customer.id }">
              <th role="rowheader" scope="row" class="compact-primary">
                <div class="lead-person">
                  <img v-if="customer.avatar && !failedAvatars.has(customer.avatar)" class="lead-avatar" :src="customer.avatar" alt="" referrerpolicy="no-referrer" loading="lazy" @error="failedAvatars.add(customer.avatar!)" />
                  <span v-else class="lead-monogram" aria-hidden="true">{{ Array.from(customer.name)[0] }}</span>
                  <div class="lead-person-text">
                    <button type="button" class="customer-name" aria-haspopup="dialog" :disabled="saving" @click="edit(customer)">{{ customer.name }}</button>
                    <small v-if="customer.profile.company || customer.equipment">{{ customer.profile.company || customer.equipment }}</small>
                  </div>
                </div>
              </th>
              <td role="cell" class="lead-contact" data-label="联系方式" :title="customerContact(customer) || undefined">{{ customerContact(customer) || '—' }}</td>
              <td role="cell" data-label="来源渠道">
                <div class="lead-platforms">
                  <template v-for="key in sourcePlatforms(customer)" :key="key">
                    <img v-if="platformIcons[key]" :src="platformIcons[key]" :alt="customerSourcePlatforms[key]" :title="customerSourcePlatforms[key]" />
                    <span v-if="!platformIcons[key] || sourcePlatforms(customer).length === 1" :aria-hidden="Boolean(platformIcons[key])">{{ customerSourcePlatforms[key] }}</span>
                  </template>
                </div>
                <small v-if="customer.sources.length">{{ customer.sources.length }} 个来源</small>
                <span v-else-if="!sourcePlatforms(customer).length">—</span>
              </td>
              <td role="cell" data-label="采购意向"><span class="lead-intent" :class="customer.intent">{{ intents[customer.intent] }}</span></td>
              <td role="cell" data-label="跟进阶段"><span class="lead-stage" :class="customer.stage">{{ stages[customer.stage] }}</span></td>
              <td role="cell" data-label="下次跟进" :class="{ 'lead-overdue': isDue(customer) }"><span v-if="customer.next_followup_at">{{ time(customer.next_followup_at) }}</span><span v-else class="lead-muted">未安排</span><small v-if="isDue(customer)" class="lead-due-badge">已到期</small></td>
              <td role="cell" class="compact-actions">
                <div class="lead-row-actions">
                  <button type="button" class="lead-row-action" :aria-label="'查看档案 ' + customer.name" aria-haspopup="dialog" :disabled="saving" @click="edit(customer)">查看档案 <span aria-hidden="true">›</span></button>
                  <button type="button" class="lead-row-action lead-danger" :aria-label="'删除档案 ' + customer.name" aria-haspopup="dialog" :disabled="loading || saving" @click="requestDelete(customer)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="loading" class="lead-empty" role="status">正在读取客户档案…</div>
      <div v-else-if="error && !active" class="lead-empty">
        <p class="lead-error" role="alert">{{ error }}</p><button type="button" class="lead-button" @click="load">重新加载</button>
      </div>
      <div v-else-if="!customers.length" class="lead-empty">
        <h2>还没有客户档案</h2>
        <p>手动新增客户，或从询盘和私信建立档案。</p>
        <div class="lead-empty-actions">
          <button type="button" class="lead-button" @click="emit('inquiries')">查看询盘</button>
          <button type="button" class="lead-button" @click="emit('inbox')">打开消息中心</button>
        </div>
      </div>
      <div v-else-if="!filtered.length" class="lead-empty">
        <p>没有符合当前条件的客户。</p>
        <button type="button" class="lead-button" @click="resetFilters">清除筛选</button>
      </div>
      <footer v-if="!loading && customers.length" class="lead-count" aria-live="polite">显示 {{ filtered.length }} 位，共 {{ customers.length }} 位客户</footer>
    </section>
  </section>

  <Teleport to="body">
    <dialog ref="detailPanel" class="lead-drawer" aria-labelledby="lead-drawer-title" @cancel.prevent="closeDetail">
      <div v-if="active && draft" class="lead-drawer-layout">
        <header class="drawer-heading">
          <div class="lead-person">
            <img v-if="active.avatar && !failedAvatars.has(active.avatar)" class="lead-avatar" :src="active.avatar" alt="" referrerpolicy="no-referrer" @error="failedAvatars.add(active.avatar!)" />
            <span v-else class="lead-monogram" aria-hidden="true">{{ Array.from(active.name)[0] }}</span>
            <div class="lead-person-text"><h2 id="lead-drawer-title">{{ active.name }}</h2><small>{{ stages[active.stage] }} · {{ active.sources.length }} 个来源</small></div>
          </div>
          <button type="button" class="lead-button drawer-close" aria-label="关闭档案" :disabled="saving" @click="closeDetail">×</button>
        </header>
        <div class="drawer-body">
          <form id="lead-detail-form" class="customer-edit" @submit.prevent="save">
            <h3>客户资料</h3>
            <CustomerFields v-model="draft" compact />
            <h3 class="followup-heading">采购与跟进</h3>
            <div class="detail-fields">
              <label>采购意向<select v-model="draft.intent"><option v-for="(label, value) in intents" :key="value" :value="value">{{ label }}</option></select></label>
              <label>下次跟进<input v-model="localDate" type="datetime-local" /></label>
              <label class="span-two">跟进备注<textarea v-model="draft.notes" maxlength="3000" rows="3" /></label>
            </div>
            <p v-if="error" role="alert" class="lead-error">{{ error }}</p>
          </form>
          <section class="customer-origins">
            <h3>来源记录 <small>{{ active.sources.length }}</small></h3>
            <article v-for="origin in active.sources" :key="origin.kind === 'chat' ? JSON.stringify([origin.platform, origin.account, origin.conversation_id]) : origin.lead_id">
              <div class="origin-head">
                <img :src="platformIcons[origin.platform]" alt="" />
                <strong>{{ customerPlatforms[origin.platform] }}{{ origin.kind === 'chat' ? '私信' : '评论' }}</strong>
                <small>{{ origin.kind === 'chat' ? origin.name : origin.comment_time }}</small>
              </div>
              <p v-if="origin.kind === 'inquiry'">{{ origin.comment }}</p>
              <button type="button" class="lead-button" :disabled="saving" @click="emit('source', origin)">{{ origin.kind === 'chat' ? '返回会话' : '查看原询盘' }}</button>
              <a v-if="origin.kind === 'inquiry' && origin.video_url" :href="origin.video_url" target="_blank" rel="noopener noreferrer">原视频</a>
            </article>
          </section>
        </div>
        <footer class="drawer-footer">
          <button type="button" class="lead-row-action lead-danger drawer-delete" :disabled="saving || loading" @click="requestDelete(active)">删除档案</button>
          <span v-if="feedback" role="status">{{ feedback }}</span>
          <button type="submit" form="lead-detail-form" class="lead-button lead-button-blue" :disabled="saving">{{ saving ? '保存中…' : '保存跟进' }}</button>
        </footer>
      </div>
    </dialog>
    <dialog ref="deleteDialog" class="lead-delete-dialog" aria-labelledby="lead-delete-title" aria-describedby="lead-delete-description" @cancel.prevent="closeDelete">
      <form v-if="deleteTarget" @submit.prevent="confirmDelete">
        <h2 id="lead-delete-title">删除客户档案</h2>
        <p id="lead-delete-description">确定删除「{{ deleteTarget.name }}」的档案？档案资料和跟进记录将被移除，原询盘和会话会保留。</p>
        <p v-if="deleteError" class="lead-error" role="alert">{{ deleteError }}</p>
        <div class="lead-delete-actions">
          <button type="button" class="lead-button" autofocus :disabled="deleting" @click="closeDelete">取消</button>
          <button type="submit" class="lead-button lead-button-danger" :disabled="deleting">{{ deleting ? '正在删除…' : '确认删除' }}</button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.lead-center, .lead-drawer, .lead-delete-dialog {
  --lead-ink: #182c48; --lead-muted: #52657f; --lead-line: #dee6f1;
  --lead-tint: #f5f8fc; --lead-blue: #2255ba; --lead-selected: #edf4ff;
  color: var(--lead-ink);
  font-size: 13px;
}
.lead-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
.lead-heading h1 { font-size: clamp(25px, 3vw, 32px); letter-spacing: -.035em; }
.lead-button {
  min-height: 36px; padding: 6px 12px; border: 1px solid var(--lead-line); border-radius: 7px;
  background: #fff; color: var(--lead-ink); white-space: nowrap; font-weight: 600;
}
.lead-button:hover:not(:disabled), .lead-button[aria-pressed="true"] { background: var(--lead-selected); color: var(--lead-blue); border-color: #b7cced; }
.lead-button-blue { background: var(--lead-blue); color: #fff; border-color: var(--lead-blue); }
.lead-button-blue:hover:not(:disabled) { background: #18459e; color: #fff; border-color: #18459e; }
.lead-register { border: 1px solid var(--lead-line); border-radius: 10px; background: #fff; overflow: hidden; }
.lead-stages { display: flex; flex-wrap: wrap; gap: 4px; padding: 9px 12px; border-bottom: 1px solid var(--lead-line); }
.lead-stages button {
  display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: 6px; background: transparent;
  color: var(--lead-muted); padding: 6px 10px; min-height: 33px; white-space: nowrap;
}
.lead-stages button:hover, .lead-stages button[aria-pressed="true"] { color: var(--lead-blue); background: var(--lead-selected); }
.lead-stages button[aria-pressed="true"] { font-weight: 700; }
.lead-stages span, .due-count { font-variant-numeric: tabular-nums; }
.lead-controls { display: flex; justify-content: space-between; gap: 10px; padding: 11px 12px; }
.lead-search { display: flex; align-items: center; position: relative; width: min(420px, 100%); min-width: 0; }
.lead-search-icon { position: absolute; left: 12px; width: 10px; height: 10px; border: 1.5px solid var(--lead-muted); border-radius: 50%; pointer-events: none; }
.lead-search-icon::after { content: ""; position: absolute; width: 5px; height: 1.5px; top: 7px; left: 6px; background: var(--lead-muted); transform: rotate(45deg); }
.lead-filters { display: flex; flex-wrap: wrap; gap: 8px; }
.lead-center :is(input, select), .lead-drawer :is(input, select, textarea) {
  min-height: 36px; min-width: 0; max-width: 100%; border: 1px solid var(--lead-line); border-radius: 7px;
  padding: 6px 9px; background: #fff; color: var(--lead-ink); font: inherit;
}
.lead-search input { width: 100%; padding-inline-start: 32px; }
.lead-center :focus-visible, .lead-drawer :focus-visible { outline: 2px solid #3974dc; outline-offset: 2px; }
.lead-due-filter { display: inline-flex; align-items: center; gap: 7px; }
.due-count {
  display: inline-grid; place-items: center; min-width: 20px; min-height: 20px;
  padding-inline: 4px; border-radius: 6px; background: #edf1f6; color: #485a72;
}
.lead-due-filter.has-due {
  background: #fff4ec; border-color: #e6ae9b; color: #87361e;
}
.lead-due-filter.has-due:is(:hover, [aria-pressed="true"]) {
  background: #ffe8db; border-color: #bf735b; color: #87361e;
}
.lead-due-filter.has-due .due-count { background: #994329; color: #fff; }
.lead-table { overflow-x: auto; }
table { width: 100%; min-width: 850px; border-collapse: collapse; text-align: left; }
th, td { border-bottom: 1px solid var(--lead-line); padding: 10px 12px; vertical-align: middle; }
thead th { background: var(--lead-tint); border-top: 1px solid var(--lead-line); color: var(--lead-muted); font-size: 12px; font-weight: 650; white-space: nowrap; }
tbody th { font-weight: normal; }
tbody tr:hover, .row-active { background: #f8faff; }
td:last-child, thead th:last-child { text-align: right; }
td small { display: block; margin-top: 3px; color: var(--lead-muted); }
td:nth-last-child(2), .lead-contact { font-variant-numeric: tabular-nums; white-space: nowrap; }
.lead-contact { max-width: 175px; overflow: hidden; text-overflow: ellipsis; }
.lead-person, .lead-platforms { display: flex; align-items: center; gap: 8px; }
.lead-monogram {
  display: grid; place-items: center; flex: 0 0 32px; height: 32px; border: 1px solid #dbe8fc;
  border-radius: 8px; background: var(--lead-selected); color: var(--lead-blue); font-size: 13px; font-weight: 700;
}
.lead-avatar { display: block; flex: 0 0 32px; width: 32px; height: 32px; border-radius: 50%; object-fit: cover; }
.drawer-heading .lead-avatar { flex-basis: 38px; width: 38px; height: 38px; }
.lead-row-actions { display: flex; gap: 12px; align-items: center; justify-content: flex-end; }
.lead-person-text { min-width: 0; overflow-wrap: anywhere; }
.lead-person-text small { display: block; color: var(--lead-muted); margin-top: 3px; }
.customer-name, .lead-row-action { border: 0; padding: 4px 0; color: var(--lead-blue); background: transparent; text-align: start; font-weight: 650; }
.customer-name:hover, .lead-row-action:hover { text-decoration: underline; text-underline-offset: 3px; }
.lead-row-action { white-space: nowrap; }
.lead-row-action span { margin-left: 4px; font-size: 16px; line-height: 1; }
.lead-platforms img, .origin-head img { display: block; width: 17px; height: 17px; border-radius: 4px; }
.lead-intent, .lead-stage { display: inline-flex; align-items: center; padding: 3px 7px; border-radius: 5px; background: #eef2f7; color: #4c607a; font-size: 12px; white-space: nowrap; }
.lead-intent.high { background: #fff0da; color: #854705; }
.lead-intent.medium, .lead-stage.new, .lead-stage.trial, .lead-stage.quoted {
  background: #eef2f7; color: #4c607a;
}
.lead-stage.won { background: #eaf6ee; color: #236743; }
.lead-overdue { color: #87361e; font-weight: 600; }
.lead-overdue .lead-due-badge {
  display: block; width: max-content; padding: 2px 6px; border: 1px solid #e6ae9b; border-radius: 5px;
  background: #fff0e7; color: #87361e; font-size: 11px; font-weight: 700;
}
.lead-error { color: #a12d3c; }
.lead-muted, .lead-count { color: var(--lead-muted); }
.lead-count { padding: 11px 13px; font-size: 12px; }
.lead-empty { display: grid; justify-items: center; gap: 10px; padding: 45px 14px 51px; color: var(--lead-muted); text-align: center; }
.lead-empty h2 { font-size: 16px; color: var(--lead-ink); }
.lead-empty-actions { display: flex; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
.lead-drawer {
  position: fixed; inset: 0 0 0 auto; margin: 0; width: min(100%, 470px); max-width: none; height: 100dvh;
  max-height: none; padding: 0; border: 0; border-left: 1px solid var(--lead-line); background: #fff;
  box-shadow: -12px 0 38px #182c4817; overflow: hidden;
}
.lead-drawer::backdrop { background: #16284542; }
.lead-drawer-layout { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; height: 100%; }
.drawer-heading, .drawer-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 16px 20px; }
.drawer-heading { border-bottom: 1px solid var(--lead-line); }
.drawer-heading h2 { font-size: 19px; }
.drawer-heading .lead-monogram { flex-basis: 38px; height: 38px; font-size: 17px; }
.drawer-close { min-width: 36px; padding: 4px; font-size: 20px; line-height: 1; }
.drawer-body { overflow-y: auto; overscroll-behavior: contain; }
.customer-edit, .customer-origins { padding: 17px 20px; }
.customer-edit h3, .customer-origins h3 { font-size: 14px; margin-bottom: 12px; }
.customer-edit .followup-heading { margin-top: 17px; padding-top: 14px; border-top: 1px solid var(--lead-line); }
.detail-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.detail-fields label { display: grid; gap: 5px; min-width: 0; color: var(--lead-muted); }
.detail-fields textarea { resize: vertical; }
.span-two { grid-column: 1 / -1; }
.lead-error { margin-block: 8px; }
.customer-origins { border-top: 1px solid var(--lead-line); }
.customer-origins h3 small { margin-inline-start: 5px; color: var(--lead-muted); }
.customer-origins article { border-top: 1px solid var(--lead-line); padding-block: 11px; }
.origin-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.origin-head small { margin-inline-start: auto; color: var(--lead-muted); overflow-wrap: anywhere; }
.customer-origins article p { white-space: pre-wrap; overflow-wrap: anywhere; margin-bottom: 10px; }
.customer-origins a { display: inline-block; margin-inline-start: 10px; color: var(--lead-blue); }
.drawer-footer { border-top: 1px solid var(--lead-line); justify-content: flex-end; }
.drawer-footer span { color: #236743; }
.lead-row-action.lead-danger { color: #a12d3c; }
.drawer-delete { margin-inline-end: auto; }
.lead-delete-feedback { margin-bottom: 10px; color: #236743; }
.lead-delete-dialog { width: min(430px, calc(100vw - 32px)); border: 1px solid var(--lead-line); border-radius: 10px; padding: 20px; }
.lead-delete-dialog::backdrop { background: #16284568; }
.lead-delete-dialog p { overflow-wrap: anywhere; }
.lead-delete-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.lead-button.lead-button-danger { background: #a12d3c; border-color: #a12d3c; color: #fff; }
.lead-button.lead-button-danger:hover:not(:disabled) { background: #842030; border-color: #842030; color: #fff; }
@media (max-width: 1100px) {
  table { min-width: 620px; }
  th, td { padding-inline: 8px; }
  .lead-contact { max-width: 108px; }
}
@media (max-width: 540px) {
  .lead-controls { flex-direction: column; }
}
</style>
