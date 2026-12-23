<script setup lang="ts">
import { useInboxFollowup, type SendCheck } from './inboxFollowup'
import { useInboxPane } from './inboxPane'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { platformIcons } from './platformIcons'
import type { CustomerChat } from './customerTypes'

type Conversation = { id: string; name: string; preview: string; time: string; unread: string | null }
type Message = { id: string; time: string; direction: string; text: string; image_url: string; native_message_id?: string }
type Snapshot = { type: 'snapshot'; account: string; conversations: Conversation[]; conversation_id: string; messages: Message[] | null; binding: string; observed_at: string }
type Ack = { type: 'ack'; action: 'select' | 'send'; id: string; status: string }
type Event = Snapshot | Ack | { type: 'connected'; session: string } | { type: 'error'; state: string }
type Pending = { action: 'select' | 'send'; conversationId: string; text: string; id?: string; early?: Ack }
const props = defineProps<{ api: <T>(route: string, init?: RequestInit) => Promise<T>; chat?: CustomerChat }>()
const emit = defineEmits<{ 'open-customer': [source: CustomerChat] }>()
const { inboxRoot, showingThread, changePane } = useInboxPane()
const account = ref('')
const syncedAt = ref('')
const conversations = ref<Conversation[]>([])
const cache = ref<Record<string, Message[]>>({})
const selected = ref('')
const query = ref('')
const unreadOnly = ref(false)
const replyOnly = ref(false)
const followup = useInboxFollowup()
const checkScope = computed(() => followup.key(account.value, selected.value))
const pendingCheck = computed(() => followup.awaiting.get(checkScope.value))
let sendCheck: SendCheck | undefined
const busy = ref(false)
const error = ref('')
const notice = ref('')
const live = ref(false)
const connecting = ref(false)
const binding = ref('')
const boundConversation = ref('')
const drafts = ref<Record<string, string>>({})
const messageList = ref<HTMLElement>()
let source: EventSource | undefined
let session = ''
let retry: number | undefined
let timeout: number | undefined
let pending: Pending | undefined
const failedImages = ref(new Set<string>())
const active = computed(() => conversations.value.find(row => row.id === selected.value))
const chatJump = ref<CustomerChat>()
const customerSource = computed<CustomerChat | undefined>(() => account.value && active.value?.id && active.value.id === boundConversation.value ? {
  kind: 'chat', platform: 'xiaohongshu', account: account.value,
  conversation_id: active.value.id, name: active.value.name,
} : undefined)
const messages = computed(() => cache.value[selected.value])
const draft = computed({
  get: () => drafts.value[selected.value] ?? '',
  set: value => { drafts.value[selected.value] = value },
})
const writable = computed(() => live.value && !!binding.value && selected.value === boundConversation.value)
const visible = computed(() => conversations.value.filter(row =>
  (!replyOnly.value || followup.needsReply.has(followup.key(account.value, row.id))) && (!unreadOnly.value || row.unread) && (row.name + row.preview).includes(query.value.trim())))
const feedback: Record<string, string> = {
  'ego-start-failed': 'ego lite 消息连接提前退出，请重新打开 ego lite 后再连接。',
  'ego-start-timeout': 'ego lite 没有返回小红书会话。请检查错误弹窗后再连接。',
  login: '请先在 ego lite 登录小红书，再连接消息。',
  'list-unavailable': '小红书会话列表尚未加载，请稍后连接。',
  'account-changed': '小红书登录账号已变更，请重新连接。',
}

function clearHistory() {
  selected.value = ''
  cache.value = {}
  failedImages.value = new Set()
  drafts.value = {}
}

watch(() => [selected.value, messages.value?.length, messages.value?.at(-1)?.id], async () => {
  await nextTick()
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
})

function disconnect() {
  followup.uncertain(sendCheck)
  sendCheck = undefined
  source?.close()
  source = undefined
  clearTimeout(retry)
  clearTimeout(timeout)
  if (pending?.action === 'send') error.value = '发送结果待核实，请先查看小红书原会话。'
  pending = undefined
  session = ''
  busy.value = live.value = connecting.value = false
  binding.value = boundConversation.value = ''
}

function reconnect() {
  disconnect()
  if (!error.value) error.value = '小红书连接中断，3 秒后重连。'
  retry = window.setTimeout(connect, 3000)
}

function connect() {
  if (source) return
  if (!error.value.startsWith('发送结果待核实')) error.value = ''
  connecting.value = true
  notice.value = ''
  const connection = new EventSource('/api/inbox/xiaohongshu/live')
  source = connection
  connection.onerror = () => { if (source === connection) reconnect() }
  connection.onmessage = event => {
    if (source !== connection) return
    const update = JSON.parse(event.data) as Event
    if (update.type === 'connected') session = update.session
    if (update.type === 'error') {
      if (update.state === 'disconnected') reconnect()
      else {
        disconnect()
        if (update.state === 'login' || update.state === 'account-changed') {
          account.value = syncedAt.value = ''
          conversations.value = []
          clearHistory()
        }
        error.value = feedback[update.state] ?? '小红书连接未建立。'
      }
    }
    if (update.type === 'snapshot') {
      connecting.value = false
      live.value = true
      if (account.value !== update.account) clearHistory()
      account.value = update.account
      syncedAt.value = new Date(update.observed_at).toLocaleTimeString('zh-CN', { hour12: false })
      conversations.value = update.conversations
      binding.value = update.binding
      boundConversation.value = update.conversation_id
      if (update.conversation_id && update.messages) {
        cache.value[update.conversation_id] = update.messages
        const verified = followup.observe(followup.key(update.account, update.conversation_id), update.messages, message => !!message.native_message_id)
        if (verified && drafts.value[update.conversation_id]?.trim() === verified.text) {
          drafts.value[update.conversation_id] = ''
          if (selected.value === update.conversation_id) {
            error.value = ''
            notice.value = '已在小红书原会话核对到这条消息。'
          }
        }
      }
    }
    if (update.type === 'ack' && pending?.action === update.action) {
      if (pending.id === update.id) finish(pending, update)
      else if (!pending.id) pending.early = update
    }
  }
}

function finish(command: Pending, ack: Ack) {
  if (pending !== command) return
  clearTimeout(timeout)
  pending = undefined
  busy.value = false
  if (ack.status === 'selected') return
  const sendScope = command.action === 'send' ? sendCheck?.key : undefined
  if (command.action === 'send') {
    if (ack.status === 'unknown') followup.uncertain(sendCheck)
    if (ack.status === 'visible' && sendCheck?.key) followup.needsReply.delete(sendCheck.key)
    sendCheck = undefined
  }
  const matchedLatestSnapshot = ack.status === 'unknown' && sendScope &&
    sendScope === followup.key(account.value, command.conversationId) && followup.observe(
    sendScope, cache.value[command.conversationId] ?? [], message => !!message.native_message_id,
  )
  if (ack.status === 'visible' || matchedLatestSnapshot) {
    if (sendScope === followup.key(account.value, command.conversationId) &&
      drafts.value[command.conversationId]?.trim() === command.text) drafts.value[command.conversationId] = ''
    notice.value = '已在小红书会话显示。'
  } else {
    error.value = ack.status === 'draft-present' ? '小红书原会话有未发送的草稿，请先处理原草稿。'
      : ack.status === 'unknown' ? '发送结果待核实，请先查看小红书原会话。' : '会话未就绪，请重新选择后操作。'
  }
}

async function action(kind: Pending['action'], id: string) {
  const text = kind === 'send' ? draft.value.trim() : ''
  if (busy.value || !live.value || !session || (kind === 'send' && (!writable.value || !text || pendingCheck.value))) return
  const command: Pending = { action: kind, conversationId: id, text }
  if (kind === 'send') sendCheck = followup.begin(checkScope.value, text, messages.value)
  pending = command
  busy.value = true
  notice.value = error.value = ''
  if (kind === 'select') {
    selected.value = id
    void changePane(true)
  }
  timeout = window.setTimeout(() => finish(command, { type: 'ack', action: kind, id: '', status: 'unknown' }), 15000)
  try {
    const result = await props.api<{ id: string }>(`/inbox/xiaohongshu/live/${session}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: kind, account: account.value, conversation_id: id, binding: binding.value, text }),
    })
    if (pending !== command) return
    command.id = result.id
    if (command.early?.id === result.id) finish(command, command.early)
  } catch (e) {
    if (pending !== command) return
    followup.uncertain(sendCheck)
    sendCheck = undefined
    clearTimeout(timeout)
    pending = undefined
    busy.value = false
    error.value = e instanceof Error ? e.message : '小红书操作未完成。'
  }
}

onUnmounted(disconnect)

watch(() => props.chat, target => {
  if (!target) return
  void changePane(true)
  chatJump.value = target
  selected.value = ''
  if (!live.value && !connecting.value) connect()
})
watch([chatJump, account, conversations, connecting, live, busy], () => {
  const target = chatJump.value
  if (!target || !live.value || connecting.value || busy.value) return
  chatJump.value = undefined
  if (target.account !== account.value) {
    error.value = '请切换到原小红书账号，再从线索中心打开这段会话。'
  } else if (conversations.value.some(row => row.id === target.conversation_id)) {
    void action('select', target.conversation_id)
  } else {
    error.value = '这段会话暂未出现在当前账号的可见会话列表。'
  }
}, { flush: 'post' })
</script>

<template>
  <div ref="inboxRoot" class="message-center" :class="{ 'showing-thread': showingThread }" aria-label="小红书消息" :aria-busy="busy">
    <header class="inbox-toolbar">
      <div class="account-chip">
        <img :src="platformIcons.xiaohongshu" class="platform-mark" alt="" />
        <div><strong>{{ account ? '小红书账号' : '接入小红书账号' }}</strong><span>{{ account || '登录后同步私信会话' }}</span></div>
      </div>
      <div class="toolbar-actions">
        <span class="connection" role="status"><i :class="{ online: live }"></i>{{ connecting ? '连接中' : live ? '消息已连接' : '未连接' }}</span>
        <button v-if="!live && !connecting" type="button" class="connect-button" @click="connect">连接已登录账号</button>
        <details class="account-menu">
          <summary>账号管理 <span aria-hidden="true">⌄</span></summary>
          <div class="account-popover">
            <a href="https://www.xiaohongshu.com/chat" target="_blank" rel="noopener noreferrer">打开小红书</a>
            <button v-if="live || connecting" type="button" :disabled="busy" @click="disconnect">断开连接</button>
            <small>点击会话会同步已读状态</small>
          </div>
        </details>
      </div>
    </header>
    <div class="inbox">
      <section class="threads" aria-label="小红书会话" tabindex="-1">
        <header class="thread-heading"><h2>会话 <span>{{ conversations.length }}</span></h2><span class="channel-label">小红书私信</span></header>
        <p v-if="(error || notice) && !showingThread" class="notice mobile-list-notice" :role="error ? 'alert' : 'status'">{{ error || notice }}</p>
        <div class="search-box"><span aria-hidden="true">⌕</span><input v-model="query" type="search" aria-label="搜索小红书会话" placeholder="搜索客户或消息" /></div>
        <div class="thread-filters" aria-label="会话筛选">
          <button type="button" :class="{ selected: !unreadOnly && !replyOnly }" :aria-pressed="!unreadOnly && !replyOnly" @click="unreadOnly = false; replyOnly = false">全部私信</button>
          <button type="button" :class="{ selected: unreadOnly }" :aria-pressed="unreadOnly" @click="unreadOnly = true; replyOnly = false">未读</button><button type="button" :class="{ selected: replyOnly }" :aria-pressed="replyOnly" @click="unreadOnly = false; replyOnly = true">待回复</button>
        </div>
        <div class="thread-list">
          <button v-for="row in visible" :key="row.id" class="thread" :class="{ active: selected === row.id }"
            type="button" :aria-pressed="selected === row.id" :disabled="busy || !live" @click="action('select', row.id)">
            <span class="contact-avatar">{{ row.name.slice(0, 1) }}<span class="platform-mini">红</span></span>
            <span class="thread-copy">
              <span class="thread-top"><strong>{{ row.name }}</strong><time>{{ row.time }}</time></span>
              <span class="preview">{{ row.preview || '暂无消息预览' }}</span>
            </span>
            <small v-if="followup.awaiting.has(followup.key(account, row.id))" class="channel-pill">发送待核实</small>
          <b v-if="row.unread" class="unread" :aria-label="row.unread === '•' ? '未读' : row.unread + ' 条未读'">{{ row.unread }}</b>
          </button>
          <p v-if="!visible.length" class="list-empty">{{ query ? '没有匹配的会话' : replyOnly ? '已同步的聊天记录中暂无待回复会话' : unreadOnly ? '暂无未读会话' : account ? '暂无可见会话' : '同步账号后显示会话' }}</p>
        </div>
        <footer v-if="syncedAt"><span>已同步可见会话</span><time>{{ syncedAt }}</time></footer>
      </section>
      <section class="history" aria-label="小红书聊天记录">
        <header class="chat-heading">
          <button type="button" class="inbox-back" @click="changePane(false)">返回会话</button>
          <span v-if="active" class="header-avatar">{{ active.name.slice(0, 1) }}</span>
          <div class="chat-title"><h2>{{ active?.name || '聊天记录' }}</h2><p>{{ active ? '小红书私信' : '选择联系人查看消息' }}</p></div>
          <button v-if="customerSource" type="button" class="secondary" @click="emit('open-customer', customerSource)">客户资料</button>
          <span v-if="active" class="channel-pill">私信</span>
        </header>
        <p v-if="pendingCheck" class="notice" role="status">
          发送待核实。请查看小红书原会话，核对「{{ pendingCheck.text }}」是否出现。
          <button type="button" class="reply-button" @click="followup.awaiting.delete(checkScope); error = ''">我已核对</button>
        </p>
        <p v-else-if="error" class="notice" role="alert">{{ error }}</p>
        <p v-else-if="notice" class="notice" role="status">{{ notice }}</p>
        <div ref="messageList" class="message-list">
          <article v-for="message in messages" :key="message.id" :class="message.direction">
            <span v-if="message.direction !== 'system'" class="bubble-avatar">{{ message.direction === 'outbound' ? '我' : active?.name.slice(0, 1) }}</span>
            <div class="message-body">
              <small class="message-meta">{{ message.direction === 'outbound' ? '我' : message.direction === 'system' ? '系统提示' : active?.name }} <time>{{ message.time }}</time></small>
              <img v-if="message.image_url && !failedImages.has(message.image_url)" class="message-picture"
                :src="message.image_url" alt="图片消息" referrerpolicy="no-referrer" @error="failedImages.add(message.image_url)" />
              <div v-else class="message-bubble">{{ message.text }}</div>
            </div>
          </article>
          <div v-if="!messages?.length" class="empty-history">
            <div class="chat-symbol" aria-hidden="true">···</div>
            <h3>{{ active ? messages ? '暂无可见消息' : !live ? '消息连接不可用' : busy ? '正在读取聊天记录' : '聊天记录尚未加载' : '选择一条会话' }}</h3>
            <p v-if="!active">{{ account ? '在左侧选择联系人，查看私信' : '同步已登录的小红书账号，查看私信' }}</p>
          </div>
        </div>
        <form v-if="active" class="composer" @submit.prevent="action('send', active.id)">
          <div class="composer-inner">
            <label for="xhs-chat-draft" class="sr-only">发给 {{ active.name }}</label>
            <textarea id="xhs-chat-draft" v-model="draft" maxlength="2000" rows="3" :disabled="!writable || busy"
              placeholder="输入消息，Enter 发送 · Shift + Enter 换行"
              @keydown.enter="event => { if (!event.shiftKey && !event.isComposing) { event.preventDefault(); action('send', active!.id) } }" />
            <div class="composer-bottom">
              <small v-if="!writable">连接后重新选择会话即可发送</small>
              <small v-else>通过已登录的小红书账号发送</small>
              <button :disabled="!writable || busy || !!pendingCheck || !draft.trim()">{{ busy ? '处理中…' : '发送消息' }} <span aria-hidden="true">↑</span></button>
            </div>
          </div>
        </form>
      </section>
    </div>
  </div>
</template>

<style scoped src="./inbox.css"></style>

