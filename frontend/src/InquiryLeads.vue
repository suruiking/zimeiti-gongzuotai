<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import InquirySearch from './InquirySearch.vue'
import InquiryAvatar from './InquiryAvatar.vue'
import { groupInquiryComments, inquiryAccountKey } from './inquiryGroups'
import type { InquiryChatTarget } from './inquiryGroups'
import type { CustomerEntryPoint } from './customerTypes'
import { platformIcons } from './platformIcons'

const sources = { own: '自家作品', competitor: '同行作品', other: '其他来源' }
const platforms = { douyin: '抖音', wechat: '微信视频号' }
const statuses = { pending: '待跟进', contacted: '已联系', closed: '已关闭' }
type Source = keyof typeof sources
type LeadPlatform = keyof typeof platforms
type Status = keyof typeof statuses
type LeadInput = {
  video_url: string; video_title: string; publisher: string; source: Source
  equipment: string; commenter: string; comment: string; comment_time: string; reason: string
}
type Lead = LeadInput & {
  id: string; platform: LeadPlatform; status: Status; follow_up: string; updated_at: string; commenter_profile_url: string | null
  commenter_avatar_url?: string | null
  work_id?: string | null
}
type ImportResult = { added: number; duplicates: number; updated_links?: number; updated_avatars?: number }

const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T>; focusId?: string }>()
const emit = defineEmits<{ 'configure-ai': []; 'open-inbox': [lead: InquiryChatTarget]; 'open-customer': [source: CustomerEntryPoint]; 'focus-finished': [] }>()
const leads = ref<Lead[]>([])
const loading = ref(true)
const loadError = ref('')
const feedback = ref('')
const showSearch = ref(false)
const platformFilter = ref<LeadPlatform | ''>('')
const sourceFilter = ref<Source | ''>('')
const statusFilter = ref<Status | ''>('pending')
const equipmentFilter = ref('')
const dialog = ref<HTMLDialogElement>()
const mode = ref<'import' | 'manual' | 'follow-up' | 'delete'>('import')
const activeLead = ref<Lead>()
const busy = ref(false)
const dialogError = ref('')
const importText = ref('')
const manual = ref(blankLead())
const followUp = ref({ source: 'other' as Source, status: 'pending' as Status, follow_up: '' })

const dialogTitles = { import: '导入询盘', manual: '手动新增询盘', 'follow-up': '记录跟进', delete: '删除询盘' }
const equipmentOptions = computed(() => [...new Set(leads.value.map(lead => lead.equipment))].sort())
const filteredLeads = computed(() => leads.value.filter(lead =>
  (!platformFilter.value || lead.platform === platformFilter.value) &&
  (!sourceFilter.value || lead.source === sourceFilter.value) &&
  (!statusFilter.value || lead.status === statusFilter.value) &&
  (!equipmentFilter.value || lead.equipment === equipmentFilter.value)))
const leadGroups = computed(() => groupInquiryComments(filteredLeads.value, lead => inquiryAccountKey(lead) ?? lead.id))
const relatedComments = computed(() => {
  const active = activeLead.value
  const key = active && inquiryAccountKey(active)
  return key ? leads.value.filter(lead => inquiryAccountKey(lead) === key) : []
})

function blankLead(): LeadInput {
  return {
    video_url: '', video_title: '', publisher: '', source: 'other', equipment: '',
    commenter: '', comment: '', comment_time: '', reason: '',
  }
}

function write(method: 'POST' | 'PATCH', body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

async function loadLeads() {
  loading.value = true
  loadError.value = ''
  try { leads.value = await props.api<Lead[]>('/leads') }
  catch (error) { loadError.value = (error as Error).message }
  finally { loading.value = false }
}

function openDialog(next: typeof mode.value, lead?: Lead) {
  mode.value = next
  dialogError.value = ''
  feedback.value = ''
  activeLead.value = lead
  if (next === 'import') importText.value = ''
  if (next === 'manual') manual.value = blankLead()
  if (next === 'follow-up' && lead) {
    followUp.value = { source: lead.source, status: lead.status, follow_up: lead.follow_up }
  }
  dialog.value?.showModal()
}

watch([() => props.focusId, loading], ([id, pending]) => {
  if (!id || pending) return
  const lead = leads.value.find(item => item.id === id)
  if (lead) openDialog('follow-up', lead)
  else feedback.value = '这条原询盘已从列表移除。客户档案仍保留来源内容。'
  emit('focus-finished')
}, { flush: 'post' })

function readImport() {
  let payload
  try { payload = JSON.parse(importText.value.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '')) }
  catch { throw new Error('无法读取 JSON，请重新复制 Skill 输出的完整内容。') }
  const items = Array.isArray(payload) ? payload : payload?.leads
  if (!Array.isArray(items) || !items.length || items.length > 200) {
    throw new Error('每次可导入 1 到 200 条询盘。')
  }
  return items
}

async function submit() {
  if (busy.value) return
  busy.value = true
  dialogError.value = ''
  try {
    if (mode.value === 'delete' && activeLead.value) {
      const id = activeLead.value.id
      await props.api<{ ok: boolean }>(`/leads/${id}`, { method: 'DELETE' })
      leads.value = leads.value.filter(lead => lead.id !== id)
      if (!equipmentOptions.value.includes(equipmentFilter.value)) equipmentFilter.value = ''
      feedback.value = '已删除这条询盘。'
    } else if (mode.value === 'follow-up' && activeLead.value) {
      const saved = await props.api<Lead>(`/leads/${activeLead.value.id}`, write('PATCH', followUp.value))
      leads.value = leads.value.map(lead => lead.id === saved.id ? saved : lead)
      feedback.value = '已保存跟进记录。'
    } else {
      const items = mode.value === 'manual' ? [manual.value] : readImport()
      const result = await props.api<ImportResult>('/leads/import', write('POST', { leads: items }))
      await importFeedback(result)
    }
    dialog.value?.close()
  } catch (error) {
    dialogError.value = (error as Error).message
  } finally {
    busy.value = false
  }
}

function resetFilters() {
  platformFilter.value = ''
  sourceFilter.value = ''
  statusFilter.value = ''
  equipmentFilter.value = ''
}

async function importFeedback(result: ImportResult) {
  await loadLeads()
  feedback.value = `已新增 ${result.added} 条，跳过重复 ${result.duplicates} 条。`
  if (result.updated_links) feedback.value += `已为 ${result.updated_links} 条线索补充原视频链接。`
  if (result.updated_avatars) feedback.value += `已为 ${result.updated_avatars} 条线索补充头像。`
}

onMounted(loadLeads)
</script>

<template>
  <section class="leads" aria-labelledby="inquiry-page-title">
    <header class="directory-heading">
      <h1 id="inquiry-page-title">询盘线索</h1>
      <div class="directory-actions">
        <button type="button" class="directory-button" @click="openDialog('manual')">手动新增</button>
        <button type="button" class="directory-button" @click="openDialog('import')">导入询盘</button>
        <button type="button" class="directory-button strong" :aria-expanded="showSearch" aria-controls="inquiry-search" @click="showSearch = !showSearch">{{ showSearch ? '收起搜索' : '搜索作品评论' }}</button>
      </div>
    </header>
    <div v-show="showSearch" id="inquiry-search" class="inquiry-search-panel">
      <InquirySearch :api="props.api" :source-labels="sources" :platform-labels="platforms"
        @imported="importFeedback" @avatars-refreshed="loadLeads" @configure-ai="emit('configure-ai')" />
    </div>
    <p v-if="feedback" class="notice" role="status">{{ feedback }}</p>
    <div class="directory-panel">
      <div class="directory-toolbar">
        <div class="directory-actions">
          <select v-model="platformFilter" aria-label="筛选询盘平台">
            <option value="">全部平台</option>
            <option v-for="(label, value) in platforms" :key="value" :value="value">{{ label }}</option>
          </select>
          <select v-model="sourceFilter" aria-label="筛选来源">
            <option value="">全部来源</option>
            <option v-for="(label, value) in sources" :key="value" :value="value">{{ label }}</option>
          </select>
          <select v-model="equipmentFilter" aria-label="筛选设备">
            <option value="">全部设备</option>
            <option v-for="equipment in equipmentOptions" :key="equipment">{{ equipment }}</option>
          </select>
          <select v-model="statusFilter" aria-label="筛选跟进状态">
            <option value="">全部状态</option>
            <option v-for="(label, value) in statuses" :key="value" :value="value">{{ label }}</option>
          </select>
        </div>
      </div>
      <div v-if="loadError" class="directory-empty">
        <p role="alert">{{ loadError }}</p><button type="button" class="directory-button" @click="loadLeads">重新加载</button>
      </div>
      <p v-else-if="loading" class="directory-empty" role="status">正在读取询盘线索…</p>
      <div v-else-if="!filteredLeads.length" class="directory-empty">
        <h2>{{ leads.length ? '没有符合当前条件的询盘' : '还没有询盘线索' }}</h2>
        <button v-if="leads.length" type="button" class="directory-button" @click="resetFilters">查看全部询盘</button>
        <p v-else>搜索作品评论、导入询盘或手动录入一条留言。</p>
      </div>
      <template v-else>
        <div class="directory-scroll" role="region" aria-label="询盘列表" tabindex="0">
          <table role="table" class="inquiry-table compact-table" aria-label="询盘线索">
            <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">询盘原文</th><th role="columnheader" scope="col">设备 / 来源</th><th role="columnheader" scope="col">跟进状态</th><th role="columnheader" scope="col">操作</th></tr></thead>
            <tbody role="rowgroup" v-for="group in leadGroups" :key="group.key">
              <tr role="row" v-if="group.comments.length > 1" class="inquiry-group"><th role="columnheader" scope="rowgroup" colspan="4">{{ group.comments[0]?.commenter }} 在同一作品下的 {{ group.comments.length }} 条留言</th></tr>
              <tr role="row" v-for="lead in group.comments" :key="lead.id" class="lead-row">
                <td role="cell" class="inquiry-text compact-primary">
                  <blockquote>{{ lead.comment }}</blockquote>
                  <div class="inquiry-meta">
                    <InquiryAvatar :name="lead.commenter" :url="lead.commenter_avatar_url" />
                    <a v-if="lead.commenter_profile_url" class="directory-link" :href="lead.commenter_profile_url" target="_blank" rel="noopener noreferrer" :aria-label="'查看留言人主页 ' + lead.commenter">{{ lead.commenter }}</a>
                    <span v-else>{{ lead.commenter }}</span>
                    <span v-if="lead.comment_time">{{ lead.comment_time }}</span>
                  </div>
                  <p v-if="lead.reason" class="inquiry-reason">{{ lead.reason }}</p>
                </td>
                <td role="cell" class="inquiry-source" data-label="设备 / 来源">
                  <strong>{{ lead.equipment }}</strong>
                  <div class="inquiry-meta"><span class="directory-platform"><img :src="platformIcons[lead.platform]" alt="" />{{ platforms[lead.platform] }}</span><span>{{ sources[lead.source] }}</span></div>
                  <p v-if="lead.publisher" class="inquiry-reason">{{ lead.publisher }}</p>
                  <a v-if="lead.video_url" class="directory-link" :href="lead.video_url" target="_blank" rel="noopener noreferrer" :title="lead.video_title || undefined">查看原视频</a>
                  <p v-else-if="lead.video_title" class="inquiry-reason">{{ lead.video_title }}</p>
                </td>
                <td role="cell" class="inquiry-followup" data-label="跟进状态">
                  <span class="lead-status" :data-status="lead.status">{{ statuses[lead.status] }}</span>
                  <p v-if="lead.follow_up" class="inquiry-reason">{{ lead.follow_up }}</p>
                </td>
                <td role="cell" class="inquiry-row-actions compact-actions">
                  <div class="directory-actions">
                    <button v-if="lead.platform === 'douyin'" type="button" class="directory-link" @click="emit('open-inbox', lead)">抖音消息</button>
                    <button type="button" class="directory-link" @click="emit('open-customer', { kind: 'inquiry', lead_id: lead.id, name: lead.commenter, platform: lead.platform, equipment: lead.equipment })">客户资料</button>
                    <button type="button" class="directory-link" @click="openDialog('follow-up', lead)">记录跟进</button>
                    <button type="button" class="directory-link danger" @click="openDialog('delete', lead)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer class="directory-foot" aria-live="polite">显示 {{ filteredLeads.length }} 条，共 {{ leads.length }} 条</footer>
      </template>
    </div>
  </section>

  <dialog ref="dialog" class="lead-dialog" aria-labelledby="lead-dialog-title" @cancel="busy && $event.preventDefault()">
    <form @submit.prevent="submit">
      <h2 id="lead-dialog-title">{{ dialogTitles[mode] }}</h2>
      <template v-if="mode === 'import'">
        <p>请 Skill 输出「工作台导入 JSON」，再把整段结果粘贴到下面。</p>
        <label class="field">询盘 JSON
          <textarea v-model="importText" rows="8" required placeholder='{ "leads": [ … ] }' spellcheck="false" />
        </label>
      </template>
      <template v-else-if="mode === 'manual'">
        <label class="field">抖音作品链接
          <input v-model="manual.video_url" type="url" required maxlength="2000" placeholder="https://www.douyin.com/video/…" />
        </label>
        <div class="lead-form-pair">
          <label class="field">来源<select v-model="manual.source">
            <option v-for="(label, value) in sources" :key="value" :value="value">{{ label }}</option>
          </select></label>
          <label class="field">设备<input v-model="manual.equipment" required maxlength="100" /></label>
          <label class="field">留言账号<input v-model="manual.commenter" required maxlength="100" /></label>
          <label class="field">留言时间<input v-model="manual.comment_time" maxlength="100" placeholder="例如 2 年前" /></label>
        </div>
        <label class="field">评论原文<textarea v-model="manual.comment" rows="3" required maxlength="2000" /></label>
        <label class="field">判断理由<textarea v-model="manual.reason" rows="2" maxlength="1000" /></label>
      </template>
      <template v-else-if="mode === 'delete'">
        <p v-if="activeLead" class="lead-delete-preview">{{ activeLead.commenter }} · {{ activeLead.comment }}</p>
        <p>删除后，这条询盘及其跟进备注将永久移除。</p>
      </template>
      <template v-else>
        <p v-if="activeLead">{{ activeLead.equipment }} · {{ activeLead.commenter }}</p>
        <div v-if="relatedComments.length > 1" class="lead-related">
          <strong>同一作品下的 {{ relatedComments.length }} 条留言</strong>
          <ul>
            <li v-for="lead in relatedComments" :key="lead.id">
              <blockquote>{{ lead.comment }}</blockquote>
              <span class="data-meta">{{ lead.comment_time }}<template v-if="lead.reason"> · {{ lead.reason }}</template></span>
              <span v-if="lead.id === activeLead?.id" class="data-meta"> · 本次跟进记录</span>
            </li>
          </ul>
        </div>
        <div class="lead-form-pair">
          <label class="field">来源<select v-model="followUp.source">
            <option v-for="(label, value) in sources" :key="value" :value="value">{{ label }}</option>
          </select></label>
          <label class="field">跟进状态<select v-model="followUp.status">
            <option v-for="(label, value) in statuses" :key="value" :value="value">{{ label }}</option>
          </select></label>
        </div>
        <label class="field">跟进备注<textarea v-model="followUp.follow_up" rows="4" maxlength="3000" /></label>
      </template>
      <p v-if="dialogError" class="field-error" role="alert">{{ dialogError }}</p>
      <div class="lead-dialog-actions">
        <button type="button" class="secondary" :disabled="busy" @click="dialog?.close()">取消</button>
        <button v-if="mode === 'delete'" class="danger-primary" type="submit" :disabled="busy">
          {{ busy ? '正在删除…' : '确认删除' }}
        </button>
        <button v-else class="primary" type="submit" :disabled="busy">{{ busy ? '正在保存…' : mode === 'import' ? '导入询盘' : '保存' }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.inquiry-search-panel, .leads > .notice { margin-bottom: 12px; }
.inquiry-table { min-width: 630px; }
.inquiry-table .inquiry-group th { padding-block: 7px; background: #edf4ff; color: #345582; font-size: 12px; }
.inquiry-text { width: 42%; min-width: 165px; overflow-wrap: anywhere; }
.inquiry-source { width: 24%; min-width: 135px; overflow-wrap: anywhere; }
.inquiry-followup { min-width: 94px; overflow-wrap: anywhere; }
.inquiry-text blockquote { margin: 0; color: var(--directory-ink); font-weight: 700; font-size: 14px; white-space: pre-wrap; }
.inquiry-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 8px; margin-top: 4px; color: var(--directory-muted); font-size: 12px; }
.inquiry-meta .directory-link { padding-block: 1px; font-size: inherit; }
.inquiry-reason { margin-top: 5px; color: var(--directory-muted); font-size: 12px; line-height: 1.55; white-space: pre-wrap; }
.lead-status { display: inline-block; padding: 3px 7px; border-radius: 5px; background: #eef2f7; color: #4c607a; white-space: nowrap; font-size: 12px; }
.lead-status[data-status="pending"] { background: #fff0da; color: #854705; }
.lead-status[data-status="contacted"] { background: #eaf6ee; color: #236743; }
.inquiry-row-actions .directory-actions { gap: 4px 11px; }
.lead-dialog-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.lead-dialog { width: min(590px, calc(100% - 32px)); max-height: calc(100dvh - 32px); overflow-y: auto; }
.lead-delete-preview { overflow-wrap: anywhere; white-space: pre-wrap; }
.lead-related { padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: #f3f8fa; overflow-wrap: anywhere; }
.lead-related ul { margin: 6px 0 0; padding-inline-start: 18px; }
.lead-related li + li { margin-top: 7px; }
.lead-related blockquote { margin: 0; white-space: pre-wrap; font-size: 14px; }
.lead-dialog-actions { justify-content: flex-end; margin-top: 18px; }
.lead-form-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 12px; }
@media (max-width: 540px) { .lead-form-pair { grid-template-columns: minmax(0, 1fr); } }
</style>
