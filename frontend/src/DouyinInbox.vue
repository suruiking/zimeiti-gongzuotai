<script setup lang="ts">
import { useInboxFollowup, type SendCheck } from './inboxFollowup'
import { computed, ref, onUnmounted, onMounted, watch, reactive, nextTick } from 'vue'
import type { InquiryChatTarget } from './inquiryGroups'
import type { CustomerChat } from './customerTypes'
import { platformIcons } from './platformIcons'
import { useInboxPane } from './inboxPane'

type Row = { id?: string | null; index: number; name: string; preview: string; time: string; unread: string | null; avatar?: string }
type History = { conversation: Row; status: string; model_verified?: boolean; messages: { id?: string; text: string; time: string; kind: string; direction?: string; status?: string; image_url?: string }[] }
type Snapshot = { state: 'ready'; account: string; observed_at: string; unread_badge: string | null; conversations: Row[]; history: History | null }
type ReplySuggestion = { reply: string; references: { id: string; title: string }[]; ragflow_status?: string }
type Handoff = { reason: string; task: string; customer_message: string; sent_reply: string }
type Ack = { id: string; action: string; status: string; conversation_id?: string; timing?: { prepare_ms: number; receipt_ms: number } }
const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T>; lead?: InquiryChatTarget; chat?: CustomerChat }>()
const emit = defineEmits<{ 'open-customer-service': []; 'open-customer': [source: CustomerChat] }>()
const { inboxRoot, showingThread, changePane } = useInboxPane()
const data = ref<Snapshot>()
const busy = ref(false)
const notice = ref('')
const search = ref('')
const unreadOnly = ref(false)
const replyOnly = ref(false)
const followup = useInboxFollowup()
const checkScope = computed(() => followup.key(data.value?.account, displayHistory.value?.conversation.id))
const pendingCheck = computed(() => followup.awaiting.get(checkScope.value))
let sendCheck: SendCheck | undefined
const live = ref(false)
const session = ref('')
const binding = ref('')
const draft = ref('')
const sending = ref(false)
const selectedRow = ref<Row>()
const chatJump = ref<CustomerChat>()
const awaitingChat = ref(false)
const inquiry = ref<InquiryChatTarget>()
const leadState = ref<'waiting' | 'opening' | 'unavailable' | 'linked'>()
const leadConversation = ref('')
const leadAccount = ref('')
let openingInquiry: InquiryChatTarget | undefined
const historyCache = reactive(new Map<string, History>())
const failedImages = ref(new Set<string>())
const rowKey = (row?: Row) => row?.id || row?.name || ''
const displayHistory = computed(() => {
  const actual = data.value?.history
  if (chatJump.value) return undefined
  if (inquiry.value) return leadState.value === 'linked' && data.value?.account === leadAccount.value &&
    actual?.conversation.id === leadConversation.value ? actual : undefined
  if (!selectedRow.value || rowKey(actual?.conversation) === rowKey(selectedRow.value)) return actual
  return historyCache.get(rowKey(selectedRow.value)) ?? { conversation:selectedRow.value, status:'loading', messages:[] }
})
const activeBinding = computed(() => displayHistory.value && rowKey(displayHistory.value.conversation) === rowKey(data.value?.history?.conversation) ? binding.value : '')
const draftScope = computed(() => JSON.stringify([data.value?.account, rowKey(displayHistory.value?.conversation)]))
const currentMessage = computed(() => displayHistory.value?.messages.at(-1)?.id)
const canDraftReply = computed(() => displayHistory.value?.messages.some(item =>
  item.kind === 'message' && item.text.trim() && (item.direction === 'inbound' || item.status === 'sent')))
const conversationId = computed(() => displayHistory.value?.conversation.id)
const handoffs = ref<Record<string, Handoff>>({})
const activeHandoff = computed(() => conversationId.value ? handoffs.value[conversationId.value] : undefined)
async function resumeReception() {
  const id = conversationId.value
  const account = data.value?.account
  if (!id || !account) return
  try {
    await props.api('/customer-service/handoffs/' + encodeURIComponent(id), { method: 'DELETE' })
    if (data.value?.account === account) delete handoffs.value[id]
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '恢复自动接待失败。'
  }
}
const customerSource = computed<CustomerChat | undefined>(() => {
  const history = displayHistory.value
  return history?.model_verified && history.conversation.id && data.value?.account ? {
    kind: 'chat', platform: 'douyin', account: data.value.account,
    conversation_id: history.conversation.id, name: history.conversation.name, avatar: history.conversation.avatar,
  } : undefined
})
const generatingReply = ref(false)
const replyError = ref('')
const suggestion = ref<ReplySuggestion>()
const references = ref<ReplySuggestion['references']>([])
const ragflowNote = ref('')
let replyRequest = 0

watch([draftScope, currentMessage], () => {
  replyRequest++
  generatingReply.value = false
  replyError.value = ''
  suggestion.value = undefined
  references.value = []
  ragflowNote.value = ''
}, { flush: 'sync' })

async function generateReply() {
  const account = data.value?.account
  const conversation_id = conversationId.value
  const last_message_id = currentMessage.value
  if (!account || !conversation_id || !last_message_id || !activeBinding.value || sending.value || generatingReply.value) return
  const request = ++replyRequest
  const originalDraft = draft.value
  generatingReply.value = true
  replyError.value = ''
  suggestion.value = undefined
  references.value = []
  try {
    const reply = await props.api<ReplySuggestion>('/customer-service/draft', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account, conversation_id, last_message_id }),
    })
    if (request !== replyRequest) return
    if (!live.value || !activeBinding.value) {
      replyError.value = '会话已断开，请连接后重新生成。'
      return
    }
    ragflowNote.value = reply.ragflow_status === 'unavailable' ? 'RAGFlow 暂不可用，本次草稿未使用该知识库。'
      : reply.ragflow_status === 'no-match' ? 'RAGFlow 未匹配到相关资料。' : ''
    if (!originalDraft.trim() && draft.value === originalDraft && !sending.value) {
      draft.value = reply.reply
      references.value = reply.references
    } else {
      suggestion.value = reply
    }
  } catch (error) {
    if (request === replyRequest) replyError.value = error instanceof Error ? error.message : '生成回复失败，请重试。'
  } finally {
    if (request === replyRequest) generatingReply.value = false
  }
}

function applySuggestion() {
  if (!suggestion.value || sending.value || !activeBinding.value) return
  draft.value = suggestion.value.reply
  references.value = suggestion.value.references
  suggestion.value = undefined
}
const messageList = ref<HTMLElement>()
watch(() => [rowKey(displayHistory.value?.conversation), displayHistory.value?.messages.at(-1)?.id, displayHistory.value?.messages.length], async (next, previous) => {
  const element = messageList.value
  const followLatest = next[0] !== previous?.[0] || !element || element.scrollHeight - element.scrollTop - element.clientHeight < 100
  await nextTick()
  if (followLatest && messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
})
const drafts = new Map<string,string>()
watch(draftScope, (next, previous) => {
  if (previous) drafts.set(previous, draft.value)
  draft.value = drafts.get(next) ?? ''
})
let stream: EventSource | undefined
let commandId = ''
let earlyAck: Ack | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let retry: ReturnType<typeof setTimeout> | undefined
const connecting = ref(false)
async function login() {
  disconnect()
  busy.value = true
  try {
    await props.api('/inbox/douyin/prepare-login', {method:'POST'})
    connect()
  } catch (e) { notice.value = e instanceof Error ? e.message : '打开登录失败' }
  finally { busy.value = false }
}
function disconnect() {
  followup.uncertain(sendCheck)
  sendCheck = undefined
  clearTimeout(retry)
  localStorage.removeItem('douyin-live-enabled')
  connecting.value = false
  stream?.close()
  stream = undefined
  live.value = false
  session.value = ''
  binding.value = ''
  clearTimeout(timer)
  sending.value = false
  commandId = ''
  earlyAck = undefined
  if (leadState.value === 'opening') leadState.value = 'unavailable'
}
function connect() {
  disconnect()
  localStorage.setItem('douyin-live-enabled', '1')
  connecting.value = true
  notice.value = '正在连接抖音消息…'
  stream = new EventSource('/api/inbox/douyin/live')
  stream.onmessage = event => {
    const value = JSON.parse(event.data)
    if (value.type === 'connected') session.value = value.session
    if (value.type === 'login-required') {
      notice.value = value.state === 'verification'
        ? '请在 ego lite 完成抖音安全验证并交还控制，工作台会自动继续。'
        : '请在 ego lite 扫码登录抖音并交还控制，工作台会自动继续。'
    }
    if (value.type === 'snapshot') {
      if (connecting.value || data.value?.account !== value.account) {
        handoffs.value = {}
        void props.api<Record<string, Handoff>>('/customer-service/handoffs').then(result => {
          if (data.value?.account === value.account) handoffs.value = { ...result, ...handoffs.value }
        }).catch(() => {})
      }
      if (connecting.value) notice.value = ''
      connecting.value = false
      live.value = true
      if (data.value?.account !== value.account) { historyCache.clear(); failedImages.value.clear(); selectedRow.value = undefined; drafts.clear(); draft.value = '' }
      if (value.history?.status === 'loaded') historyCache.set(rowKey(value.history.conversation), value.history)
      data.value = value
      const history = (value as Snapshot).history
      if (history?.status === 'loaded' && history.model_verified) {
        const verified = followup.observe(followup.key(value.account, history.conversation.id), history.messages, message => message.status === 'sent')
        if (verified?.key === checkScope.value && verified.text === draft.value.trim()) {
          draft.value = ''
          notice.value = '已在抖音原会话核对到这条消息。'
        }
      }
      binding.value = value.binding
      if (notice.value === '正在连接抖音消息…' || notice.value === '正在加载会话…') notice.value = ''
    }
    if (value.type === 'auto-handoff' && data.value?.account === value.account) {
      handoffs.value[value.conversation_id] = {
        reason: value.reason, task: value.task, customer_message: value.customer_message, sent_reply: value.sent_reply,
      }
    }
    if (value.type === 'ack' && value.client_build !== 'auto-greeting' && sending.value) {
      if (value.id === commandId) handleAck(value)
      else if (!commandId) earlyAck = value
    }
    if (value.type === 'error') {
      disconnect()
      notice.value = errors[value.state] ?? '连接中断，请重新连接。'
      if (value.state === 'disconnected') retry = setTimeout(connect, 10000)
    }
  }
  stream.onerror = () => { disconnect(); notice.value = '连接中断，10 秒后重连。'; retry = setTimeout(connect, 10000) }
}
function handleAck(value: Ack) {
  clearTimeout(timer)
  sending.value = false
  commandId = ''
  if (value.action === 'open-lead') {
    if (inquiry.value !== openingInquiry || leadState.value !== 'opening') return
    leadConversation.value = value.conversation_id ?? ''
    leadState.value = leadConversation.value ? 'linked' : 'unavailable'
    notice.value = leadConversation.value ? '' : value.status === 'lead-account-changed'
      ? '抖音登录账号已变化，请重新连接后重试。'
      : '抖音未打开可核对的私信会话，可以打开留言人主页查看。'
    return
  }
  if (value.action === 'send') {
    if (value.status === 'unknown') followup.uncertain(sendCheck)
    if (value.status === 'sent') {
      if (sendCheck?.key) followup.needsReply.delete(sendCheck.key)
      if (draft.value.trim() === sendCheck?.text) draft.value = ''
    }
    sendCheck = undefined
  }
  notice.value = value.status === 'changed' && value.action === 'send'
    ? '未提交。当前账号或会话尚未就绪，请重新选择会话后发送。'
    : ({ sent: value.timing ? `抖音已接受。本地准备 ${value.timing.prepare_ms} 毫秒，平台回执 ${value.timing.receipt_ms} 毫秒。对方送达尚未确认。` : '抖音已接受，对方送达尚未确认。', selected: '', 'draft-present': '未提交。抖音原会话里有未发送的草稿，请先处理该草稿。', changed: '会话有变化，请重新选择后操作。', unknown: '发送结果待核实，请查看抖音原会话后再决定是否重发。' } as Record<string,string>)[value.status] ?? '操作结束'
}
async function action(body: {action: string; binding?: string; text?: string; conversation?: Row; account?: string; lead_id?: string}) {
  if (sending.value || (body.action === 'send' && (pendingCheck.value || !body.text?.trim()))) return
  if (body.action === 'send') sendCheck = followup.begin(checkScope.value, body.text ?? '', displayHistory.value?.messages)
  const actionSession = session.value
  sending.value = true
  commandId = ''
  earlyAck = undefined
  if (body.action === 'send') notice.value = '正在发送…'
  try {
    const result = await props.api<{id:string}>(`/inbox/douyin/live/${session.value}/command`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({
        ...body, client_sent_at: Date.now(), client_build: 'inbox-20261201-timing',
      }),
    })
    if (session.value !== actionSession) return
    commandId = result.id
    const queuedAck = earlyAck as Ack | undefined
    if (queuedAck?.id === result.id) { handleAck(queuedAck); return }
    timer = setTimeout(() => {
      sending.value = false
      commandId = ''
      if (body.action === 'open-lead' && inquiry.value === openingInquiry) leadState.value = 'unavailable'
      followup.uncertain(sendCheck)
      sendCheck = undefined
      notice.value = body.action === 'send' ? '' : '操作未完成，请重试。'
    }, body.action === 'open-lead' ? 60000 : 15000)
  } catch (e) {
    if (session.value !== actionSession) return
    followup.uncertain(sendCheck)
    sendCheck = undefined
    sending.value = false
    if (body.action === 'open-lead' && inquiry.value === openingInquiry) leadState.value = 'unavailable'
    notice.value = e instanceof Error ? e.message : '操作失败'
  }
}

function openInquiry(lead: InquiryChatTarget) {
  void changePane(true)
  chatJump.value = undefined
  awaitingChat.value = false
  inquiry.value = lead
  selectedRow.value = undefined
  leadConversation.value = ''
  leadState.value = lead.commenter_profile_url ? 'waiting' : 'unavailable'
  notice.value = lead.commenter_profile_url ? '正在准备打开这条询盘的私信…' : '这条询盘缺少留言人主页，暂时无法定位私信。'
  if (lead.commenter_profile_url && !live.value && !connecting.value) connect()
}
watch(() => props.lead, lead => { if (lead) openInquiry(lead) })
watch([leadState, live, connecting, session, () => data.value?.account, sending], () => {
  if (leadState.value !== 'waiting' || !inquiry.value || !live.value || connecting.value || !session.value || !data.value?.account || sending.value) return
  leadState.value = 'opening'
  openingInquiry = inquiry.value
  leadAccount.value = data.value.account
  notice.value = '正在抖音打开留言人的私信…'
  void action({ action: 'open-lead', account: data.value.account, lead_id: inquiry.value.id })
}, { flush: 'post' })

watch(() => props.chat, target => {
  if (!target) return
  void changePane(true)
  chatJump.value = target
  awaitingChat.value = true
  inquiry.value = selectedRow.value = undefined
  leadState.value = undefined
  if (!live.value && !connecting.value) connect()
})
watch([awaitingChat, connecting, live, session, data, sending], () => {
  const target = chatJump.value
  if (!awaitingChat.value || !target || !data.value || connecting.value || !live.value || !session.value || sending.value) return
  awaitingChat.value = false
  if (data.value.account !== target.account) {
    notice.value = '请切换到原抖音账号，再从线索中心打开这段会话。'
    return
  }
  const row = data.value.conversations.find(item => item.id === target.conversation_id)
  if (row) select(row)
  else notice.value = '这段会话暂未出现在当前账号的可见会话列表。'
}, { flush: 'post' })

function select(row: Row) {
  if (sending.value) return
  void changePane(true)
  if (!live.value || !session.value) {
    notice.value = '连接正在恢复，请连接完成后选择会话。'
    if (!connecting.value) connect()
    return
  }
  binding.value = ''
  chatJump.value = undefined
  awaitingChat.value = false
  inquiry.value = undefined
  leadState.value = undefined
  selectedRow.value = row
  notice.value = '正在加载会话…'
  void action({action:'select', conversation:row})
}
onMounted(() => { if (localStorage.getItem('douyin-live-enabled') === '1') connect() })
onUnmounted(() => {
  const enabled = localStorage.getItem('douyin-live-enabled')
  disconnect()
  if (enabled) localStorage.setItem('douyin-live-enabled', enabled)
})
const rows = computed(() => data.value?.conversations.filter(c => (c.name + c.preview).includes(search.value.trim()) && (!replyOnly.value || followup.needsReply.has(followup.key(data.value?.account, c.id))) && (!unreadOnly.value || c.unread !== null)) ?? [])
const errors: Record<string,string> = {
  'ego-start-failed': 'ego lite 消息连接提前退出。请关闭错误弹窗，重新打开 ego lite 后再连接。',
  'ego-start-timeout': 'ego lite 没有返回抖音会话。请检查 ego lite 是否有错误弹窗，然后重新连接。',
  login: '请在 ego lite 完成登录或验证，再点击同步。',
  'account-unavailable': '未识别到抖音号，请检查 ego lite 的登录状态。',
  'account-changed': '登录账号已切换，请重新同步。',
  'list-unavailable': '抖音消息列表尚未加载，请重试。',
}
async function sync(row?: Row) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const result = await props.api<Snapshot | { state: string }>('/inbox/douyin/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(row ? { account: data.value?.account, conversation: row } : {}),
    })
    if (!('conversations' in result)) {
      data.value = undefined
      notice.value = errors[result.state] ?? '读取失败，请重试。'
      return
    }
    data.value = result
    if (row && !result.history) notice.value = '会话列表有更新，请重新选择。'
  } catch (e) { notice.value = e instanceof Error ? e.message : '同步失败，请重试。' }
  finally { busy.value = false }
}
function badge(value: string) { return value === 'dot' ? '未读' : value + ' 未读' }
</script>

<template>
  <div ref="inboxRoot" class="message-center" :class="{ 'showing-thread': showingThread }" :aria-busy="busy">
    <header class="inbox-toolbar">
      <div class="account-chip"><img :src="platformIcons.douyin" class="platform-mark" alt="" /><div><strong>{{ data ? '抖音账号' : '接入抖音账号' }}</strong><span>{{ data?.account || '登录后同步私信会话' }}</span></div></div>
      <div class="toolbar-actions">
        <span class="connection" role="status"><i :class="{ online: live && !connecting }"></i>{{ connecting ? '连接中' : live ? '消息已连接' : '未连接' }}</span>
        <button v-if="!live && !connecting" class="connect-button" :disabled="busy" @click="connect">连接抖音</button>
        <details class="account-menu"><summary>账号管理 <span aria-hidden="true">⌄</span></summary><div class="account-popover"><button v-if="live" class="add-account" :disabled="busy || sending" @click="login">管理账号登录</button><button v-if="live || connecting" class="disconnect-button" @click="disconnect">断开连接</button><small>点击会话会同步已读状态</small></div></details>
      </div>
    </header>
    <div class="inbox">
      <section class="threads" aria-label="会话列表" tabindex="-1">
        <header class="thread-heading"><h2>会话 <span>{{ data?.conversations.length ?? 0 }}</span></h2><span class="channel-label">抖音私信</span></header>
        <p v-if="notice && !showingThread" class="notice mobile-list-notice" role="status">{{ notice }}</p>
        <div class="search-box"><span aria-hidden="true">⌕</span><input v-model="search" type="search" aria-label="搜索客户或消息" placeholder="搜索客户或消息"></div>
        <div class="thread-filters" aria-label="会话筛选"><button :class="{ selected: !unreadOnly && !replyOnly }" :aria-pressed="!unreadOnly && !replyOnly" @click="unreadOnly = false; replyOnly = false">全部私信</button><button :class="{ selected: unreadOnly }" :aria-pressed="unreadOnly" @click="unreadOnly = true; replyOnly = false">未读</button><button type="button" :class="{ selected: replyOnly }" :aria-pressed="replyOnly" @click="unreadOnly = false; replyOnly = true">待回复</button></div>
        <div class="thread-list">
          <button v-for="r in rows" :key="r.id || r.index" class="thread" :class="{ active: rowKey(displayHistory?.conversation) === rowKey(r) }" :disabled="busy || sending" @click="select(r)">
            <span class="contact-avatar"><img v-if="r.avatar" :src="r.avatar" alt="" referrerpolicy="no-referrer" @error="r.avatar = ''"><template v-else>{{ r.name.slice(0,1) }}</template><span class="platform-mini">抖</span></span>
            <span class="thread-copy"><span class="thread-top"><strong>{{ r.name }}</strong><time>{{ r.time }}</time></span><span class="preview">{{ r.preview || '暂无消息预览' }}</span></span>
            <small v-if="r.id && handoffs[r.id]" class="channel-pill">待人工</small>
            <small v-if="followup.awaiting.has(followup.key(data?.account, r.id))" class="channel-pill">发送待核实</small>
            <b v-if="r.unread" class="unread">{{ r.unread === 'dot' ? '•' : r.unread }}</b>
          </button>
          <div v-if="!rows.length" class="list-empty">{{ search ? '没有匹配的会话' : replyOnly ? '已同步的聊天记录中暂无待回复会话' : unreadOnly ? '暂无未读会话' : data ? '暂无可见会话' : '连接账号后显示会话' }}</div>
        </div>
        <footer v-if="data"><span>{{ data.unread_badge ? badge(data.unread_badge) : '已同步可见会话' }}</span><time>{{ new Date(data.observed_at).toLocaleTimeString() }}</time></footer>
      </section>
      <section class="history" aria-label="聊天记录">
        <header class="chat-heading">
          <button type="button" class="inbox-back" @click="changePane(false)">返回会话</button>
          <span v-if="displayHistory" class="header-avatar"><img v-if="displayHistory.conversation.avatar" :src="displayHistory.conversation.avatar" alt="" referrerpolicy="no-referrer"><template v-else>{{ displayHistory.conversation.name.slice(0,1) }}</template></span>
          <div class="chat-title"><h2>{{ displayHistory?.conversation.name || '聊天记录' }}</h2><p>{{ displayHistory ? '抖音私信' : '选择联系人开始沟通' }}</p></div>
          <button v-if="customerSource" type="button" class="secondary" @click="emit('open-customer', customerSource)">客户资料</button>
          <span v-if="activeHandoff" class="handoff-badge">待人工</span>
          <span v-if="displayHistory" class="channel-pill">私信</span>
        </header>
        <section v-if="activeHandoff" class="handoff-panel" aria-label="人工交接">
          <div class="handoff-header">
            <strong role="status">{{ activeHandoff.task || activeHandoff.reason }}</strong>
            <button type="button" class="reply-button" @click="resumeReception">恢复自动接待</button>
          </div>
          <dl class="handoff-details">
            <template v-if="activeHandoff.task"><dt>交接原因</dt><dd>{{ activeHandoff.reason }}</dd></template>
            <template v-if="activeHandoff.customer_message"><dt>客户原话</dt><dd>{{ activeHandoff.customer_message }}</dd></template>
            <template v-if="activeHandoff.sent_reply"><dt>已提交抖音</dt><dd>{{ activeHandoff.sent_reply }}</dd></template>
          </dl>
        </section>
        <p v-if="pendingCheck" class="notice" role="status">
          发送待核实。请查看抖音原会话，核对「{{ pendingCheck.text }}」是否出现。
          <button type="button" class="reply-button" @click="followup.awaiting.delete(checkScope); notice = ''">我已核对</button>
        </p>
        <p v-else-if="notice" class="notice" role="status">{{ notice }}
          <button v-if="inquiry?.commenter_profile_url && leadState === 'unavailable'" type="button" class="reply-button" :disabled="sending" @click="openInquiry(inquiry)">重试打开</button>
        </p>
        <p v-if="inquiry" class="notice">
          <strong>询盘 · {{ inquiry.commenter }}</strong>　{{ inquiry.comment }}
          <a v-if="inquiry.video_url" :href="inquiry.video_url" target="_blank" rel="noopener noreferrer">查看原视频</a>
          <a v-if="leadState === 'unavailable' && inquiry.commenter_profile_url" :href="inquiry.commenter_profile_url" target="_blank" rel="noopener noreferrer">打开留言人主页</a>
        </p>
        <div ref="messageList" class="message-list">
          <template v-if="displayHistory?.status === 'loaded'">
            <article v-for="(m,i) in displayHistory.messages" :key="m.id ?? i" :class="{ system: m.kind === 'system', outbound: m.direction === 'outbound' }">
              <span v-if="m.kind !== 'system'" class="bubble-avatar"><img v-if="m.direction === 'inbound' && displayHistory.conversation.avatar" :src="displayHistory.conversation.avatar" alt="" referrerpolicy="no-referrer"><template v-else>{{ m.direction === 'outbound' ? '我' : displayHistory.conversation.name.slice(0,1) }}</template></span>
              <div class="message-body">
                <small class="message-meta">{{ m.kind === 'system' ? '系统提示' : m.direction === 'outbound' ? '我' : m.direction === 'inbound' ? displayHistory.conversation.name : '消息' }} <time>{{ m.time }}</time></small>
                <img v-if="m.image_url && !failedImages.has(m.image_url)" class="message-picture" :class="{ 'message-sticker': m.kind === 'sticker' }"
                  :src="m.image_url" :alt="m.kind === 'sticker' ? '表情消息' : '图片消息'" referrerpolicy="no-referrer" @error="failedImages.add(m.image_url!)" />
                <div v-else class="message-bubble">{{ m.kind === 'image' ? '图片暂时无法加载' : m.kind === 'sticker' ? '表情暂时无法加载' : m.text || '非文字消息' }}</div>
                <small v-if="m.status === 'sent'" class="delivery">已提交抖音</small><small v-else-if="m.status === 'rejected'" class="delivery rejected">抖音拒绝发送</small>
              </div>
            </article>
            <div v-if="!displayHistory.messages.length" class="empty-history">
              <h3>会话已打开</h3>
              <p>{{ activeBinding ? '抖音当前没有可显示的历史消息，可以在下方发送第一条消息。' : '抖音当前没有可显示的历史消息，输入框尚未就绪。' }}</p>
            </div>
          </template>
          <div v-else class="empty-history">
            <div class="chat-symbol" aria-hidden="true">···</div>
            <template v-if="inquiry && (leadState === 'waiting' || leadState === 'opening')">
              <h3>正在打开与 {{ inquiry.commenter }} 的会话</h3>
            </template>
            <template v-else>
              <h3>{{ displayHistory?.status === 'loading' ? (live ? '正在更新聊天记录' : '消息连接不可用') : '选择一条会话' }}</h3>
              <p>{{ data ? '在左侧选择联系人，查看和回复私信' : '连接已登录的抖音账号，开始接收消息' }}</p>
            </template>
          </div>
        </div>
        <form v-if="live && activeBinding" class="composer" @submit.prevent="action({action:'send', binding:activeBinding, text:draft})">
          <div v-if="suggestion" class="reply-feedback">
            <p>{{ suggestion.reply }}</p>
            <div>
              <button type="button" class="reply-button" :disabled="sending" @click="applySuggestion">替换当前草稿</button>
              <button type="button" class="reply-button" @click="suggestion = undefined">关闭建议</button>
            </div>
          </div>
          <p v-if="replyError" class="reply-feedback" role="alert">{{ replyError }} <button type="button" class="reply-button" @click="emit('open-customer-service')">智能客服设置</button></p>
          <div class="composer-inner">
            <label for="chat-draft" class="sr-only">发给 {{ displayHistory?.conversation.name }}</label>
            <textarea id="chat-draft" v-model="draft" maxlength="2000" rows="3" :disabled="sending" placeholder="输入消息，Enter 发送 · Shift + Enter 换行" @keydown.enter="event => { if (!event.shiftKey && !event.isComposing) { event.preventDefault(); if (draft.trim() && !sending) action({action:'send', binding:activeBinding, text:draft}) } }"></textarea>
            <div class="composer-bottom">
              <div class="reply-tools">
                <button v-if="conversationId && currentMessage && canDraftReply" type="button" class="reply-button" :disabled="sending || generatingReply" @click="generateReply">{{ generatingReply ? '正在生成…' : 'AI 生成回复' }}</button>
                <small v-if="conversationId && currentMessage && canDraftReply">{{ references.length ? '参考资料 · ' + references.map(item => item.title).join('、') : '近期文字消息和相关资料由 DeepSeek 处理' }}</small>
                <small v-if="ragflowNote" role="status">{{ ragflowNote }}</small>
              </div>
              <button :disabled="sending || !!pendingCheck || !draft.trim()">{{ sending ? '发送中…' : '发送消息' }} <span aria-hidden="true">↑</span></button>
            </div>
          </div>
        </form>
      </section>
    </div>
  </div>
</template>

<style scoped src="./inbox.css"></style>
