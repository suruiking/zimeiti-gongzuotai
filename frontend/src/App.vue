<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  draftSaved, forgetUploads, markUploaded, prepareUploads, rememberUpload, restoreUploads, sendVideo,
  UploadRejected, type UploadItem,
} from './videoUploads'
import AiSettings from './AiSettings.vue'
import CustomerService from './CustomerService.vue'
import DouyinInbox from './DouyinInbox.vue'
import XiaohongshuInbox from './XiaohongshuInbox.vue'
import InquiryLeads from './InquiryLeads.vue'
import PublishCopyAssistant from './PublishCopyAssistant.vue'
import PublishCoverEditor from './PublishCoverEditor.vue'
import { cropCoverImage, type CoverOrientation } from './coverImage'
import OperationsDashboard from './OperationsDashboard.vue'
import type { FollowerCard } from './FollowerOverview.vue'
import PublishThumbnail from './PublishThumbnail.vue'
import WorkCoverImage from './WorkCoverImage.vue'
import { platformIcons } from './platformIcons'
import type { InquiryChatTarget } from './inquiryGroups'
import LeadCenter from './LeadCenter.vue'
import CustomerEntry from './CustomerEntry.vue'
import WorkbenchNav from './WorkbenchNav.vue'
import type { CustomerChat, CustomerEntryPoint, CustomerOrigin } from './customerTypes'

type Asset = { id: string; filename: string; size: number }
type Cover = Asset & { type: 'image/jpeg' | 'image/png' }
const coverOrientations = { landscape: '横版 4:3', portrait: '竖版 3:4', widescreen: '宽屏 16:9' } as const
const platformCoverOptions: Record<string, CoverOrientation[]> = {
  douyin: ['landscape', 'portrait'], xiaohongshu: ['portrait', 'landscape'], bilibili: ['widescreen'],
  wechat: ['portrait', 'landscape'], youtube: [], instagram: [], x: [],
}
type WechatCoverTarget = 'wechat_profile' | 'wechat_share'
const nativeSchedulePlatforms = new Set(['douyin', 'xiaohongshu', 'bilibili', 'wechat'])
type ScheduleRule = { min_minutes: number; max_days: number | null; step_minutes: number }
type Platform = { id: string; name: string; studio: string; supports_sync: boolean; schedule?: ScheduleRule }
type Copy = { title: string; description: string }
type PlatformSync = { status: 'scheduled' | 'cancelled' | 'queued' | 'syncing' | 'waiting_login' | 'ready' | 'cover_pending' | 'failed' | 'launch_failed' | 'copy_changed' | 'submitting' | 'submitted' | 'uncertain' | 'retry_check' | 'retry_confirm'; message: string; attempt_id?: string; updated_at?: string }
type Task = Copy & { tags?: string[]; cover?: Cover; secondary_cover?: Cover; cover_orientation?: CoverOrientation; id: string; platform: string; account_id?: string; account_label?: string; status: string; url: string;
  publish_mode?: 'automatic'; platform_work_id?: string; native_schedule_at?: string; platform_sync?: PlatformSync }
type AccountStatus = 'unknown' | 'no_tab' | 'unrecognized' | 'checking' | 'needs_login' | 'logged_in' | 'last_logged_in'
type AccountLoginState = AccountStatus | 'wrong_account' | 'duplicate_account'
type SavedAccount = { id: string; platform: string; label: string; external_id: string; id_source: string; nickname?: string; avatar_url?: string; identity_conflict?: boolean }
type RecentVideo = { title: string; published_at: string; views: number | null; likes: number | null; comments: number | null; shares: number | null; period?: string; source?: 'wechat_studio' | 'wechat_single_video' }
type VideoSnapshot = Omit<RecentVideo, 'source'> & { id: string; observed_at: string; source: 'wechat_single_video' | 'wechat_studio' | 'manual' }
type ExtensionResult = {
  ok: boolean; error?: string; platforms?: string[]; protocol?: number
  accountStatus?: boolean; accountProfiles?: boolean; profile?: string; egoBound?: boolean; queueOrigin?: string
  accounts?: Record<string, AccountStatus>; identities?: Record<string, string>
  profiles?: Record<string, { id: string; nickname?: string; avatar_url?: string }>
  autoPublish?: boolean; autoPublishPlatforms?: string[]; parallelSync?: boolean; pending?: boolean
  officialEditor?: boolean; matchedByCopy?: boolean; creatorMetrics?: boolean; mediaSync?: boolean; manualReadback?: boolean; extensionVersion?: string; bilibiliManualDeclaration?: boolean; publishRevision?: number
}
const WORKBENCH_PROTOCOL = 2
const PUBLISH_WORKER_REVISION = 7
type Batch = { id: string; asset: Asset; cover?: Cover; cover_orientation?: CoverOrientation; tags?: string[]; created_at: string; tasks: Task[]; local_sync_profile?: string;
  schedule?: { at: string; status: 'pending' | 'dispatched' | 'cancelled' }; skipped_accounts?: { account_id: string; issues: string[] }[] }
type Editor = { asset: Asset | null; cover: Cover | null; coverOrientation: CoverOrientation | null;
  covers: Partial<Record<CoverOrientation, Cover>>; coverByPlatform: Partial<Record<string, CoverOrientation | 'default'>>;
  timing: 'now' | 'later'; publishAt: string;
  tags: string[]; tagOverrides: Record<string, string[]>; common: Copy; overrides: Record<string, Copy>; selected: string[] }
type Submission = { asset_id: string; cover_id?: string; scheduled_at?: string; tags: string[];
  entries: (Copy & { tags?: string[]; platform: string; account_id: string; publish_mode?: 'automatic'; cover_id?: string; secondary_cover_id?: string; cover_orientation?: CoverOrientation; cover_target?: WechatCoverTarget })[] }
type PublishCheck = { account_id: string; issues: string[]; automatic_issues: string[] }
type Page = 'compose' | 'records' | 'data' | 'leads' | 'lead-center' | 'accounts' | 'ai-settings' | 'inbox' | 'customer-service'

const statuses = { manual: '待人工发布', submitted: '已提交', review: '审核中', published: '已发布', deleted: '平台已删除', failed: '失败', uncertain: '待核实' }
const syncStatuses = { scheduled: '等待定时发布', cancelled: '定时已取消', queued: '排队中', syncing: '同步中', waiting_login: '等待登录', ready: '已填好，等你提交', failed: '同步遇到问题', launch_failed: '未开始同步',
  cover_pending: '封面待确认', copy_changed: '文案已修改', submitting: '正在发表', submitted: '已提交', uncertain: '待核实', retry_check: '重试前核对', retry_confirm: '待确认重试' }
const activeSyncStatuses = new Set(['scheduled', 'queued', 'syncing', 'waiting_login', 'submitting', 'retry_check'])
const accountLabels: Record<AccountLoginState, string> = {
  unknown: '登录未确认', checking: '检查中', needs_login: '需要登录',
  no_tab: '登录未确认', unrecognized: '登录未确认',
  logged_in: '已登录', last_logged_in: '上次已登录', wrong_account: '账号不匹配', duplicate_account: '账号 ID 重复',
}
const marks: Record<string, string> = { douyin: '抖', wechat: '视', xiaohongshu: '红', bilibili: 'B', youtube: 'YT', x: 'X', instagram: 'IG' }
const accountIdLabels: Record<string, string> = { douyin: '抖音号', wechat: '视频号 ID', xiaohongshu: '小红书号', bilibili: 'UID', youtube: '频道 ID', x: 'X 用户名', instagram: 'Instagram 用户名' }
const pages = {
  compose: { title: '新建发布' },
  records: { title: '发布工作台' },
  data: { title: '作品数据', description: '按平台查看已发布作品的数据和历史记录。' },
  leads: { title: '询盘线索', description: '整理抖音设备询盘，回看原评论并记录跟进。' },
  'lead-center': { title: '线索中心', description: '集中查看客户来源、采购意向和下一次跟进。' },
  inbox: { title: '消息中心', description: '同步 ego lite 当前登录账号的可见会话，查看最近消息和聊天记录。' },
  'customer-service': { title: '智能客服', description: '为抖音账号配置回复建议和企业资料。' },
  accounts: { title: '账号管理', description: '每个平台可以保存多个账号。在 ego lite 中使用独立配置，沿用该账号的登录状态。' },
  'ai-settings': { title: 'AI 设置', description: '配置 DeepSeek，供发布文案、询盘筛选和回复建议使用。' },
}
function emptyDraft(): Editor {
  return { asset: null, cover: null, covers: {}, coverByPlatform: {}, coverOrientation: 'landscape', timing: 'now', publishAt: '',
    tags: [], tagOverrides: {}, common: { title: '', description: '' }, overrides: {}, selected: [] }
}
function availableCoverSelection(editor: Editor): CoverOrientation | null {
  const current = editor.coverOrientation
  if (current === null && editor.cover) return null
  if (current && editor.covers[current]) return current
  return (Object.keys(coverOrientations) as CoverOrientation[]).find(orientation => editor.covers[orientation])
    ?? (editor.cover ? null : 'landscape')
}

function normalizeDraft(stored: Editor): Editor {
  const selected = [...new Set(stored.selected.map(id => Object.hasOwn(marks, id) ? 'default-' + id : id))]
  const editor = { ...emptyDraft(), ...stored, selected, coverOrientation: stored.coverOrientation ?? (stored.cover ? null : 'landscape') }
  editor.coverOrientation = availableCoverSelection(editor)
  return editor
}
function readDrafts(): { editor: Editor; otherVideos: Editor[] } {
  try {
    const stored = JSON.parse(localStorage.getItem('publish-draft') ?? 'null') as (Editor & { otherVideos?: Editor[] }) | null
    if (stored) {
      const { otherVideos = [], ...editor } = stored
      return { editor: normalizeDraft(editor), otherVideos: otherVideos.filter(item => item.asset?.id).map(normalizeDraft) }
    }
  } catch { /* A corrupt draft can be replaced by a new one. */ }
  return { editor: emptyDraft(), otherVideos: [] }
}
const recoveredDrafts = readDrafts()
const draft = reactive(recoveredDrafts.editor)
const videoDrafts = ref(recoveredDrafts.otherVideos)
const addVideoInput = ref<HTMLInputElement | null>(null)
const stagedVideos = computed(() => [draft, ...videoDrafts.value].filter(item => item.asset))
const selectedCover = computed(() => draft.coverOrientation ? draft.covers[draft.coverOrientation] : draft.cover)
const coverLabel = computed(() => draft.coverOrientation ? coverOrientations[draft.coverOrientation] : '原封面')
const coverVideoShape = ref<{ assetId: string; landscape: boolean }>()
function readCoverVideoShape(event: Event) {
  const video = event.currentTarget as HTMLVideoElement
  if (draft.asset && video.videoWidth && video.videoHeight) {
    coverVideoShape.value = { assetId: draft.asset.id, landscape: video.videoWidth > video.videoHeight }
  }
}
function coverOptionsForPlatform(platform: string): CoverOrientation[] {
  if (platform === 'wechat' && coverVideoShape.value?.assetId === draft.asset?.id && coverVideoShape.value?.landscape === false) {
    return ['portrait']
  }
  return platformCoverOptions[platform] ?? ['landscape', 'portrait']
}
function platformCoverLabel(platform: string, orientation: CoverOrientation) {
  if (platform === 'wechat') return orientation === 'portrait' ? '个人主页 3:4' : '分享卡片 4:3'
  if (platform === 'bilibili') return '16:9 封面（官网生成 4:3）'
  return coverOrientations[orientation]
}
const hasDouyinCoverPair = computed(() => Boolean(draft.covers.landscape && draft.covers.portrait))
const hasWechatCoverPair = computed(() => Boolean(draft.covers.landscape && draft.covers.portrait && coverOptionsForPlatform('wechat').includes('landscape')))

function coverChoiceForPlatform(platform: string): CoverOrientation | undefined {
  const allowed = coverOptionsForPlatform(platform)
  const saved = draft.coverByPlatform[platform]
  if (!allowed.length || saved === 'default') return undefined
  if (platform === 'bilibili' && draft.covers.widescreen) return 'widescreen'
  if (platform === 'wechat' && allowed.length === 1 && draft.covers.portrait) return 'portrait'
  return [saved, draft.coverOrientation ?? undefined, ...allowed, ...Object.keys(coverOrientations) as CoverOrientation[]]
    .find(key => key && draft.covers[key])
}

function setPlatformCover(platform: string, value: string) {
  if (value) draft.coverByPlatform[platform] = value as CoverOrientation | 'default'
  else delete draft.coverByPlatform[platform]
  saveDraft()
}

function publishingCoverOrientation(platform: string, source: CoverOrientation): CoverOrientation {
  const allowed = coverOptionsForPlatform(platform)
  return allowed.includes(source) ? source : allowed.includes('landscape') ? 'landscape' : allowed[0] ?? source
}

function coverOptionLabel(platform: string, source: CoverOrientation) {
  const destination = publishingCoverOrientation(platform, source)
  return destination === source ? coverOrientations[source] : coverOrientations[source] + ' · 裁为 ' + coverOrientations[destination]
}

const adaptedCovers = new Map<string, Promise<Cover>>()

async function adaptCover(source: Cover, orientation: CoverOrientation): Promise<Cover> {
  const key = source.id + ':' + orientation
  let pendingCover = adaptedCovers.get(key)
  if (!pendingCover) {
    pendingCover = (async () => {
      const response = await fetch('/api/covers/' + source.id)
      if (!response.ok) throw new Error('找不到选中的封面，请重新选择。')
      const bitmap = await createImageBitmap(await response.blob())
      try {
        const cropped = await cropCoverImage(bitmap, orientation, source.filename)
        const form = new FormData()
        form.append('image', cropped)
        return await api<Cover>('/covers', { method: 'POST', body: form })
      } finally {
        bitmap.close()
      }
    })()
    adaptedCovers.set(key, pendingCover)
  }
  try {
    return await pendingCover
  } catch (error) {
    adaptedCovers.delete(key)
    throw error
  }
}

async function preparePlatformCover(platform: string) {
  if (platform === 'bilibili' && draft.coverOrientation === null && draft.cover) {
    const cover = await adaptCover(draft.cover, 'widescreen')
    return { cover_id: cover.id, cover_orientation: 'widescreen' as const }
  }
  if (platform === 'douyin' && draft.covers.landscape && draft.covers.portrait) {
    return { cover_id: draft.covers.landscape.id, cover_orientation: 'landscape' as const,
      secondary_cover_id: draft.covers.portrait.id }
  }
  if (platform === 'wechat') {
    if (draft.coverByPlatform.wechat === 'default') return {}
    if (draft.coverOrientation === null && draft.cover) {
      const cover = await adaptCover(draft.cover, 'portrait')
      return { cover_id: cover.id, cover_orientation: 'portrait' as const, cover_target: 'wechat_profile' as const }
    }
    if (hasWechatCoverPair.value) {
      return { cover_id: draft.covers.portrait!.id, cover_orientation: 'portrait' as const,
        cover_target: 'wechat_profile' as const, secondary_cover_id: draft.covers.landscape!.id }
    }
  }
  const choice = coverChoiceForPlatform(platform)
  const source = choice && draft.covers[choice]
  if (!choice || !source) return {}
  const destination = publishingCoverOrientation(platform, choice)
  const coverTarget: WechatCoverTarget | undefined = platform === 'wechat'
    ? (destination === 'portrait' ? 'wechat_profile' : 'wechat_share') : undefined
  const cover = destination === choice ? source : await adaptCover(source, destination)
  return { cover_id: cover.id, cover_orientation: destination, cover_target: coverTarget }
}
const publishTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const platforms = ref<Platform[]>([])
const accountStates = ref<Record<string, AccountStatus>>({})
const detectedIds = ref<Record<string, string>>({})
const savedAccounts = ref<SavedAccount[]>([])
const browserProfile = ref<string | null>(null)
const accountConnections = ref<Record<string, boolean>>({})
const accountLoginStates = ref<Record<string, AccountLoginState>>({})
const accountSelections = reactive<Record<string, string>>({})
const accountQuery = ref('')
const failedAccountAvatars = reactive(new Set<string>())
const accountPlatformFilter = ref('all')
const accountRows = computed(() => platforms.value.flatMap(platform =>
  accountsForPlatform(platform.id).map(account => ({ account, platform }))))
const publishAccountRows = computed(() => accountRows.value.filter(({ account }) => !hasAccountConflict(account)))
const visibleAccountRows = computed(() => accountRows.value.filter(({ account, platform }) =>
  (accountPlatformFilter.value === 'all' || platform.id === accountPlatformFilter.value) &&
  [account.nickname, account.label, account.external_id, platform.name].join(' ').toLocaleLowerCase().includes(accountQuery.value.trim().toLocaleLowerCase())))
const accountAddMenu = ref<HTMLDetailsElement>()
const accountDialog = ref<HTMLDialogElement>()
const accountInput = ref('')
const accountError = ref('')
const accountEdit = ref<{ kind: 'add' | 'id'; platform: string; accountId?: string }>()
const deleteAccountDialog = ref<HTMLDialogElement>()
const accountToDelete = ref<SavedAccount>()
const deleteAccountError = ref('')
const profileOpening = ref('')
const accountSupport = ref<'checking' | 'ready' | 'unavailable'>('checking')
const checkingAccounts = ref(false)
let accountsRefresh: Promise<void> | undefined
let nextPublishAccountRefresh = 0
const batches = ref<Batch[]>([])
const initialPage = location.hash === '#contacts' ? 'inbox' : location.hash.slice(1)
const page = ref<Page>(Object.hasOwn(pages, initialPage) ? initialPage as Page : 'records')
const runnerParams = new URLSearchParams(location.search)
const queuedBatchId = runnerParams.get('sync_batch') ?? ''
const queuedProfile = runnerParams.get('sync_profile') ?? ''
const publishCheckTaskId = runnerParams.get('check_publish') ?? ''
let refreshPublishStatusUntil = 0
let nextReadbackRefresh = 0
const inboxPlatform = ref<'douyin' | 'xiaohongshu'>('douyin')
const inquiryChat = ref<InquiryChatTarget>()
const chatJump = ref<CustomerChat>()
const inquiryFocus = ref('')
const customerEntry = ref<{ source?: CustomerEntryPoint }>()
const customerId = ref('')

function openInquiryChat(lead: InquiryChatTarget) {
  inquiryChat.value = { ...lead }
  inboxPlatform.value = 'douyin'
  switchPage('inbox')
}

function openCustomer(id: string) {
  customerEntry.value = undefined
  customerId.value = id
  switchPage('lead-center')
}

function openCustomerOrigin(origin: CustomerOrigin) {
  if (origin.kind === 'inquiry') {
    inquiryFocus.value = origin.lead_id
    switchPage('leads')
  } else {
    chatJump.value = { ...origin }
    inboxPlatform.value = origin.platform
    switchPage('inbox')
  }
}
const tab = ref('common')
const pending = ref('')
const uploadError = ref('')
const uploadProgress = ref('')
const failedUploads = ref<UploadItem[]>(restoreUploads())
const volatileUploads = ref(false)
const onlyReceipts = computed(() => failedUploads.value.every(item => !item.file))
const draftStorageError = ref(false)
const error = ref('')
const reviewError = ref('')
const feedback = ref('')
const fileInput = ref<HTMLInputElement>()
const coverInput = ref<HTMLInputElement>()
const coverSource = ref<File>()
const previewVideo = ref<HTMLVideoElement>()
const capturingCover = ref(false)
const coverError = ref('')
const topicInput = ref('')
const topicError = ref('')
const reviewing = ref(false)
const previewAccount = ref('')
const publishChecks = ref<PublishCheck[]>([])
const automaticAccounts = ref<string[]>([])
const bilibiliTags = reactive<Record<string, string>>({})
function needsBilibiliTag(entry: Submission['entries'][number]) {
  return entry.platform === 'bilibili' && !(entry.tags ?? submission.value?.tags)?.length
}
const bilibiliDeclarations = reactive<Record<string, string>>({})
const bilibiliDeclarationOptions = ['内容无需标注', '含AI生成内容', '含虚构演绎内容', '内容含营销信息', '个人观点，仅供参考', '内容为转载']
const deleteDialog = ref<HTMLDialogElement>()
const batchToDelete = ref<Batch>()
const deletingTasks = computed(() => (recordHistory.value.find(batch => batch.id === batchToDelete.value?.id) ?? batches.value.find(batch => batch.id === batchToDelete.value?.id) ?? batchToDelete.value)?.tasks ?? [])
const deleteSubmitting = computed(() => deletingTasks.value.some(task => task.platform_sync?.status === 'submitting'))
const deleteCancelsSync = computed(() => deletingTasks.value.some(task =>
  ['queued', 'syncing', 'waiting_login'].includes(task.platform_sync?.status ?? '')))
const deleteError = ref('')
const requestId = ref('')
const metricsDialog = ref<HTMLDialogElement>()
const metricsTask = ref<Task>()
const metricsBusy = ref(false)
const metricsError = ref('')
const metricsHistory = ref<VideoSnapshot[]>([])
const metricsVideos = ref<RecentVideo[]>([])
const metricsSelection = ref(-1)
const metricsManual = ref(false)
const metricsInputs = reactive<Record<keyof Pick<RecentVideo, 'views' | 'likes' | 'comments' | 'shares'>, number | string>>({
  views: '', likes: '', comments: '', shares: '',
})
const includeHistory = ref(false)
const dataPlatform = ref('')
const loadingData = ref(false)
const dataError = ref('')
const refreshingMetric = ref('')
const openingWechatStudio = ref(false)
const refreshMetricErrors = reactive<Record<string, string>>({})
const submission = ref<Submission>()
const dragging = ref(false)
const editing = ref<Record<string, { status: string; url: string }>>({})
const copyDialog = ref<HTMLDialogElement>()
const copyEdit = ref<{ task: Task; draft: Copy; publishAt: string }>()
const copyScheduleRule = computed(() => platformInfo(copyEdit.value?.task.platform ?? "")?.schedule)
const copyError = ref('')
const recordQuery = ref('')
const recordPlatform = ref('')
const recordStatus = ref('')
const recordView = ref<'all' | 'draft' | 'published'>('all')
const recordHistory = ref<Batch[]>([])
const recordPage = ref(1)
const recordPageSize = ref(20)
const recordTotal = ref(0)
const recordPageCount = computed(() => Math.max(1, Math.ceil(recordTotal.value / recordPageSize.value)))
const recordPageLoading = ref(false)
let recordPageRequest = 0
let recordFilterTimer: number | undefined
const expandedBatch = ref('')
const missingOfficialEditors = reactive(new Set<string>())
const refreshingRecords = ref(false)
let pollId: number | undefined
let refreshing = false
let recordsRevision = 0
const selected = computed(() => savedAccounts.value.filter(account => draft.selected.includes(account.id) && !hasAccountConflict(account)))
const scheduleRules = computed(() => selected.value.flatMap(account => {
  const rule = platformInfo(account.platform)?.schedule
  return rule ? [rule] : []
}))
const scheduleStep = computed(() => Math.max(1, ...scheduleRules.value.map(rule => rule.step_minutes)))
const draftScheduleError = computed(() => draft.publishAt ? publishTimeError(draft.publishAt, scheduleRules.value) : '')
const copyScheduleError = computed(() => copyEdit.value?.publishAt && copyScheduleRule.value
  ? publishTimeError(copyEdit.value.publishAt, [copyScheduleRule.value]) : '')
const supportedCoverSlots = Object.keys(coverOrientations) as CoverOrientation[]
const bilibiliOnly = computed(() => selected.value.length > 0 && selected.value.every(account => account.platform === 'bilibili'))
const wechatOnly = computed(() => selected.value.length > 0 && selected.value.every(account => account.platform === 'wechat'))
const visibleCoverSlots = computed(() => bilibiliOnly.value ? platformCoverOptions.bilibili : wechatOnly.value ? supportedCoverSlots.filter(orientation => coverOptionsForPlatform('wechat').includes(orientation)) : supportedCoverSlots.filter(orientation =>
  orientation !== 'widescreen' || !!draft.covers.widescreen || selected.value.some(account => account.platform === 'bilibili') || draft.coverOrientation === 'widescreen'))
watch([visibleCoverSlots, () => draft.coverOrientation], ([slots, orientation]) => {
  if (orientation && !slots.includes(orientation)) {
    draft.coverOrientation = slots.find(slot => draft.covers[slot]) ?? slots[0]
    saveDraft()
  }
})
const copy = computed(() => tab.value === 'common' ? draft.common : draft.overrides[tab.value] ?? draft.common)
const copySources = computed(() => ({ common: draft.common, ...draft.overrides }))
const currentTags = computed(() => tab.value === 'common' ? draft.tags : draft.tagOverrides[tab.value] ?? draft.tags)
function setVersionTags(platform: string, tags: string[]) {
  if (platform === 'common') draft.tags = tags
  else draft.tagOverrides[platform] = tags
}
const hasDraft = computed(() => Boolean(draft.asset || draft.cover || Object.keys(draft.covers).length ||
  draft.timing === 'later' || draft.tags.length || Object.values(draft.tagOverrides).some(tags => tags.length) || draft.selected.length ||
  [draft.common, ...Object.values(draft.overrides)].some(copy => copy.title.trim() || copy.description.trim())))
const draftTitle = computed(() => draft.common.title.trim() ||
  Object.values(draft.overrides).find(copy => copy.title.trim())?.title.trim() ||
  draft.asset?.filename || '未命名草稿')
const previewEntry = computed(() => submission.value?.entries.find(entry => entry.account_id === previewAccount.value))
function reviewCovers(entry?: Submission['entries'][number]) {
  const id = entry?.cover_id ?? submission.value?.cover_id
  if (!id) return []
  const orientation = entry?.cover_orientation
  const covers = [{ id, orientation,
    label: orientation && entry ? platformCoverLabel(entry.platform, orientation) : '原封面' }]
  if (entry?.secondary_cover_id) {
    const other = orientation === 'landscape' ? 'portrait' : 'landscape'
    covers.push({ id: entry.secondary_cover_id, orientation: other, label: platformCoverLabel(entry.platform, other) })
  }
  return covers
}
const checkedEntries = computed(() => submission.value?.entries.filter(entry =>
  publishChecks.value.some(check => check.account_id === entry.account_id) && !checkIssues(entry.account_id).length) ?? [])
const automaticCount = computed(() => checkedEntries.value.filter(entry => automaticAccounts.value.includes(entry.account_id)).length)
const reviewSkippedCount = computed(() => (submission.value?.entries.length ?? 0) - checkedEntries.value.length)
const statusEntries = Object.entries(statuses)
const recordViews = [
  { id: 'all', label: '全部任务' },
  { id: 'draft', label: '草稿' },
  { id: 'published', label: '发布记录' },
] as const
const recordRows = computed(() => recordHistory.value.flatMap(batch => batch.tasks.map(task => ({ batch, task }))))
const currentRecordRows = computed(() => recordView.value === 'published'
  ? recordRows.value.filter(({ task }) => ['published', 'deleted'].includes(task.status))
  : recordRows.value)
const visibleBatches = computed(() => {
  const query = recordQuery.value.trim().toLocaleLowerCase()
  const groups = new Map<string, { batch: Batch; tasks: Task[] }>()
  for (const { batch, task } of currentRecordRows.value) {
    if (recordPlatform.value && task.platform !== recordPlatform.value) continue
    if (recordStatus.value && task.status !== recordStatus.value) continue
    if (query && ![task.title, task.description, task.account_label ?? '', batch.asset.filename]
      .some(value => value.toLocaleLowerCase().includes(query))) continue
    let group = groups.get(batch.id)
    if (!group) {
      group = { batch, tasks: [] }
      groups.set(batch.id, group)
    }
    group.tasks.push(task)
  }
  return [...groups.values()]
})
const formatSize = (size: number) => size < 1024 * 1024
  ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`
const formatTime = (time: string) => new Date(time).toLocaleString('zh-CN', { hour12: false })
const recordTimeFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
function formatRecordTime(time: string) {
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? recordTimeFormat.format(date) : '—'
}
const platformInfo = (id: string) => platforms.value.find(platform => platform.id === id)
const recordAccount = (task: Task) => task.account_label || platformInfo(task.platform)?.name || task.platform

function canCheckPublication(task: Task) {
  return !!task.account_id && nativeSchedulePlatforms.has(task.platform) &&
    (['retry_check', 'retry_confirm', 'uncertain'].includes(task.platform_sync?.status ?? '') ||
      (['manual', 'failed'].includes(task.status) && ['ready', 'cover_pending', 'failed'].includes(task.platform_sync?.status ?? '')) ||
      (['submitted', 'review', 'uncertain'].includes(task.status) &&
        ['submitted', 'uncertain'].includes(task.platform_sync?.status ?? '')))
}

function needsManualRegistration(task: Task) {
  return task.status !== 'deleted' && (!nativeSchedulePlatforms.has(task.platform) ||
    !savedAccounts.value.some(account => account.id === task.account_id && account.platform === task.platform && !!account.external_id))
}

// Repeated progress heartbeats should not reset the time shown for the same step.
const wechatSteps = new Map<string, { step: string; since: number }>()
function wechatStep(task: Task) {
  if (task.platform !== 'wechat' || task.platform_sync?.status !== 'syncing') return ''
  const note = task.platform_sync.message
  if (/确认官网已接收视频文件|等待官网显示上传进度/.test(note)) return '等待平台接收视频'
  if (/等待视频上传完成|等待上传或转码完成/.test(note)) return '等待上传或转码完成'
  if (note.includes('等待原视频预览加载')) return '等待视频预览加载'
  return ''
}

watch(recordHistory, batches => {
  const active = new Set<string>()
  for (const task of batches.flatMap(batch => batch.tasks)) {
    const step = wechatStep(task)
    if (!step) continue
    active.add(task.id)
    if (wechatSteps.get(task.id)?.step !== step) {
      wechatSteps.set(task.id, { step, since: Date.parse(task.platform_sync?.updated_at ?? '') || Date.now() })
    }
  }
  for (const id of wechatSteps.keys()) if (!active.has(id)) wechatSteps.delete(id)
})

function progressNote(task: Task) {
  const sync = task.platform_sync
  if (!sync) return ''
  const waiting = wechatSteps.get(task.id)
  if (waiting && wechatStep(task) === waiting.step) {
    const seconds = Math.max(0, Math.floor((Date.now() - waiting.since) / 1000))
    const elapsed = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
    return waiting.step + '，已等待 ' + elapsed + '。请保留视频号发布页，工作台会自动继续。'
  }
  const planned = Date.parse(task.native_schedule_at ?? '') || 0
  const now = Date.now()
  const recent = Math.max(planned, Date.parse(sync.updated_at ?? '') || 0) >= now - 7 * 86400000
  const detail = sync.message.split('｜作品回查：')[1]
  if (task.status === 'submitted' && planned && planned <= now && sync.status === 'submitted') {
    return (recent ? '已到预约时间，工作台将自动核对是否公开。' : '已到预约时间，请回查作品状态。') +
      (detail ? '上次核对结果为「' + detail + '」' : '暂未核实公开，请勿重复提交。')
  }
  if (task.status === 'uncertain' && sync.status === 'uncertain' && recent) {
    const note = sync.message.replace('未读到平台确认，请先在平台作品管理核对结果。', '暂未收到平台确认。')
    return [note, /请勿重复/.test(note) ? '工作台会自动回查作品。' : '工作台会自动回查作品，请勿重复提交。'].join(' ')
  }
  return sync.message
}

function recordState(task: Task) {
  if (task.platform_sync?.status === 'retry_check' || task.platform_sync?.status === 'retry_confirm') return { state: task.platform_sync.status, label: syncStatuses[task.platform_sync.status] }
  if (canCheckPublication(task) && task.native_schedule_at && task.status === 'submitted' && Date.parse(task.native_schedule_at) <= Date.now()) return { state: 'submitted', label: '已到预约时间，待核实' }
  if (task.native_schedule_at && task.status === 'submitted' && task.platform_sync?.status === 'submitted') {
    return { state: 'submitted', label: '平台已确认预约' }
  }
  if (task.status === 'submitted' && task.platform_sync?.status === 'submitted') {
    return { state: 'submitted', label: '平台已接收' }
  }
  if (task.status === 'manual' && task.platform_sync) {
    const state = task.platform_sync.status
    const message = task.platform_sync.message.split('｜作品回查')[0]
    if (state === 'ready' && /封面需手动设置|封面可能需要手动确认|平台未确认封面/.test(message)) {
      return { state: 'cover_pending', label: '封面待确认' }
    }
    if (state === 'ready' && /未确认视频上传完成|没有确认本次视频/.test(message)) {
      return { state: 'failed', label: '上传待确认' }
    }
    if (state === 'ready' && /创作声明未填好|未保存本次选定的创作声明/.test(message)) {
      return { state: 'failed', label: '创作声明待确认' }
    }
    if (state === 'ready' && /B 站投稿待确认|平台要求核对发布时间/.test(message)) {
      return { state: 'failed', label: '投稿项待确认' }
    }
    if (state === 'ready' && /平台预约待确认|预约时间未填好|未保存预约时间/.test(message)) {
      return { state: 'failed', label: '预约待确认' }
    }
    if (state === 'ready' && task.platform_sync.message.startsWith('B 站未受理投稿：')) {
      return { state: 'failed', label: '平台未受理' }
    }
    if (state === 'cover_pending' && task.platform_sync.message.startsWith('视频号上传或转码尚未完成')) {
      return { state, label: '上传或转码待确认' }
    }
    if (state === 'ready' && task.native_schedule_at) return { state, label: '已填好，等你提交预约' }
    if (state === 'copy_changed' && task.native_schedule_at) return { state, label: '已修改，待同步' }
    return { state, label: syncStatuses[state] }
  }
  return { state: task.status, label: statuses[task.status as keyof typeof statuses] || task.status }
}

function recordStates(tasks: Task[]) {
  const groups = new Map<string, { state: string; label: string; count: number }>()
  for (const task of tasks) {
    const status = recordState(task)
    const existing = groups.get(status.label)
    if (existing) existing.count++
    else groups.set(status.label, { ...status, count: 1 })
  }
  return [...groups.values()]
}
const profileAccount = computed(() => savedAccounts.value.find(account => account.id === browserProfile.value))
const syncPlatformName = (id: string) => id === 'wechat' ? '视频号' : platformInfo(id)?.name ?? id
const metricLabels = { views: '播放', likes: '喜欢', comments: '评论', shares: '转发' } as const
const metricNames = Object.keys(metricLabels) as (keyof typeof metricLabels)[]
function metricSource(snapshot: VideoSnapshot | CollectedWork) {
  if (!('source' in snapshot)) return isCurrentReading(snapshot) ? '平台自动采集' : '历史快照'
  if (snapshot.source === 'manual') return '手动录入'
  if (snapshot.source === 'wechat_single_video') return `单篇视频 · ${snapshot.period || '范围以后台为准'}`
  return '视频号助手 · 最近视频'
}

type CollectedWork = Pick<VideoSnapshot, 'id' | 'title' | 'views' | 'likes' | 'comments' | 'shares' | 'observed_at' | 'published_at'> &
  { platform: string; work_id: string; account_id: string; account_label: string; url: string; cover_url?: string }
type CollectorAccount = { id: string; platform: string; label: string; status: string; count: number; checked_at: string }
type OperationsOverview = {
  start_date: string; end_date: string; new_views: number | null; views_days: number;
  net_followers: number | null; follower_accounts?: number;
  new_interactions: number | null; interaction_days: number; interaction_rate: number | null;
  new_works: number | null; dated_works: number
}
const operationsOverview = ref<OperationsOverview>()
const overviewError = ref('')
const followerCards = ref<FollowerCard[]>([])
const followerError = ref('')
const dataView = ref<'dashboard' | 'works'>('dashboard')
const collected = ref<{ works: CollectedWork[]; accounts: CollectorAccount[] }>({ works: [], accounts: [] })
const activeCollected = ref<CollectedWork>()
const collectNotice = ref('')
const collectBusy = ref(false)
let nextBoardRefresh = 0
let fastMetricsRefreshUntil = 0
let dataRefresh: Promise<void> | undefined
const boardMetrics = ref<Record<string, VideoSnapshot>>({})
function platformWorkKey(task: Task) {
  if (task.platform_work_id) return task.platform + '/' + task.platform_work_id
  try {
    const url = new URL(task.url)
    const hosts: Record<string, string> = { douyin: 'www.douyin.com', bilibili: 'www.bilibili.com', xiaohongshu: 'www.xiaohongshu.com' }
    if (url.protocol === 'https:' && hosts[task.platform] === url.hostname &&
        /^\/(?:video|explore)\/[\w]+\/?$/.test(url.pathname)) return task.platform + '/' + url.pathname.split('/')[2]
  } catch { /* A manually registered task can have no public URL. */ }
  return ''
}
const collectedByWork = computed(() => new Map(collected.value.works.map(work => [
  work.account_id + '/' + work.platform + '/' + work.work_id, work,
])))
function collectedSnapshot(task: Task) {
  return collectedByWork.value.get(task.account_id + '/' + platformWorkKey(task))
}
const checkedByAccount = computed(() => new Map(collected.value.accounts.map(a => [a.id, a.checked_at])))
function isCurrentReading(work: CollectedWork) {
  return work.observed_at === checkedByAccount.value.get(work.account_id)
}
function cumulativeSnapshot(task: Task) {
  const source = collectedSnapshot(task)
  const saved = boardMetrics.value[task.id]
  if (saved && (!source || Date.parse(saved.observed_at) > Date.parse(source.observed_at))) return saved
  return source
}

// Both views consume this projection. Only platform IDs can link a publication to a collector row.
const workData = computed(() => {
  const linked = new Set<string>()
  const tasks = batches.value.flatMap(batch => batch.tasks.filter(work => work.status === 'published').map(work => {
    const source = collectedSnapshot(work)
    const snapshot = includeHistory.value ? cumulativeSnapshot(work) : source
    const duplicate = !!source && linked.has(source.id)
    if (source) linked.add(source.id)
    const task = { ...work, title: source?.title || work.title, account_label: source?.account_label || work.account_label,
      assetId: batch.asset.id, coverId: work.cover?.id ?? batch.cover?.id }
    return { task, snapshot, batch, source, duplicate, videoUrl: source?.url || task.url }
  })).filter(row => !row.duplicate && (includeHistory.value ||
    (row.snapshot && 'work_id' in row.snapshot && isCurrentReading(row.snapshot))))
  const imported = collected.value.works.filter(work => !linked.has(work.id) && (includeHistory.value || isCurrentReading(work)))
    .sort((a, b) => (b.published_at || b.observed_at).localeCompare(a.published_at || a.observed_at))
  return { tasks, imported }
})
const publishedWorkRows = computed(() => workData.value.tasks.filter(({task}) => !dataPlatform.value || task.platform === dataPlatform.value))
const importedWorkRows = computed(() => workData.value.imported.filter(work => !dataPlatform.value || work.platform === dataPlatform.value))
const worksTotal = computed(() => publishedWorkRows.value.length + importedWorkRows.value.length)
const visibleReadings = computed(() => [
  ...publishedWorkRows.value.flatMap(row => row.snapshot ?? []), ...importedWorkRows.value,
])
const workTotals = computed(() => metricNames.map(key => {
  const values = visibleReadings.value.flatMap(row => row[key] ?? [])
  return { key, count: values.length, value: values.length ? values.reduce((a,b) => a+b, 0).toLocaleString('zh-CN') : '—' }
}))
const lastObserved = computed(() => visibleReadings.value.map(row => row.observed_at).sort().at(-1))
const showWorkActions = computed(() => importedWorkRows.value.length > 0 || publishedWorkRows.value.some(({ task, snapshot, videoUrl }) =>
  videoUrl || task.platform === 'wechat' || !snapshot))
const metricsCurrent = computed(() => metricsTask.value
  ? (includeHistory.value ? cumulativeSnapshot(metricsTask.value) : collectedSnapshot(metricsTask.value)) ?? metricsHistory.value[0]
  : undefined)
const earlierMetrics = computed(() => metricsHistory.value.filter(snapshot => snapshot.id !== metricsCurrent.value?.id))

function missingWorkMetrics(task: Task) {
  const account = collected.value.accounts.find(item => item.id === task.account_id)
  if (!account) return '暂无数据'
  if (account.status === 'account') return '采集账号需核对'
  if (account.status === 'unbound') return '待登记采集账号'
  if (!platformWorkKey(task)) return '待关联平台作品'
  if (account.status === 'ok' || account.status === 'empty' || account.status === 'partial') return '暂未采集到此作品'
  return '待采集'
}
const dashboardEntries = computed(() => {
  const pending = batches.value.flatMap(batch => batch.tasks.filter(work => work.status !== 'published').map(work => {
    const state = recordState(work)
    const scheduledAt = !['deleted', 'cancelled', 'failed'].includes(state.state)
      ? work.native_schedule_at || (batch.schedule?.status === 'pending' ? batch.schedule.at : undefined) : undefined
    return { work, batchId: batch.id, assetId: batch.asset.id, coverId: work.cover?.id ?? batch.cover?.id, date: batch.created_at,
      scheduledAt, confirmedSchedule: work.status === 'submitted' && work.platform_sync?.status === 'submitted' ? work.native_schedule_at : undefined,
      state: state.state, status: state.label, metricsId: work.id }
  }))
  const tasks = workData.value.tasks.map(({task, batch, source, snapshot}) => ({
    work: task, batchId: batch.id, assetId: task.assetId, coverId: task.coverId, coverUrl: source?.cover_url,
    date: snapshot?.published_at || batch.created_at, publishedAt: snapshot?.published_at,
    state: 'published', status: '已发布', metricsId: task.id,
  }))
  const imported = workData.value.imported.map(work => ({
    work, batchId: '', assetId: '', coverUrl: work.cover_url, date: work.published_at || work.observed_at, publishedAt: work.published_at, state: 'published', status: '由平台同步', metricsId: work.id,
  }))
  return [...pending, ...tasks, ...imported].sort((a,b) => b.date.localeCompare(a.date))
})
const allBoardMetrics = computed(() => Object.fromEntries([
  ...workData.value.tasks.flatMap(({task, snapshot}) => snapshot ? [[task.id, snapshot] as const] : []),
  ...workData.value.imported.map(work => [work.id, work] as const),
]))

let collectionRun: { account_ids: string[]; started_at: string; blocked: string[] } | undefined
function updateCollectionProgress() {
  const run = collectionRun
  if (!run) return
  const done = collected.value.accounts.filter(a => run.account_ids.includes(a.id) &&
    Date.parse(a.checked_at) >= Date.parse(run.started_at))
  const total = run.account_ids.length
  const complete = done.length === total
  const expired = Date.now() >= fastMetricsRefreshUntil
  const missing = done.filter(a => !['ok', 'partial', 'empty'].includes(a.status))
  const partial = done.filter(a => a.status === 'partial').length
  const lines = [
    complete ? '作品采集结束' : expired ? '部分账号尚未返回' : '正在采集作品',
    done.length + '/' + total + ' 个账号已返回',
    '读到 ' + done.reduce((sum, a) => sum + a.count, 0) + ' 条作品',
  ]
  if (partial) lines.push(partial + ' 个账号仅读到部分数据')
  if (missing.length) lines.push(missing.length + ' 个账号未读到指标，保留历史数据')
  collectNotice.value = [lines.join(' · '), ...run.blocked].join('。')
  if (complete || expired) {
    collectionRun = undefined
    collectBusy.value = false
    fastMetricsRefreshUntil = 0
  }
}

async function runCollector() {
  if (collectBusy.value) return
  collectBusy.value = true
  collectNotice.value = '正在安排采集…'
  try {
    const run = await api<NonNullable<typeof collectionRun>>('/creator-metrics/open', { method: 'POST' })
    if (!run.account_ids.length) {
      collectNotice.value = run.blocked.join('。') || '没有可采集的账号，请先检查账号管理。'
      collectBusy.value = false
      return
    }
    collectionRun = run
    fastMetricsRefreshUntil = Date.now() + 180000
    nextBoardRefresh = 0
    updateCollectionProgress()
    await loadData(true)
  } catch (error) {
    collectNotice.value = (error as Error).message
    collectionRun = undefined
    collectBusy.value = false
  }
}

function openDashboardWork(id: string) {
  const task = batches.value.flatMap(batch => batch.tasks).find(item => item.id === id)
  if (task) void openMetrics(task)
  else activeCollected.value = collected.value.works.find(work => work.id === id)
}

async function loadOverview() {
  overviewError.value = ''
  try {
    operationsOverview.value = await api<OperationsOverview>('/operations-overview')
  } catch (error) {
    overviewError.value = (error as Error).message
  }
}

async function loadFollowers() {
  followerError.value = ''
  try {
    followerCards.value = await api<FollowerCard[]>('/followers')
  } catch (error) {
    followerError.value = (error as Error).message
  }
}

function loadData(quiet = false) {
  dataRefresh ??= fetchWorkData(quiet).finally(() => { dataRefresh = undefined })
  return dataRefresh
}

async function fetchWorkData(quiet: boolean) {
  if (!quiet) {
    loadingData.value = true
    dataError.value = ''
  }
  const dashboard = Promise.all([loadOverview(), loadFollowers()])
  try {
    const [{ history, imported }, totals] = await Promise.all([
      api<typeof collected.value>('/creator-metrics').then(async imported => ({ imported, history: await api<Batch[]>('/batches') })),
      api<Record<string, VideoSnapshot>>('/work-metrics?cumulative_only=true'),
    ])
    batches.value = history
    if (activeCollected.value) activeCollected.value = imported.works.find(work => work.id === activeCollected.value?.id)
    boardMetrics.value = totals
    collected.value = imported
    updateCollectionProgress()
  } catch (e) {
    if (collectionRun) {
      updateCollectionProgress()
      collectNotice.value = '暂时无法刷新采集结果，请检查工作台服务。'
    }
    if (!quiet) dataError.value = (e as Error).message
  } finally {
    await dashboard
    loadingData.value = false
  }
}

function saveDraft() {
  try {
    localStorage.setItem('publish-draft', JSON.stringify({ ...draft, otherVideos: videoDrafts.value }))
    draftSaved()
    draftStorageError.value = false
  } catch {
    draftStorageError.value = true
  }
}

async function api<T>(route: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api${route}`, init)
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const detail = body?.detail
    const issue = route.startsWith('/leads') && Array.isArray(detail) ? detail[0] : undefined
    if (issue?.loc?.[1] === 'leads' && typeof issue.loc[2] === 'number') {
      const message = String(issue.msg).replace(/^Value error, /, '')
      throw new Error(`第 ${issue.loc[2] + 1} 条线索的 ${issue.loc[3] ?? '记录'}有误。${message}`)
    }
    throw new Error(typeof detail === 'string' ? detail : '操作未完成，请检查输入后重试。')
  }
  return response.json()
}

function json(method: string, body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

function extensionRequest(action: 'ping' | 'sync' | 'account-open' | 'account-status' | 'open-editor', taskId?: string, platform?: string) {
  return new Promise<ExtensionResult>((resolve, reject) => {
    const id = crypto.randomUUID()
    const timeout = window.setTimeout(() => {
      window.removeEventListener('message', receive)
      reject(new Error(action === 'ping'
        ? '请在装有「卓力格工作台同步助手」的浏览器中打开工作台并刷新页面。'
        : '扩展响应超时，请检查官方页面是否已加载。'))
    }, action === 'ping' ? 1500 : 12000)

    function receive(event: MessageEvent) {
      if (event.source !== window || event.origin !== location.origin ||
          event.data?.source !== 'zolytech-extension' || event.data?.id !== id) return
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
      if (event.data.result?.ok) resolve(event.data.result)
      else reject(new Error(event.data.result?.error || '无法启动平台同步。'))
    }

    window.addEventListener('message', receive)
    window.postMessage({ source: 'zolytech-workbench', action, id, taskId, platform, protocol: WORKBENCH_PROTOCOL }, location.origin)
  })
}

async function openMetrics(task: Task) {
  metricsTask.value = task
  metricsHistory.value = []
  metricsVideos.value = []
  metricsSelection.value = -1
  metricsManual.value = false
  for (const key of metricNames) metricsInputs[key] = ''
  metricsError.value = ''
  metricsDialog.value?.showModal()
  metricsBusy.value = true
  try {
    metricsHistory.value = await api<VideoSnapshot[]>(`/tasks/${task.id}/work-metrics`)
  } catch (e) {
    metricsError.value = (e as Error).message
  } finally {
    metricsBusy.value = false
  }
}

async function openWechatMetricsStudio(task: Task) {
  if (openingWechatStudio.value || refreshingMetric.value) return
  openingWechatStudio.value = true
  refreshMetricErrors[task.id] = ''
  metricsError.value = ''
  try {
    await api(`/tasks/${task.id}/work-metrics/read?open_only=true`, { method: 'POST' })
  } catch (e) {
    if (metricsDialog.value?.open) metricsError.value = (e as Error).message
    else refreshMetricErrors[task.id] = (e as Error).message
  } finally {
    openingWechatStudio.value = false
  }
}

function matchVideo(task: Task, videos: RecentVideo[], history: VideoSnapshot[]) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  const prior = history.find(item => item.source === 'wechat_studio' && item.published_at.includes(':'))
  const title = normalize(task.title)
  const description = normalize(task.description)
  const matches = videos.filter(video => {
    const text = normalize(video.title)
    if (!text) return false
    if (prior) return video.published_at === prior.published_at && text === normalize(prior.title)
    return (title && text === title) || (text.length >= 8 && description.startsWith(text))
      || (description.length >= 8 && text.startsWith(description))
  })
  return matches.length === 1 ? matches[0] : undefined
}

async function persistMetrics(task: Task, values: object) {
  const snapshot = await api<VideoSnapshot>(`/tasks/${task.id}/work-metrics`, json('POST', values))
  if (snapshot.source !== 'wechat_single_video') boardMetrics.value[task.id] = snapshot
  if (metricsTask.value?.id === task.id) {
    metricsHistory.value = [snapshot, ...metricsHistory.value].slice(0, 30)
    metricsManual.value = false
    for (const key of metricNames) metricsInputs[key] = ''
    metricsVideos.value = []
    metricsSelection.value = -1
  }
}

async function refreshWorkMetrics(task: Task) {
  if (refreshingMetric.value || openingWechatStudio.value || metricsBusy.value) return
  refreshingMetric.value = task.id
  refreshMetricErrors[task.id] = ''
  metricsError.value = ''
  metricsVideos.value = []
  metricsSelection.value = -1
  try {
    const [videos, history] = await Promise.all([
      api<RecentVideo[]>(`/tasks/${task.id}/work-metrics/read`, { method: 'POST' }),
      api<VideoSnapshot[]>(`/tasks/${task.id}/work-metrics`),
    ])
    const match = matchVideo(task, videos, history)
    if (match) {
      await persistMetrics(task, match)
      return
    }
    if (!metricsDialog.value?.open) await openMetrics(task)
    metricsVideos.value = videos
    metricsError.value = '未自动匹配到这条作品。请核对账号、文案和发布时间，再选择对应视频。'
  } catch (e) {
    if (metricsDialog.value?.open) metricsError.value = (e as Error).message
    else refreshMetricErrors[task.id] = (e as Error).message
  } finally {
    refreshingMetric.value = ''
  }
}

async function saveMetrics() {
  const video = metricsVideos.value[metricsSelection.value]
  if (!metricsTask.value || metricsBusy.value || refreshingMetric.value || (!metricsManual.value && !video)) return
  metricsBusy.value = true
  metricsError.value = ''
  try {
    const values = metricsManual.value
      ? { source: 'manual', ...Object.fromEntries(metricNames.map(key => [key, metricsInputs[key] === '' ? null : metricsInputs[key]])) }
      : video!
    await persistMetrics(metricsTask.value, values)
  } catch (e) {
    metricsError.value = (e as Error).message
  } finally {
    metricsBusy.value = false
  }
}

async function fetchRecordPage() {
  if (recordView.value === 'draft') return
  const request = ++recordPageRequest
  const query = new URLSearchParams({ page: String(recordPage.value), page_size: String(recordPageSize.value),
    search: recordQuery.value.trim(), platform: recordPlatform.value,
    status: recordView.value === 'published' ? 'history' : recordStatus.value })
  recordPageLoading.value = true
  try {
    const result = await api<{ items: Batch[]; total: number; page: number }>(`/publish-records?${query}`)
    if (request !== recordPageRequest) return
    recordHistory.value = result.items
    recordTotal.value = result.total
    recordPage.value = result.page
  } finally {
    if (request === recordPageRequest) recordPageLoading.value = false
  }
}

function updateRecordBatch(batch: Batch) {
  recordHistory.value = recordHistory.value.map(item => item.id === batch.id ? batch : item)
}

function goRecordPage(pageNumber: number) {
  recordPage.value = Math.max(1, Math.min(recordPageCount.value, pageNumber))
  expandedBatch.value = ''
  void fetchRecordPage().catch(e => { error.value = (e as Error).message })
}

watch([recordQuery, recordPlatform, recordStatus, recordView, recordPageSize], () => {
  window.clearTimeout(recordFilterTimer)
  recordPageRequest++
  recordPage.value = 1
  if (recordView.value === 'draft' || page.value !== 'records') { recordPageLoading.value = false; return }
  recordPageLoading.value = true
  recordFilterTimer = window.setTimeout(() => void fetchRecordPage().catch(e => { error.value = (e as Error).message }), 180)
})

async function refreshRecords() {
  if (refreshing) return
  refreshing = true
  const revision = recordsRevision
  try {
    const [history] = await Promise.all([api<Batch[]>('/batches'), page.value === 'records' ? fetchRecordPage() : undefined])
    if (revision === recordsRevision) batches.value = history
  } finally {
    refreshing = false
  }
}

async function reloadPublishRecords() {
  refreshingRecords.value = true
  error.value = ''
  try {
    await refreshRecords()
    const due = recordHistory.value.flatMap(batch => batch.tasks).filter(task => canCheckPublication(task) &&
      !(task.status === 'submitted' && task.native_schedule_at && Date.parse(task.native_schedule_at) > Date.now()))
    if (due.length) {
      const { queued } = await api<{ queued: number }>('/publish/checks', json('POST', { task_ids: due.map(task => task.id) }))
      if (queued) {
        refreshPublishStatusUntil = Date.now() + 60000
        feedback.value = `已安排回查 ${queued} 个平台任务。`
      }
    }
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    refreshingRecords.value = false
  }
}

function changeRecordView(view: typeof recordView.value) {
  recordView.value = view
  recordStatus.value = ''
}

function confirmDelete(batch: Batch) {
  batchToDelete.value = batch
  deleteError.value = ''
  deleteDialog.value?.showModal()
}

async function deleteBatch() {
  const batch = batchToDelete.value
  if (pending.value || deleteSubmitting.value || !batch) return
  const cancelSync = deleteCancelsSync.value
  pending.value = 'delete'
  deleteError.value = ''
  error.value = ''
  feedback.value = ''
  try {
    await api<{ ok: boolean }>(`/batches/${batch.id}${cancelSync ? '?cancel_sync=true' : ''}`, { method: 'DELETE' })
    recordsRevision += 1
    batches.value = batches.value.filter(item => item.id !== batch.id)
    recordHistory.value = recordHistory.value.filter(item => item.id !== batch.id)
    for (const task of batch.tasks) delete editing.value[task.id]
    deleteDialog.value?.close()
    await refreshRecords().catch(() => {})
    feedback.value = cancelSync ? '已取消工作台任务并删除记录。' : '已删除发布记录。'
  } catch (e) {
    deleteError.value = (e as Error).message
    await refreshRecords().catch(() => {})
  } finally {
    pending.value = ''
  }
}

function canOpenEditor(task: Task) {
  return task.status === 'manual' && (task.platform_sync?.status === 'cover_pending' ||
    task.platform_sync?.status === 'ready')
}

function needsEditorResync(task: Task) {
  return !!task.account_id && missingOfficialEditors.has(task.id)
}

function continuePublishing(task: Task) {
  return needsEditorResync(task) ? syncPlatform(task, true) : openOfficialEditor(task)
}

function canEditCopy(task: Task) {
  const state = task.platform_sync?.status
  if (task.status !== 'manual' || task.platform_work_id) return false
  return task.publish_mode === 'automatic' ? state === 'ready' || state === 'failed' || state === 'copy_changed' || state === 'cover_pending'
    : !state || ['ready', 'cover_pending', 'failed', 'copy_changed'].includes(state)
}

function canSync(task: Task) {
  if (task.platform_work_id && nativeSchedulePlatforms.has(task.platform)) return false
  if (!task.account_id && profileAccount.value && profileAccount.value.platform !== task.platform) return false
  const state = task.platform_sync?.status
  if (task.account_id && nativeSchedulePlatforms.has(task.platform) && !task.platform_work_id && ['uncertain', 'retry_confirm'].includes(state ?? '')) return true
  return platformInfo(task.platform)?.supports_sync && ['manual', 'failed'].includes(task.status) &&
    (!state || state === 'failed' || state === 'launch_failed' || state === 'cover_pending' || state === 'copy_changed' || (state === 'queued' && !!task.account_id))
}

async function syncPlatform(task: Task, resync = false) {
  if (pending.value || !(resync ? task.account_id && canOpenEditor(task) : canSync(task))) return
  const confirmRetry = task.platform_sync?.status === 'retry_confirm' ? task.platform_sync.attempt_id : undefined
  if (confirmRetry && !window.confirm('请确认已在原发布页和平台作品管理中核对，此作品尚未发布或预约。确认后将重新上传并尝试发布。')) return
  pending.value = task.id
  error.value = ''
  feedback.value = ''
  try {
    if (task.account_id) {
      const profile = await currentSyncProfile(task.publish_mode === 'automatic' ? [task.platform] : [], task.platform === 'bilibili')
      const query = new URLSearchParams()
      if (profile !== undefined) query.set('current_profile', profile)
      if (resync) query.set('resync', 'true')
      if (confirmRetry) query.set('confirm_retry', confirmRetry)
      const suffix = query.size ? `?${query}` : ''
      const result = await api<{ batch_id?: string; local_sync_profile?: string; checking?: boolean; needs_edit?: boolean }>(`/tasks/${task.id}/queue-sync${suffix}`, { method: 'POST' })
      missingOfficialEditors.delete(task.id)
      if (result.checking || result.needs_edit) {
        await refreshRecords()
        feedback.value = result.checking ? '正在核对平台作品，确认结果后再重试。' : '原预约时间已失效，请修改任务时间。'
        return
      }
      if (result.batch_id && result.local_sync_profile !== undefined) {
        void runQueuedBatch(result.batch_id, result.local_sync_profile, task.id)
      }
    } else {
      const extension = await extensionRequest('ping')
      if (!extension.egoBound || extension.protocol !== WORKBENCH_PROTOCOL || !extension.mediaSync || !extension.platforms?.includes(task.platform)) {
        throw new Error('同步助手版本不匹配。请在 ego lite 中连接新版同步助手，再刷新工作台。')
      }
      await extensionRequest('sync', task.id, task.platform)
    }
    await refreshRecords()
    feedback.value = task.publish_mode === 'automatic'
      ? `${syncPlatformName(task.platform)}已排队，请在发布记录查看同步助手的连接和上传进度。`
      : `${syncPlatformName(task.platform)}同步已排队，请在打开的官方页面核对素材和文案。`
  } catch (e) {
    error.value = (e as Error).message
    await refreshRecords().catch(() => {})
  } finally {
    pending.value = ''
  }
}

async function openOfficialEditor(task: Task) {
  if (pending.value || !canOpenEditor(task)) return
  pending.value = task.id
  error.value = ''
  feedback.value = ''
  try {
    const extension = await extensionRequest('ping').catch(() => undefined)
    const local = extension?.egoBound && extension.officialEditor && extension.profile === syncProfileOf(task)
    if (!local && !task.account_id) throw new Error('请重新加载「卓力格工作台同步助手」，然后刷新工作台。')
    const result = local
      ? await extensionRequest('open-editor', task.id)
      : await api<ExtensionResult>(`/tasks/${task.id}/open-editor`, { method: 'POST' })
    feedback.value = result.matchedByCopy
      ? '已打开文案相同的官方编辑页，请核对视频素材。'
      : '已打开这条任务的官方发布页。'
  } catch (e) {
    const message = (e as Error).message
    if (task.account_id && /^(原发布页已关闭或离开编辑状态|当前窗口没有找到原发布页)/.test(message)) {
      missingOfficialEditors.add(task.id)
    }
    error.value = message
  } finally {
    pending.value = ''
  }
}

async function openPublishCheck(task: Task) {
  if (pending.value) return
  pending.value = task.id
  error.value = ''
  feedback.value = ''
  try {
    await api(`/tasks/${task.id}/check-publish`, { method: 'POST' })
    refreshPublishStatusUntil = Date.now() + 45000
    feedback.value = '已安排在后台核对平台作品状态。'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function runPublishCheck() {
  if (!/^[0-9a-f]{32}$/.test(publishCheckTaskId)) return
  expandedBatch.value = batches.value.find(batch => batch.tasks.some(task => task.id === publishCheckTaskId))?.id ?? ''
  const task = batches.value.flatMap(batch => batch.tasks).find(item => item.id === publishCheckTaskId)
  if (task) await openPublishCheck(task)
}

function supportsAutomaticSync(extension: ExtensionResult | undefined, platform: string) {
  const platforms = extension?.autoPublishPlatforms ?? (extension?.autoPublish ? ['douyin'] : [])
  return platforms.includes(platform)
}

async function currentSyncProfile(automaticPlatforms: string[], needsBilibiliDeclaration = false) {
  const matches = (extension: ExtensionResult | undefined) => extension?.egoBound && extension.queueOrigin === location.origin && extension.protocol === WORKBENCH_PROTOCOL &&
    typeof extension.profile === 'string' && extension.mediaSync && extension.publishRevision === PUBLISH_WORKER_REVISION &&
    (!needsBilibiliDeclaration || extension.bilibiliManualDeclaration) &&
    automaticPlatforms.every(platform => supportsAutomaticSync(extension, platform))
  let extension = await extensionRequest('ping').catch(() => undefined)
  if (!automaticPlatforms.length) {
    if (matches(extension) && extension?.parallelSync && extension.autoPublish) return extension.profile
    return
  }
  if (!matches(extension)) {
    extension = await extensionRequest('ping').catch(() => undefined)
    if (!matches(extension)) {
      return undefined
    }
  }
  return extension?.profile
}

function syncProfileOf(task: Task) {
  return task.account_id === `default-${task.platform}` ? '' : task.account_id
}

async function runQueuedBatch(queuedBatchId: string, queuedProfile: string, onlyTaskId?: string) {
  if (!/^[0-9a-f]{32}$/.test(queuedBatchId) || !/^(?:[0-9a-f]{32})?$/.test(queuedProfile)) return
  const pause = () => new Promise(resolve => window.setTimeout(resolve, 1800))
  const fail = (task: Task, message: string) => api(`/tasks/${task.id}/queue-sync`, {
    ...json('PATCH', { message: message.slice(0, 500) }),
    headers: { 'Content-Type': 'application/json', 'X-Zolytech-Sync': '1' },
  })
  try {
    let extension: ExtensionResult | undefined
    let failure = ''
    try {
      extension = await extensionRequest('ping')
      if (!extension.egoBound || extension.protocol !== WORKBENCH_PROTOCOL || extension.profile !== queuedProfile || !extension.mediaSync || extension.publishRevision !== PUBLISH_WORKER_REVISION) {
        throw new Error('这个窗口未连接支持封面和话题的新版同步助手，请重新加载助手后重试。')
      }
    } catch (e) {
      failure = (e as Error).message
    }
    while (true) {
      const batch = await api<Batch>(`/batches/${queuedBatchId}`)
      if (batches.value.some(item => item.id === batch.id)) {
        batches.value = batches.value.map(item => item.id === batch.id ? batch : item)
      } else batches.value = [batch, ...batches.value]
      updateRecordBatch(batch)
      const tasks = batch.tasks.filter(task => syncProfileOf(task) === queuedProfile)
      if (tasks.length) expandedBatch.value ||= batch.id
      const queued = tasks.filter(task => task.platform_sync?.status === 'queued' && (!onlyTaskId || task.id === onlyTaskId))
      if (!queued.length) break
      const running = tasks.filter(task => ['syncing', 'waiting_login', 'submitting'].includes(task.platform_sync?.status ?? ''))
      const task = queued.find(candidate => !running.some(current => !extension?.parallelSync || current.platform === candidate.platform))
      if (!task) {
        await pause()
        continue
      }
      if (failure || !extension?.platforms?.includes(task.platform)) {
        await fail(task, failure || '请更新扩展后再同步此平台。')
        continue
      }
      if (task.publish_mode === 'automatic' && !supportsAutomaticSync(extension, task.platform)) {
        await fail(task, '此账号窗口还在使用旧版同步助手，请在浏览器扩展页重新加载后重试。')
        continue
      }
      try {
        const { identities } = await extensionRequest('account-status').catch(() => ({ identities: undefined }))
        const account = savedAccounts.value.find(account => account.id === task.account_id)
        if (account?.external_id && identities?.[task.platform] && account.external_id !== identities[task.platform]) {
          await fail(task, '当前登录 ID 与任务绑定账号不同，请切换正确账号后重试。')
          continue
        }
        await extensionRequest('sync', task.id, task.platform)
      } catch (e) {
        const message = (e as Error).message
        // Another batch may already hold the platform lock in this window.
        if (!/已有平台正在同步|扩展还有同步任务/.test(message)) {
          await fail(task, message)
        }
      }
      await pause()
    }
  } catch (e) {
    error.value = (e as Error).message
  }
}

async function load() {
  error.value = ''
  try {
    const [available, history, accounts] = await Promise.all([
      api<Platform[]>('/platforms'), api<Batch[]>('/batches'), api<SavedAccount[]>('/accounts'),
    ])
    platforms.value = available
    batches.value = history
    savedAccounts.value = accounts
    if (page.value === 'records') await fetchRecordPage()
  } catch {
    error.value = '无法连接工作台服务。请确认服务已启动，然后重试。'
  }
}

function uploadVideos(files: File[], replace = false) {
  const replaceId = replace ? draft.asset?.id : undefined
  return runUploads(prepareUploads(files, failedUploads.value, replaceId))
}

function clearFailures() {
  forgetUploads(failedUploads.value)
  failedUploads.value = []
}

async function runUploads(items: UploadItem[]) {
  if (!items.length || pending.value || capturingCover.value) return
  const keys = new Set(items.map(item => item.key))
  failedUploads.value = failedUploads.value.filter(item => !keys.has(item.key))
  uploadError.value = ''
  const problems: string[] = []
  pending.value = 'upload'
  try {
    for (const [index, item] of items.entries()) {
      const { name, size, replaceId } = item
      uploadProgress.value = `正在处理 ${index + 1}/${items.length} · ${name}`
      if (!name.toLowerCase().endsWith('.mp4') || !size || size > 250 * 1024 * 1024) {
        problems.push(`${name}：请选择 250 MB 以内的有效 MP4 视频`)
        forgetUploads([item])
        continue
      }
      volatileUploads.value = !rememberUpload(item)
      let asset: Asset
      try {
        asset = await sendVideo(item)
      } catch (error) {
        if (error instanceof UploadRejected) {
          problems.push(`${name}：${error.message}`)
          forgetUploads([item])
        } else {
          const problem = error instanceof TypeError || error instanceof DOMException
            ? '连接中断或超时，重试时将先核对回执' : (error as Error).message
          failedUploads.value.push({ ...item, problem })
        }
        continue
      }
      markUploaded(item.key)
      if (stagedVideos.value.some(video => video.asset?.id === asset.id)) {
        saveDraft()
        continue
      }
      if (!draft.asset || draft.asset.id === replaceId) {
        draft.asset = asset
        if (replaceId) {
          coverSource.value = undefined
          coverError.value = ''
          coverVideoShape.value = undefined
          submission.value = undefined
          automaticAccounts.value = []
          requestId.value = ''
          feedback.value = '已更换视频，请核对原有封面、文案和发布账号。'
        }
      } else {
        videoDrafts.value.push({
          ...emptyDraft(), asset, selected: [...draft.selected], timing: draft.timing, publishAt: draft.publishAt,
        })
        if (replaceId) feedback.value = '原稿已切换，已将重试成功的视频另存为新草稿。'
      }
      saveDraft()
    }
  } finally {
    uploadProgress.value = ''
    uploadError.value = problems.join('；')
    pending.value = ''
  }
}

function chooseFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  void uploadVideos(Array.from(input.files ?? []), input === fileInput.value && Boolean(draft.asset))
  input.value = ''
}

function dropFile(event: DragEvent) {
  dragging.value = false
  void uploadVideos(Array.from(event.dataTransfer?.files ?? []))
}

function editQueuedVideo(assetId: string) {
  if (pending.value || draft.asset?.id === assetId) return
  const index = videoDrafts.value.findIndex(item => item.asset?.id === assetId)
  if (index === -1) return
  const [next] = videoDrafts.value.splice(index, 1, { ...draft })
  Object.assign(draft, next)
  tab.value = 'common'
  topicInput.value = ''
  coverSource.value = undefined
  coverError.value = ''
  uploadError.value = ''
  submission.value = undefined
  automaticAccounts.value = []
  for (const id of Object.keys(bilibiliTags)) delete bilibiliTags[id]
  for (const id of Object.keys(bilibiliDeclarations)) delete bilibiliDeclarations[id]
  saveDraft()
}

function copyReleaseTargets() {
  for (const video of videoDrafts.value) {
    video.selected = [...draft.selected]
    video.timing = draft.timing
    video.publishAt = draft.publishAt
  }
  saveDraft()
  feedback.value = '已将发布账号和时间应用到其余视频。'
}

function chooseCover(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const image = input.files?.[0]
  input.value = ''
  if (!image || pending.value) return
  coverError.value = ''
  if (!/\.(jpe?g|png)$/i.test(image.name) || image.size > 10 * 1024 * 1024) {
    coverError.value = '请选择 10 MB 以内的 JPG 或 PNG 封面。'
    return
  }
  coverSource.value = image
}

async function chooseCoverFromVideo() {
  const video = previewVideo.value
  if (!video || pending.value || capturingCover.value) return
  coverError.value = ''
  if (video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) {
    coverError.value = '当前画面还没准备好。请播放视频或拖动进度条，等画面显示后再试。'
    return
  }

  video.pause()
  capturingCover.value = true
  try {
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 3200 / Math.max(video.videoWidth, video.videoHeight))
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error()
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95))
    if (!blob) throw new Error()
    if (previewVideo.value === video && !pending.value) {
      coverSource.value = new File([blob], '视频封面.jpg', { type: blob.type })
    }
  } catch {
    if (previewVideo.value === video) coverError.value = '无法提取当前画面，请换一个时间点重试。'
  } finally {
    capturingCover.value = false
  }
}

function selectCoverView(orientation: CoverOrientation | null) {
  draft.coverOrientation = orientation
  coverError.value = ''
  saveDraft()
}

async function saveCover(image: File, orientation: CoverOrientation) {
  if (!coverSource.value || pending.value) return
  coverError.value = ''
  pending.value = 'cover'
  try {
    const form = new FormData()
    form.append('image', image)
    const uploaded = await api<Cover>('/covers', { method: 'POST', body: form })
    draft.covers[orientation] = uploaded
    draft.coverOrientation = orientation
    coverSource.value = undefined
    saveDraft()
  } catch (e) {
    coverError.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

function removeCover() {
  if (draft.coverOrientation) {
    const removed = draft.coverOrientation
    delete draft.covers[removed]
    for (const [platform, choice] of Object.entries(draft.coverByPlatform)) {
      if (choice === removed) delete draft.coverByPlatform[platform]
    }
  } else draft.cover = null
  draft.coverOrientation = availableCoverSelection(draft)
  coverError.value = ''
  saveDraft()
}

function addTopics() {
  const tags = new Map(currentTags.value.map(tag => [tag.toLowerCase(), tag]))
  for (const tag of topicInput.value.split(/[\s,#，＃、;；]+/).filter(Boolean)) {
    if ([...tag].length > 30) {
      topicError.value = '每个话题最多 30 字。'
      return false
    }
    const key = tag.toLowerCase()
    if (!tags.has(key)) tags.set(key, tag)
  }
  if (tags.size > 10) {
    topicError.value = '最多添加 10 个话题。'
    return false
  }
  setVersionTags(tab.value, [...tags.values()])
  topicInput.value = ''
  topicError.value = ''
  saveDraft()
  return true
}

function removeTopic(tag: string) {
  setVersionTags(tab.value, currentTags.value.filter(item => item !== tag))
  topicError.value = ''
  saveDraft()
}

function commitTopicsOnEnter(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  addTopics()
}

function updateCopy(key: keyof Copy, event: Event) {
  if (tab.value !== 'common' && !draft.overrides[tab.value]) draft.overrides[tab.value] = { ...draft.common }
  copy.value[key] = (event.target as HTMLInputElement).value
  saveDraft()
}

function restoreCopy() {
  delete draft.overrides[tab.value]
  delete draft.tagOverrides[tab.value]
  saveDraft()
}

function applyCopies(copies: Record<string, Copy & { tags?: string[] }>) {
  const originalTags = [...draft.tags]
  topicError.value = ''
  for (const [platform, { title, description, tags }] of Object.entries(copies)) {
    const suggestion = { title, description }
    if (platform === 'common') draft.common = suggestion
    else draft.overrides[platform] = suggestion
    if (tags !== undefined) {
      const merged = new Map((draft.tagOverrides[platform] ?? originalTags).map(tag => [tag.toLowerCase(), tag]))
      for (const tag of tags) {
        const key = tag.toLowerCase()
        if (!merged.has(key)) merged.set(key, tag)
      }
      setVersionTags(platform, [...merged.values()].slice(0, 10))
      if (merged.size > 10) topicError.value = '每个版本最多 10 个话题，已添加能容纳的建议。'
    }
  }
  saveDraft()
}

function publishAccountLabel(accountId: string) {
  const account = savedAccounts.value.find(account => account.id === accountId)
  return account?.nickname || account?.label || '账号已变更'
}

function publishLoginState(accountId: string): AccountLoginState {
  const account = savedAccounts.value.find(item => item.id === accountId)
  return account ? savedAccountStatus(account) : 'unknown'
}

function publishLoginIssue(accountId: string) {
  const state = publishLoginState(accountId)
  if (state === 'needs_login') return '需要先登录'
  if (state === 'wrong_account') return '请切换到任务绑定的账号'
  if (state === 'duplicate_account') return '账号 ID 重复，请先核对'
  return ''
}

function publishAccountAction(accountId: string) {
  if (profileOpening.value === accountId) return '正在打开…'
  const state = publishLoginState(accountId)
  if (state === 'needs_login') return '去登录'
  if (state === 'wrong_account') return '切换账号'
  return '核对登录'
}

function preflightIssues(accountId: string) {
  const issues = publishChecks.value.find(check => check.account_id === accountId)?.issues ?? []
  const loginIssue = publishLoginIssue(accountId)
  return loginIssue ? [...issues, loginIssue] : issues
}

function checkIssues(accountId: string) {
  const issues = preflightIssues(accountId)
  const entry = submission.value?.entries.find(item => item.account_id === accountId)
  if (entry && needsBilibiliTag(entry)) {
    const tag = bilibiliTags[accountId]?.trim()
    if (tag && /[\s,#，＃、;；]|[。.!！?？:：]$/u.test(tag)) return [...issues, '请输入一个标签，不含空格、井号或分隔符。']
    if (!tag && automaticAccounts.value.includes(accountId)) return [...issues, 'B 站自动投稿需要至少一个标签。']
  }
  if (automaticAccounts.value.includes(accountId) && !bilibiliDeclarations[accountId] &&
      submission.value?.entries.some(entry => entry.account_id === accountId && entry.platform === 'bilibili')) {
    return [...issues, '请选择符合视频内容的创作声明，或改为手动提交。']
  }
  return issues
}

function automaticIssues(accountId: string) {
  return publishChecks.value.find(check => check.account_id === accountId)?.automatic_issues ?? ['无法核对自动发表条件']
}

function localDateTime(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function suggestedPublishTime(rules: ScheduleRule[], value = '') {
  const step = Math.max(1, ...rules.map(rule => rule.step_minutes)) * 60000
  const now = Date.now()
  const earliest = now + (Math.max(1, ...rules.map(rule => rule.min_minutes)) + 1) * 60000
  const entered = new Date(value).getTime()
  const latest = now + Math.min(...rules.map(rule => rule.max_days ?? Infinity)) * 86400000
  const requestedSlot = Math.ceil(entered / step) * step
  const slot = Number.isFinite(requestedSlot) && requestedSlot <= latest ? Math.max(earliest, requestedSlot) : earliest
  return localDateTime(new Date(Math.ceil(slot / step) * step))
}

function publishTimeError(value: string, rules: ScheduleRule[]) {
  const at = new Date(value)
  const lead = at.getTime() - Date.now()
  if (!Number.isFinite(lead) || lead <= 0) return '请选择未来的预约时间。'
  if (rules.some(rule => rule.step_minutes === 5) && at.getUTCMinutes() % 5) return 'B 站请选择 5 分钟档位，例如 11:40、11:45。'
  const tooSoon = Math.max(0, ...rules.map(rule => rule.min_minutes))
  if (lead < tooSoon * 60000) return `所选平台至少需要提前 ${tooSoon} 分钟，已包含 5 分钟上传余量。`
  const maxDays = Math.min(...rules.map(rule => rule.max_days ?? Infinity))
  if (lead > maxDays * 86400000) return `所选平台只允许预约 ${maxDays} 天内的时间。`
  return ''
}

function useSuggestedSchedule() {
  draft.publishAt = suggestedPublishTime(scheduleRules.value, draft.publishAt)
  saveDraft()
}

function chooseScheduledPublishing() {
  if (!draft.publishAt) useSuggestedSchedule()
  else saveDraft()
}

async function openReview() {
  feedback.value = ''
  error.value = ''
  if (!draft.asset || !selected.value.length) {
    error.value = '请上传视频并选择至少一个发布账号。'
    return
  }
  if (topicInput.value.trim() && !addTopics()) return
  const checkedDraft = JSON.stringify(draft)
  const timing = draft.timing === 'later' ? new Date(draft.publishAt) : undefined
  if (timing) {
    const problem = publishTimeError(draft.publishAt, scheduleRules.value)
    if (problem) {
      error.value = problem
      return
    }
  }
  if (timing && selected.value.some(account => !nativeSchedulePlatforms.has(account.platform))) {
    error.value = 'YouTube、X 和 Instagram 仅支持立即同步，请分开安排定时任务。'
    return
  }
  pending.value = 'preflight'
  try {
    const coverIssues = new Map<string, string>()
    const next: Submission = {
      asset_id: draft.asset.id,
      cover_id: draft.coverOrientation === null ? draft.cover?.id : undefined,
      scheduled_at: timing?.toISOString(),
      tags: [...draft.tags],
      entries: await Promise.all(selected.value.map(async account => ({
        platform: account.platform,
        account_id: account.id,
        ...(draft.overrides[account.platform] ?? draft.common),
        tags: draft.tagOverrides[account.platform],
        ...(draft.coverOrientation === null && !['bilibili', 'wechat'].includes(account.platform) ? {} :
          await preparePlatformCover(account.platform).catch(() => {
            coverIssues.set(account.id, '无法准备此平台的封面，请返回重新选择封面。')
            return {}
          })),
      }))),
    }
    if (page.value !== 'compose' || JSON.stringify(draft) !== checkedDraft) return
    const [checks] = await Promise.all([
      api<PublishCheck[]>('/publish/preflight', json('POST', next)),
      refreshAccounts(),
    ])
    if (page.value !== 'compose' || JSON.stringify(draft) !== checkedDraft) return
    for (const check of checks) {
      const issue = coverIssues.get(check.account_id)
      if (issue) check.issues.push(issue)
    }
    if (JSON.stringify(next) !== JSON.stringify(submission.value) || JSON.stringify(checks) !== JSON.stringify(publishChecks.value)) {
      requestId.value = crypto.randomUUID()
      automaticAccounts.value = []
    }
    if (submission.value?.asset_id !== next.asset_id) {
      for (const id of Object.keys(bilibiliTags)) delete bilibiliTags[id]
    }
    for (const entry of next.entries) {
      if (entry.platform === 'bilibili') bilibiliDeclarations[entry.account_id] ??= ''
    }
    submission.value = next
    publishChecks.value = checks
    previewAccount.value = next.entries.find(entry => entry.platform === tab.value)?.account_id ?? next.entries[0].account_id
    reviewError.value = ''
    reviewing.value = true
    window.scrollTo(0, 0)
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

function returnToEditor() {
  reviewing.value = false
  window.scrollTo(0, 0)
}

async function submit() {
  if (!reviewing.value || !submission.value || pending.value || !checkedEntries.value.length) return
  const checkedDraft = JSON.stringify(draft)
  const confirmedAccounts = new Set(checkedEntries.value.map(entry => entry.account_id))
  pending.value = 'submit'
  reviewError.value = ''
  try {
    const storedBeforeSubmit = localStorage.getItem('publish-draft')
    await refreshAccounts()
    if (!reviewing.value || !submission.value || JSON.stringify(draft) !== checkedDraft) return
    const stillReady = checkedEntries.value.filter(entry => confirmedAccounts.has(entry.account_id))
    if (!stillReady.length) {
      reviewError.value = '本次确认的账号都未通过预检，请查看对应原因后再确认。'
      return
    }
    const entries = stillReady.map(entry => ({
      ...entry, publish_mode: automaticAccounts.value.includes(entry.account_id) ? 'automatic' : 'manual',
      ...(needsBilibiliTag(entry) && bilibiliTags[entry.account_id]?.trim()
        ? { tags: [bilibiliTags[entry.account_id].trim()] } : {}),
      ...(entry.platform === 'bilibili' && bilibiliDeclarations[entry.account_id]
        ? { bilibili_declaration: bilibiliDeclarations[entry.account_id] } : {}),
    }))
    const batch = await api<Batch>('/batches', json('POST', {
      request_id: requestId.value,
      asset_id: submission.value.asset_id,
      cover_id: submission.value.cover_id,
      scheduled_at: submission.value.scheduled_at,
      tags: submission.value.tags,
      entries,
      queue_sync: true,
      allow_partial: true,
      current_profile: await currentSyncProfile(
        entries.filter(entry => entry.publish_mode === 'automatic').map(entry => entry.platform),
        entries.some(entry => entry.publish_mode === 'manual' && entry.platform === 'bilibili' && entry.bilibili_declaration),
      ),
    }))
    const queuedAccounts = new Set(batch.tasks.map(task => task.account_id))
    const skipped = draft.selected.filter(id => !queuedAccounts.has(id))
    const skippedDetails = skipped.map(id => {
      const issues = batch.skipped_accounts?.find(item => item.account_id === id)?.issues ?? checkIssues(id)
      return issues.length ? `${publishAccountLabel(id)}（${issues[0]}）` : publishAccountLabel(id)
    })
    recordsRevision += 1
    batches.value = [batch, ...batches.value.filter(item => item.id !== batch.id)]
    requestId.value = ''
    submission.value = undefined
    automaticAccounts.value = []
    for (const id of queuedAccounts) if (id) {
      delete bilibiliDeclarations[id]
      delete bilibiliTags[id]
    }
    if (skipped.length) draft.selected = skipped
    else {
      Object.assign(draft, videoDrafts.value.shift() ?? emptyDraft())
      tab.value = 'common'
      topicInput.value = ''
    }
    const nextVideo = !skipped.length && Boolean(draft.asset)
    changeRecordView('all')
    recordPage.value = 1
    recordQuery.value = ''
    recordPlatform.value = ''
    expandedBatch.value = batch.id
    switchPage(nextVideo ? 'compose' : 'records')
    const auto = batch.tasks.filter(task => task.publish_mode === 'automatic').length
    const nativeCount = batch.tasks.filter(task => task.native_schedule_at).length
    const localSchedule = batch.schedule ? `${batch.tasks.length - nativeCount} 个账号将在 ${formatTime(batch.schedule.at)} 开始同步。` : ''
    feedback.value = (nativeCount ? `已排队同步预约，${auto} 个自动提交，${nativeCount - auto} 个等你确认。${localSchedule}`
      : localSchedule ? localSchedule
      : auto ? `已排队，${auto} 个账号将自动发表，${batch.tasks.length - auto} 个账号同步后手动发表。`
      : `已为 ${batch.tasks.length} 个账号排队同步。`) + (skipped.length ? `${skippedDetails.join('、')}保留在草稿。` : '')
    if (batch.local_sync_profile !== undefined) void runQueuedBatch(batch.id, batch.local_sync_profile)
    try {
      const sameDraft = localStorage.getItem('publish-draft') === storedBeforeSubmit
      if (sameDraft && (skipped.length || nextVideo)) saveDraft()
      else if (sameDraft) localStorage.removeItem('publish-draft')
    } catch {
      feedback.value += ' 浏览器未能清除已提交的草稿。'
    }
  } catch (e) {
    reviewError.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function cancelSchedule(batch: Batch) {
  if (pending.value || batch.schedule?.status !== 'pending') return
  pending.value = batch.id
  error.value = feedback.value = ''
  try {
    const updated = await api<Batch>('/batches/' + batch.id + '/cancel-schedule', { method: 'POST' })
    recordsRevision += 1
    batches.value = batches.value.map(item => item.id === updated.id ? updated : item)
    updateRecordBatch(updated)
    void fetchRecordPage().catch(() => {})
    feedback.value = '已取消定时发布。'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

function startEdit(task: Task) {
  editing.value[task.id] = { status: task.status, url: task.url }
}

function openCopyEditor(task: Task) {
  if (pending.value || !canEditCopy(task)) return
  copyError.value = ''
  const scheduledAt = task.native_schedule_at ? new Date(task.native_schedule_at) : undefined
  const publishAt = scheduledAt && Number.isFinite(scheduledAt.getTime()) ? localDateTime(scheduledAt) : ''
  copyEdit.value = { task, draft: { title: task.title, description: task.description }, publishAt }
  copyDialog.value?.showModal()
}

async function saveTaskCopy() {
  const state = copyEdit.value
  if (!state || pending.value) return
  pending.value = state.task.id
  copyError.value = ''
  try {
    const { title, description, native_schedule_at } = state.task
    const scheduledAt = native_schedule_at ? new Date(state.publishAt) : undefined
    if (scheduledAt) {
      const rule = copyScheduleRule.value
      const problem = publishTimeError(state.publishAt, rule ? [rule] : [])
      if (problem) throw new Error(problem)
    }
    const updated = await api<Batch>(`/tasks/${state.task.id}/copy`, json('PATCH', {
      ...state.draft, previous: { title, description },
      previous_scheduled_at: native_schedule_at, scheduled_at: scheduledAt?.toISOString(),
    }))
    recordsRevision += 1
    batches.value = batches.value.map(batch => batch.id === updated.id ? updated : batch)
    updateRecordBatch(updated)
    void fetchRecordPage().catch(() => {})
    copyDialog.value?.close()
    error.value = ''
    const changed = updated.tasks.some(task => task.id === state.task.id && task.platform_sync?.status === 'copy_changed')
    feedback.value = native_schedule_at
      ? changed ? '任务已保存。点「重新同步」后才会向平台提交预约。' : '预约设置未更改。'
      : changed ? '文案已保存。点「重新同步」把新版文案填到官方发布页。' : '文案已保存。'
  } catch (e) {
    copyError.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function copyTask(task: Task, tags: string[] = []) {
  error.value = ''
  try {
    await navigator.clipboard.writeText([task.title, task.description, tags.map(tag => '#' + tag).join(' ')].filter(Boolean).join('\n\n'))
    feedback.value = '已复制平台文案。'
  } catch {
    error.value = '无法访问剪贴板，请选中标题和简介后手动复制。'
  }
}

async function recordResult(task: Task) {
  if (pending.value) return
  pending.value = task.id
  error.value = ''
  try {
    const batch = await api<Batch>(`/tasks/${task.id}`, json('PATCH', editing.value[task.id]))
    recordsRevision += 1
    batches.value = batches.value.map(item => item.id === batch.id ? batch : item)
    updateRecordBatch(batch)
    void fetchRecordPage().catch(() => {})
    delete editing.value[task.id]
    feedback.value = '已保存发布结果。'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function markPlatformDeleted(task: Task) {
  if (pending.value || !window.confirm(`确认已在${syncPlatformName(task.platform)}删除「${task.title}」？工作台将保留这条发布记录，并标记为平台已删除。`)) return
  pending.value = task.id
  error.value = ''
  try {
    const batch = await api<Batch>(`/tasks/${task.id}/mark-platform-deleted`, { method: 'POST' })
    recordsRevision += 1
    batches.value = batches.value.map(item => item.id === batch.id ? batch : item)
    updateRecordBatch(batch)
    await fetchRecordPage()
    feedback.value = '已标记为平台已删除。'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

function refreshAccounts() {
  if (page.value !== 'accounts' && page.value !== 'compose') return
  if (page.value === 'compose') nextPublishAccountRefresh = Date.now() + 5000
  accountsRefresh ??= loadAccountStates().finally(() => { accountsRefresh = undefined })
  return accountsRefresh
}

async function checkAccountsManually() {
  if (checkingAccounts.value) return
  checkingAccounts.value = true
  try {
    await refreshAccounts()
  } finally {
    checkingAccounts.value = false
  }
}

async function loadAccountStates() {
  try {
    const [accounts, connections, loginStates] = await Promise.all([
      api<SavedAccount[]>('/accounts'),
      api<Record<string, boolean>>('/accounts/connections').catch(() => ({})),
      api<Record<string, AccountLoginState>>('/accounts/login-states').catch(() => ({})),
    ])
    savedAccounts.value = accounts
    accountConnections.value = connections
    accountLoginStates.value = loginStates
    if (accountSupport.value !== 'ready') {
      const extension = await extensionRequest('ping')
      if (!extension.egoBound || !extension.accountProfiles) {
        accountSupport.value = 'unavailable'
        return
      }
    }
    const result = await extensionRequest('account-status')
    accountStates.value = result.accounts ?? {}
    detectedIds.value = result.identities ?? {}
    browserProfile.value = result.profile ?? ''
    accountSupport.value = 'ready'
    for (const [platform, externalId] of Object.entries(detectedIds.value)) {
      const account = savedAccounts.value.find(item => item.id === activeAccountId(platform))
      const profile = result.profiles?.[platform]
      const matchedProfile = profile?.id === externalId ? profile : undefined
      if (account && (!account.external_id || (account.external_id === externalId &&
        (account.id_source !== 'observed' || Boolean(matchedProfile?.nickname && matchedProfile.nickname !== account.nickname) ||
          Boolean(matchedProfile?.avatar_url && matchedProfile.avatar_url !== account.avatar_url))))) {
        const saved = await api<SavedAccount>(`/accounts/${account.id}/identity`, json('PATCH', {
          external_id: externalId, source: 'observed', nickname: matchedProfile?.nickname, avatar_url: matchedProfile?.avatar_url,
        })).catch(() => undefined)
        if (saved) updateAccount(saved)
      }
    }
  } catch {
    accountSupport.value = 'unavailable'
  }
}

function activeAccountId(platform: string) {
  if (browserProfile.value === null) return ''
  if (!browserProfile.value) return `default-${platform}`
  return profileAccount.value?.platform === platform ? browserProfile.value : ''
}

function selectedAccountId(platform: string) {
  return accountSelections[platform] || activeAccountId(platform) || `default-${platform}`
}

function accountsForPlatform(platform: string) {
  return savedAccounts.value.filter(account => account.platform === platform)
}

function hasAccountConflict(account: SavedAccount) {
  if (account.identity_conflict) return true
  const { id, platform, external_id } = account
  if (external_id) return false
  if (accountSupport.value !== 'ready' || id !== activeAccountId(platform)) return accountLoginStates.value[id] === 'duplicate_account'
  const detected = detectedIds.value[platform]
  return Boolean(detected && savedAccounts.value.some(item => item.id !== id && item.platform === platform && item.external_id === detected))
}

function savedAccountStatus(account: SavedAccount): AccountLoginState {
  if (hasAccountConflict(account)) return 'duplicate_account'
  const { id, platform, external_id } = account
  if (accountSupport.value !== 'ready' || id !== activeAccountId(platform)) return accountLoginStates.value[id] ?? 'unknown'
  const status = accountStates.value[platform] ?? 'unknown'
  if (status === 'logged_in' && external_id && detectedIds.value[platform] && detectedIds.value[platform] !== external_id) {
    return 'wrong_account'
  }
  const reported = accountLoginStates.value[id]
  if (status === 'logged_in' && !detectedIds.value[platform] && external_id && reported === 'wrong_account') return reported
  return status === 'unknown' ? reported ?? status : status
}

function accountActionLabel(account: SavedAccount) {
  if (profileOpening.value === account.id) return '正在打开…'
  const status = savedAccountStatus(account)
  if (status === 'needs_login') return '去登录'
  if (status === 'wrong_account' || status === 'duplicate_account') return '切换账号'
  return status === 'logged_in' ? '打开后台' : '打开检查'
}

function updateAccount(account: SavedAccount) {
  savedAccounts.value = [...savedAccounts.value.filter(item => item.id !== account.id), account]
}

function accountIdText(platform: string) {
  const active = savedAccounts.value.find(account => account.id === activeAccountId(platform))
  if (!active) return ''
  const detected = detectedIds.value[platform]
  if (detected && active.external_id && detected !== active.external_id) {
    return `当前登录 ID ${detected}，与已登记的 ${active.external_id} 不同`
  }
  if (detected) return `当前登录 ID ${detected}`
  if (active.external_id) return `已登记 ID ${active.external_id}（${active.id_source === 'manual' ? '手动' : '上次识别'}）`
  if (accountStates.value[platform] === 'logged_in' || accountStates.value[platform] === 'unrecognized') {
    return '请在官方后台打开账号资料页，再回到这里刷新。'
  }
  return ''
}

function closeAccountAddMenu(restoreFocus = false) {
  const menu = accountAddMenu.value
  if (!menu?.open) return
  menu.open = false
  if (restoreFocus) menu.querySelector('summary')?.focus()
}

function dismissAccountAddMenu(event: MouseEvent) {
  if (accountAddMenu.value?.open && !event.composedPath().includes(accountAddMenu.value)) {
    closeAccountAddMenu()
  }
}

function escapeAccountAddMenu(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !accountAddMenu.value?.open) return
  event.preventDefault()
  closeAccountAddMenu(true)
}

function editAccount(platform: string, kind: 'add' | 'id', requestedAccountId?: string) {
  if (kind === 'add') closeAccountAddMenu(true)
  const accountId = kind === 'id' ? requestedAccountId ?? selectedAccountId(platform) : undefined
  accountEdit.value = { kind, platform, accountId }
  const detected = accountId === activeAccountId(platform) ? detectedIds.value[platform] : undefined
  accountInput.value = kind === 'id' ? detected ??
    savedAccounts.value.find(account => account.id === accountId)?.external_id ?? '' : ''
  accountError.value = ''
  accountDialog.value?.showModal()
}

function confirmDeleteAccount(account: SavedAccount) {
  accountToDelete.value = account
  deleteAccountError.value = ''
  deleteAccountDialog.value?.showModal()
}

async function deleteAccount() {
  const account = accountToDelete.value
  if (!account || pending.value) return
  pending.value = 'delete-account'
  deleteAccountError.value = ''
  try {
    await api<{ ok: boolean }>(`/accounts/${account.id}`, {
      method: 'DELETE', headers: { 'X-Zolytech-Account': '1' },
    })
    await accountsRefresh
    savedAccounts.value = savedAccounts.value.filter(item => item.id !== account.id)
    if (accountSelections[account.platform] === account.id) delete accountSelections[account.platform]
    if (draft.selected.includes(account.id)) {
      draft.selected = draft.selected.filter(id => id !== account.id)
      saveDraft()
    }
    deleteAccountDialog.value?.close()
    error.value = ''
    feedback.value = '已从工作台删除账号。'
    void refreshAccounts()
  } catch (e) {
    deleteAccountError.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function saveAccount() {
  const edit = accountEdit.value
  const value = accountInput.value.trim()
  if (!edit || pending.value) return
  if (!value || (edit.kind === 'id' && !/^[A-Za-z0-9_.@-]{1,64}$/.test(value))) {
    accountError.value = edit.kind === 'add' ? '请填写账号备注。' : '请填写平台显示的账号 ID。'
    return
  }
  pending.value = 'account'
  accountError.value = ''
  try {
    const account = edit.kind === 'add'
      ? await api<SavedAccount>('/accounts', json('POST', { platform: edit.platform, label: value }))
      : await api<SavedAccount>(`/accounts/${edit.accountId}/identity`, json('PATCH', { external_id: value, source: 'manual' }))
    updateAccount(account)
    accountDialog.value?.close()
    if (edit.kind === 'add') {
      accountSelections[edit.platform] = account.id
      await openAccountProfile(account.id)
    } else {
      void refreshAccounts()
    }
  } catch (e) {
    accountError.value = (e as Error).message
  } finally {
    pending.value = ''
  }
}

async function openAccountProfile(id: string, platform?: string) {
  if (profileOpening.value) return
  profileOpening.value = id
  error.value = ''
  feedback.value = ''
  try {
    if (platform) {
      const profile = id === `default-${platform}` ? '' : id
      const assistant = await extensionRequest('ping').catch(() => undefined)
      if (assistant?.egoBound && assistant.queueOrigin === location.origin && assistant.accountProfiles && assistant.profile === profile) {
        await extensionRequest('account-open', undefined, platform)
        void refreshAccounts()
        return
      }
    }
    const result = await api<{ ok: boolean; foreground: boolean }>(`/accounts/${id}/open`, {
      method: 'POST', headers: { 'X-Zolytech-Account': '1' },
    })
    feedback.value = result.foreground
      ? '已打开平台后台，请在 ego lite 完成登录或检查。'
      : '账号空间已打开，可从 ego lite 的空间列表切换过去。'
    void refreshAccounts()
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    profileOpening.value = ''
  }
}

function switchPage(next: Page) {
  const publishing = next === 'compose' || next === 'records'
  const changed = page.value !== next || reviewing.value
  error.value = ''
  feedback.value = ''
  reviewing.value = false
  page.value = next
  history.replaceState(history.state, '', `#${next}`)
  if (publishing && changed) window.scrollTo(0, 0)
  if (next === 'accounts' || next === 'compose') void refreshAccounts()
  if (next === 'data') void loadData()
  if (next === 'records') void fetchRecordPage().catch(e => { error.value = (e as Error).message })
}

onMounted(() => {
  void load().then(() => {
    if (queuedBatchId) void runQueuedBatch(queuedBatchId, queuedProfile)
    if (publishCheckTaskId) void runPublishCheck()
  })
  if (page.value === 'data') {
    void loadData()
  }
  if (page.value === 'accounts' || page.value === 'compose') {
    void refreshAccounts()
  } else {
    void extensionRequest('ping').then(result => {
      if (result.egoBound && result.accountProfiles) browserProfile.value = result.profile ?? ''
    }).catch(() => {})
  }
  window.addEventListener('focus', refreshAccounts)
  document.addEventListener('click', dismissAccountAddMenu, true)
  document.addEventListener('keydown', escapeAccountAddMenu)
  pollId = window.setInterval(() => {
    if (page.value === 'data' && !document.hidden && Date.now() >= nextBoardRefresh) {
      nextBoardRefresh = Date.now() + (Date.now() < fastMetricsRefreshUntil ? 5000 : 30000)
      void loadData(true)
    }
    if (!document.hidden && (page.value === 'accounts' ||
        (page.value === 'compose' && Date.now() >= nextPublishAccountRefresh))) {
      void refreshAccounts()
    }
    if (page.value === 'records' && !pending.value &&
        (refreshPublishStatusUntil > Date.now() || recordHistory.value.some(batch => batch.tasks.some(task =>
          activeSyncStatuses.has(task.platform_sync?.status ?? '') || (canCheckPublication(task) && nextReadbackRefresh <= Date.now()))))) {
      nextReadbackRefresh = Date.now() + 15000
      void refreshRecords().catch(() => {})
    }
  }, 2000)
})
onUnmounted(() => {
  window.clearTimeout(recordFilterTimer)
  window.clearInterval(pollId)
  window.removeEventListener('focus', refreshAccounts)
  document.removeEventListener('click', dismissAccountAddMenu, true)
  document.removeEventListener('keydown', escapeAccountAddMenu)
})
</script>

<template>
  <WorkbenchNav :current="page === 'compose' ? 'records' : page" :destinations="pages" :disabled="pending === 'submit'" @navigate="switchPage" />

  <main class="shell" :class="{ 'publish-shell': page === 'compose' || page === 'records', 'message-shell': page === 'inbox', 'accounts-shell': page === 'accounts' || page === 'customer-service', 'directory-shell': ['lead-center', 'leads', 'data'].includes(page) }">
    <div v-if="page === 'compose' || page === 'records'" class="publish-header">
      <div class="publish-heading">
        <button v-if="page === 'compose'" class="publish-button publish-back" type="button" :disabled="pending === 'submit'"
          @click="reviewing ? returnToEditor() : switchPage('records')">
          <span aria-hidden="true">←</span> {{ reviewing ? '返回编辑' : '返回任务列表' }}
        </button>
        <h1>{{ reviewing ? '发布前确认' : pages[page].title }}</h1>
      </div>
      <button v-if="page === 'records'" class="publish-button is-primary" type="button" @click="switchPage('compose')">{{ hasDraft ? '继续编辑草稿' : '＋ 新建发布' }}</button>
    </div>
    <div v-else-if="page !== 'lead-center' && page !== 'leads' && page !== 'data'" class="page-heading">
      <h1>{{ page === 'inbox' ? '消息中心' : pages[page].title }}</h1>
      <div v-if="page === 'inbox'" class="inbox-platforms" role="group" aria-label="消息平台">
        <button type="button" :aria-pressed="inboxPlatform === 'douyin'" @click="inboxPlatform = 'douyin'">
          <img :src="platformIcons.douyin" alt="" />抖音
        </button>
        <button type="button" :aria-pressed="inboxPlatform === 'xiaohongshu'" @click="inboxPlatform = 'xiaohongshu'">
          <img :src="platformIcons.xiaohongshu" alt="" />小红书
        </button>
      </div>
      <p v-if="page !== 'inbox' && page !== 'accounts'">{{ pages[page].description }}</p>
    </div>
    <div v-if="error" class="notice error" role="alert">{{ error }} <button v-if="!platforms.length" class="text-button" @click="load">重新连接</button></div>
    <div v-if="feedback" class="notice" role="status">{{ feedback }}</div>
    <p v-if="profileAccount" class="profile-note">当前账号窗口 · {{ platformInfo(profileAccount.platform)?.name }} / {{ profileAccount.label }}</p>

    <div v-if="page === 'compose' && !reviewing" class="publish-editor">
      <section class="publish-panel publish-content" aria-labelledby="publish-content-title">
        <header class="publish-panel-heading">
          <h2 id="publish-content-title">发布内容</h2>
          <div v-if="draft.asset" class="publish-video-actions">
            <button class="publish-button" type="button" :disabled="!!pending || capturingCover" @click="addVideoInput?.click()">添加视频</button>
            <button class="publish-button" type="button" :disabled="!!pending || capturingCover" @click="fileInput?.click()">更换视频</button>
          </div>
        </header>
        <input ref="fileInput" type="file" accept=".mp4,video/mp4" hidden @change="chooseFile" />
        <input ref="addVideoInput" type="file" accept=".mp4,video/mp4" multiple hidden @change="chooseFile" />
        <div v-if="stagedVideos.length > 1" class="publish-tabs publish-video-drafts" role="group" aria-label="待发布视频">
          <button v-for="video in stagedVideos" :key="video.asset?.id" type="button" :aria-pressed="video.asset?.id === draft.asset?.id"
            :disabled="!!pending || capturingCover" @click="video.asset && editQueuedVideo(video.asset.id)">{{ video.asset?.filename }}</button>
        </div>
        <div v-if="draft.asset" class="publish-video">
          <video ref="previewVideo" :key="draft.asset.id" :src="'/api/assets/' + draft.asset.id" controls playsinline preload="metadata" aria-label="视频预览"
            @loadedmetadata="readCoverVideoShape" />
          <div class="file-info"><strong>{{ draft.asset.filename }}</strong><span>{{ formatSize(draft.asset.size) }}</span></div>
        </div>
        <button v-else class="publish-drop" type="button" :class="{ dragging }" :disabled="!!pending" @click="addVideoInput?.click()"
          @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="dropFile">
          <span class="publish-upload-mark" aria-hidden="true">↑</span>
          <span><strong>{{ pending === 'upload' ? '正在上传视频…' : '选择或拖入视频' }}</strong><small>可多选 MP4，每个最大 250 MB</small></span>
        </button>
        <p v-if="uploadProgress" class="publish-help upload-status" role="status">{{ uploadProgress }}</p>
        <p v-if="uploadError" class="field-error upload-status" role="alert">{{ uploadError }}</p>
        <div v-if="failedUploads.length" class="upload-recovery">
          <ul role="alert">
            <li v-for="item in failedUploads" :key="item.key">{{ item.name }} · {{ item.problem }}
              <span v-if="item.replaceId && item.replaceId !== draft.asset?.id">（已切换原稿，重试成功将另存为新草稿）</span>
            </li>
          </ul>
          <p v-if="volatileUploads">浏览器未能保存恢复记录，请在刷新前处理失败项。</p>
          <div class="publish-video-actions">
            <button class="publish-button" type="button" :disabled="!!pending || capturingCover"
              @click="runUploads(failedUploads)">
              {{ onlyReceipts ? `查找上次上传的 ${failedUploads.length} 条视频` : `仅重试失败的 ${failedUploads.length} 条` }}
            </button>
            <button class="text-button" type="button" :disabled="!!pending" @click="clearFailures">清除失败列表</button>
          </div>
        </div>
        <div v-if="draftStorageError" class="upload-recovery" role="alert">
          <p>草稿暂未保存在浏览器，已上传的视频无需重传。请保留本页，检查浏览器存储空间。</p>
          <button class="publish-button" type="button" :disabled="!!pending" @click="saveDraft">重新保存草稿</button>
        </div>

        <div class="publish-cover-picker">
          <h3>视频封面</h3>
          <div class="publish-cover-slots" role="group" aria-label="封面版本">
            <button v-if="draft.cover" class="publish-cover-slot" type="button" :disabled="!!pending || capturingCover"
              :aria-pressed="draft.coverOrientation === null" @click="selectCoverView(null)">
              <span class="publish-cover-slot-image"><img :src="'/api/covers/' + draft.cover.id" alt="" /></span>
              <span class="publish-cover-slot-name">原封面</span>
              <small>已设置</small>
            </button>
            <button v-for="orientation in visibleCoverSlots" :key="orientation" class="publish-cover-slot" type="button"
              :disabled="!!pending || capturingCover" :aria-pressed="draft.coverOrientation === orientation"
              @click="selectCoverView(orientation)">
              <span class="publish-cover-slot-image" :class="'is-' + orientation">
                <img v-if="draft.covers[orientation]" :src="'/api/covers/' + draft.covers[orientation]?.id" alt="" />
                <span v-else aria-hidden="true">＋</span>
              </span>
              <span class="publish-cover-slot-name">{{ coverOrientations[orientation] }}</span>
              <small>{{ draft.covers[orientation] ? '已设置' : '未设置' }}</small>
            </button>
          </div>
          <input ref="coverInput" type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png" aria-label="选择封面文件" hidden @change="chooseCover" />
          <div class="publish-cover">
            <span class="publish-cover-editing">编辑{{ coverLabel }}</span>
            <div class="publish-cover-options">
              <button class="publish-button" type="button" :disabled="!!pending || capturingCover" @click="coverInput?.click()">
                {{ selectedCover ? '选另一张图片' : '选择封面图片' }}
              </button>
              <button v-if="draft.asset" class="publish-button" type="button" :disabled="!!pending || capturingCover"
                @click="chooseCoverFromVideo">从视频选封面</button>
              <button v-if="selectedCover" class="publish-link" type="button" :disabled="!!pending || capturingCover" @click="removeCover">移除封面</button>
            </div>
          </div>
          <p v-if="coverError && !coverSource" class="field-error" role="alert">{{ coverError }}</p>
          <p v-else-if="draft.asset && !coverSource" class="publish-help">拖动视频进度条，再选取当前画面。</p>
        </div>
        <div v-if="selected.length && Object.keys(draft.covers).length && draft.coverOrientation !== null" class="publish-cover-assignments" aria-label="各平台使用封面">
          <label v-for="platform in [...new Set(selected.map(account => account.platform))].filter(id => coverOptionsForPlatform(id).length)" :key="platform">
            {{ syncPlatformName(platform) }}
            <span v-if="platform === 'douyin' && hasDouyinCoverPair">横版 4:3 + 竖版 3:4</span>
            <span v-else-if="platform === 'bilibili'">16:9 封面 · 官网自动生成 4:3</span>
            <select v-else :aria-label="syncPlatformName(platform) + '封面'"
              :value="platform === 'wechat' && hasWechatCoverPair && draft.coverByPlatform.wechat !== 'default' ? '' : draft.coverByPlatform[platform] ?? ''" :disabled="!!pending"
              @change="setPlatformCover(platform, ($event.target as HTMLSelectElement).value)">
              <option value="">{{ platform === 'wechat' && hasWechatCoverPair ? '个人主页 3:4 + 分享卡片 4:3' : draft.coverOrientation && draft.covers[draft.coverOrientation]
                ? '跟随当前 · ' + coverOptionLabel(platform, draft.coverOrientation) : '跟随当前' }}</option>
              <option v-if="platform === 'wechat'" value="default">使用平台默认封面</option>
              <template v-for="(label, orientation) in coverOrientations" :key="orientation">
                <option v-if="draft.covers[orientation] && !(platform === 'wechat' && hasWechatCoverPair)"
                  :value="orientation">{{ coverOptionLabel(platform, orientation) }}</option>
              </template>
            </select>
          </label>
        </div>
        <PublishCoverEditor v-if="coverSource" :file="coverSource" :initial="draft.coverOrientation ?? 'landscape'"
          :options="bilibiliOnly || wechatOnly ? visibleCoverSlots : supportedCoverSlots"
          :busy="pending === 'cover'" :error="coverError" @save="saveCover" @close="coverSource = undefined; coverError = ''" />

        <div class="publish-copy">
          <div class="publish-copy-heading">
            <h3>发布文案</h3>
            <PublishCopyAssistant :key="tab" :copy="copy" :platform="tab" :label="tab === 'common' ? '通用文案' : platformInfo(tab)?.name || tab"
              :platforms="platforms" :sources="copySources" :api="api" @apply="applyCopies" @open-settings="switchPage('ai-settings')" />
          </div>
          <div class="publish-tabs" role="group" aria-label="文案版本">
            <button type="button" :aria-pressed="tab === 'common'" @click="tab = 'common'">通用文案</button>
            <button v-for="platform in platforms" :key="platform.id" type="button" :aria-pressed="tab === platform.id" @click="tab = platform.id">{{ platform.name }}</button>
          </div>
          <p v-if="tab !== 'common'" class="publish-help">
            {{ (draft.overrides[tab] || draft.tagOverrides[tab]) ? '正在编辑该平台的独立文案。' : '当前沿用通用文案，编辑后会保存为该平台的独立文案。' }}
            <button v-if="draft.overrides[tab] || draft.tagOverrides[tab]" type="button" class="publish-link" @click="restoreCopy">恢复通用</button>
          </p>
          <label class="field">标题<input :value="copy.title" maxlength="100" placeholder="例如 卓力格 WV16 绗缝机试机" @input="updateCopy('title', $event)" /></label>
          <label class="field">简介<textarea :value="copy.description" maxlength="2000" rows="5" placeholder="写下试机内容或设备特点" @input="updateCopy('description', $event)" /></label>
          <label class="field" for="publish-topics">话题</label>
          <div class="publish-topics">
            <ul v-if="currentTags.length" class="publish-topic-list" aria-label="已添加话题">
              <li v-for="tag in currentTags" :key="tag"><span>#{{ tag }}</span><button type="button" :aria-label="'移除话题 ' + tag" @click="removeTopic(tag)">×</button></li>
            </ul>
            <input id="publish-topics" v-model="topicInput" maxlength="400" placeholder="输入话题，按回车或用逗号分隔"
              @keydown.enter="commitTopicsOnEnter" @blur="topicInput.trim() && addTopics()" />
          </div>
          <p v-if="topicError" class="field-error" role="alert">{{ topicError }}</p>
        </div>
      </section>

      <aside class="publish-panel publish-targets" aria-labelledby="publish-targets-title">
        <header class="publish-panel-heading"><h2 id="publish-targets-title">发布账号</h2><span>已选 {{ selected.length }} 个</span></header>
        <div class="publish-platform-grid">
          <div v-for="{ account, platform } in publishAccountRows" :key="account.id" class="publish-platform-option">
            <label class="publish-platform-select">
              <input v-model="draft.selected" type="checkbox" :value="account.id" :aria-label="`${platform.name} ${publishAccountLabel(account.id)}`"
                :aria-describedby="'publish-login-' + account.id" @change="saveDraft" />
              <img v-if="platformIcons[account.platform]" class="publish-platform-icon" :src="platformIcons[account.platform]" alt="" />
              <span class="publish-target-name">
                <strong>{{ publishAccountLabel(account.id) }}</strong>
                <small>{{ platform.name }}<template v-if="account.external_id"> · {{ account.external_id }}</template></small>
              </span>
              <span class="publish-platform-check" aria-hidden="true"></span>
            </label>
            <div class="publish-account-login">
              <span :id="'publish-login-' + account.id" class="account-login-state" :data-state="publishLoginState(account.id)">
                <i aria-hidden="true"></i>{{ accountLabels[publishLoginState(account.id)] }}
              </span>
              <button v-if="publishLoginState(account.id) !== 'logged_in'" class="publish-login-button" type="button"
                :data-state="publishLoginState(account.id)" :disabled="!!profileOpening || !!pending"
                :aria-label="`${platform.name} ${publishAccountLabel(account.id)} ${publishAccountAction(account.id)}`"
                @click="openAccountProfile(account.id, platform.id)">{{ publishAccountAction(account.id) }}</button>
            </div>
          </div>
        </div>
        <p v-if="publishAccountRows.length < accountRows.length" class="publish-help">重复账号暂停发布。请在<button class="text-button" type="button" @click="switchPage('accounts')">账号管理</button>核对平台 ID。</p>
        <p v-else-if="!accountRows.length && !error" class="publish-help">正在加载发布账号…</p>
        <p v-if="selected.some(account => publishLoginIssue(account.id))" class="publish-help" role="status">已选账号中有登录问题，处理后即可一起同步。</p>
        <p v-if="selected.some(account => !nativeSchedulePlatforms.has(account.platform))" class="publish-help">海外平台立即同步视频和文案，封面与最终发表请在官网确认。</p>
        <fieldset class="publish-timing" :disabled="!!pending">
          <legend>发布时间</legend>
          <div class="publish-timing-options">
            <label><input v-model="draft.timing" name="publish-timing" type="radio" value="now" @change="saveDraft" />立即同步</label>
            <label><input v-model="draft.timing" name="publish-timing" type="radio" value="later" @change="chooseScheduledPublishing" />定时发布</label>
          </div>
          <template v-if="draft.timing === 'later'">
            <label class="field">计划发布时间<input v-model="draft.publishAt" type="datetime-local" :step="scheduleStep * 60" @change="saveDraft" /></label>
            <p v-if="draftScheduleError" class="field-error" role="status">{{ draftScheduleError }}
              <button class="text-button" type="button" @click="useSuggestedSchedule">使用建议时间</button>
            </p>
            <p class="publish-help">按浏览器时区（{{ publishTimeZone }}）设置。<template v-if="scheduleStep === 5">B 站预约按 5 分钟一档。</template></p>
            <p v-if="selected.some(account => nativeSchedulePlatforms.has(account.platform))" class="publish-help">确认后会立即同步视频和预约时间。可在预览页按账号选择自动提交或到官网手动确认。</p>
          </template>
          <p v-else class="publish-help">确认后开始同步，可在预览页选择同步后手动发表或自动发表。</p>
          <button v-if="videoDrafts.length" class="publish-button" type="button" @click="copyReleaseTargets">将账号和时间应用到其余视频</button>
        </fieldset>
      </aside>

      <footer class="publish-panel publish-footer">
        <span class="publish-draft-state">{{ videoDrafts.length ? `${stagedVideos.length} 个视频待发布，请逐条预览确认` : '草稿自动保存在此浏览器' }}</span>
        <button class="publish-button is-primary" type="button" :disabled="!!pending || !publishAccountRows.length" @click="openReview">{{ pending === 'preflight' ? '正在检查…' : '预览并确认' }}</button>
      </footer>
    </div>

    <div v-else-if="page === 'compose' && submission && draft.asset" class="publish-editor publish-review">
      <section class="publish-panel publish-content" aria-labelledby="publish-preview-title">
        <header class="publish-panel-heading"><h2 id="publish-preview-title">内容预览</h2></header>
        <div class="publish-tabs" role="group" aria-label="预览发布账号">
          <button v-for="entry in submission.entries" :key="entry.account_id" type="button"
            :aria-pressed="previewAccount === entry.account_id" @click="previewAccount = entry.account_id">
            {{ platformInfo(entry.platform)?.name || entry.platform }} · {{ publishAccountLabel(entry.account_id) }}
          </button>
        </div>
        <div class="publish-video">
          <video :src="'/api/assets/' + submission.asset_id" :poster="reviewCovers(previewEntry).length ? '/api/covers/' + reviewCovers(previewEntry)[0].id : undefined" controls playsinline preload="metadata" aria-label="待发布视频" />
          <div class="file-info"><strong>{{ draft.asset.filename }}</strong><span>{{ formatSize(draft.asset.size) }}</span></div>
        </div>
        <div v-if="reviewCovers(previewEntry).length" class="publish-review-cover-list" aria-label="发布封面">
          <div v-for="cover in reviewCovers(previewEntry)" :key="cover.id" class="publish-cover"
            :class="{ 'is-portrait': cover.orientation === 'portrait', 'is-widescreen': cover.orientation === 'widescreen' }">
            <img :src="'/api/covers/' + cover.id" :alt="cover.label" />
            <span>{{ cover.label }}
              <small v-if="previewEntry?.cover_orientation && !previewEntry.secondary_cover_id && coverChoiceForPlatform(previewEntry.platform) !== previewEntry.cover_orientation">（已按平台比例裁切）</small>
            </span>
          </div>
        </div>
        <div v-if="previewEntry" class="publish-preview-copy">
          <h3>{{ previewEntry.title }}</h3>
          <p v-if="previewEntry.description">{{ previewEntry.description }}</p>
          <ul v-if="(previewEntry.tags ?? submission.tags).length" class="publish-topic-list" aria-label="待发布话题">
            <li v-for="tag in previewEntry.tags ?? submission.tags" :key="tag">#{{ tag }}</li>
          </ul>
        </div>
      </section>

      <aside class="publish-panel publish-targets" aria-labelledby="publish-check-title">
        <header class="publish-panel-heading"><h2 id="publish-check-title">账号预检</h2><span>{{ checkedEntries.length }} / {{ submission.entries.length }} 通过</span></header>
        <ul class="publish-checks">
          <li v-for="entry in submission.entries" :key="entry.account_id" class="publish-check-row">
            <img v-if="platformIcons[entry.platform]" class="publish-platform-icon" :src="platformIcons[entry.platform]" alt="" />
            <span class="publish-target-name">
              <strong>{{ publishAccountLabel(entry.account_id) }}</strong>
              <small>{{ platformInfo(entry.platform)?.name || entry.platform }}</small>
              <small v-for="issue in checkIssues(entry.account_id)" :key="issue" class="publish-check-error">{{ issue }}</small>
            </span>
            <span class="publish-check-state" :class="{ blocked: checkIssues(entry.account_id).length }">
              {{ publishLoginIssue(entry.account_id) ? accountLabels[publishLoginState(entry.account_id)] : checkIssues(entry.account_id).length ? '需修改' : '资料通过' }}
            </span>
            <div v-if="publishLoginState(entry.account_id) !== 'logged_in'" class="publish-account-login publish-check-login">
              <span v-if="!publishLoginIssue(entry.account_id)" class="account-login-state" :data-state="publishLoginState(entry.account_id)">
                <i aria-hidden="true"></i>{{ accountLabels[publishLoginState(entry.account_id)] }}
              </span>
              <button class="publish-login-button" type="button" :data-state="publishLoginState(entry.account_id)"
                :disabled="!!profileOpening || !!pending"
                :aria-label="`${platformInfo(entry.platform)?.name || entry.platform} ${publishAccountLabel(entry.account_id)} ${publishAccountAction(entry.account_id)}`"
                @click="openAccountProfile(entry.account_id, entry.platform)">{{ publishAccountAction(entry.account_id) }}</button>
            </div>
            <button v-if="reviewCovers(entry).length" type="button" class="publish-check-cover"
              :aria-label="`查看${publishAccountLabel(entry.account_id)}的实际封面`" @click="previewAccount = entry.account_id">
              <span v-for="cover in reviewCovers(entry)" :key="cover.id">
                <img :src="'/api/covers/' + cover.id" alt="" />
                {{ cover.label }}
              </span>
            </button>
            <small v-else-if="entry.platform === 'wechat'" class="publish-check-cover">使用平台默认封面</small>
            <div v-if="!preflightIssues(entry.account_id).length" class="publish-mode">
              <label v-if="!automaticIssues(entry.account_id).length">
                <input v-model="automaticAccounts" type="checkbox" :value="entry.account_id" :disabled="!!pending"
                  :aria-label="`${publishAccountLabel(entry.account_id)} ${submission.scheduled_at ? '同步后自动提交预约' : '自动公开发表'}`" />
                {{ submission.scheduled_at ? '同步后自动提交预约' : '同步后自动公开发表' }}
              </label>
              <span v-else>{{ submission.scheduled_at ? '到官网手动确认预约' : nativeSchedulePlatforms.has(entry.platform) ? '同步后由你发表' : '官网确认发表' }}</span>
              <small v-if="automaticIssues(entry.account_id).length">{{ automaticIssues(entry.account_id)[0] }}</small>
              <label v-if="entry.platform === 'bilibili'" class="field">
                创作声明
                <select v-model="bilibiliDeclarations[entry.account_id]" :disabled="!!pending">
                  <option value="">{{ automaticAccounts.includes(entry.account_id) ? '请选择符合视频内容的声明' : '到 B 站手动选择' }}</option>
                  <option v-for="option in bilibiliDeclarationOptions" :key="option">{{ option }}</option>
                </select>
              </label>
              <label v-if="needsBilibiliTag(entry)" class="field">
                投稿标签
                <input v-model.trim="bilibiliTags[entry.account_id]" type="text" maxlength="20" :disabled="!!pending"
                  placeholder="例如 设备试机" :aria-label="publishAccountLabel(entry.account_id) + ' B 站投稿标签'" />
              </label>
              <small v-if="entry.platform === 'bilibili'">{{ needsBilibiliTag(entry)
                ? '标签仅用于 B 站，自动投稿必填。' : '已将话题用作 B 站标签。' }}{{ automaticAccounts.includes(entry.account_id)
                ? '沿用官网分区，未选中时暂停投稿。' : '同步后由你核对并提交。' }}</small>
            </div>
          </li>
        </ul>
        <p v-if="submission.scheduled_at" class="publish-help">计划发布时间 {{ formatTime(submission.scheduled_at) }}。勾选的账号会自动提交预约，其余账号请在官网确认预约，预约成功后由平台到点发布。需修改的账号会保留在草稿。</p>
        <p v-else class="publish-help">勾选的账号会在同步完成后公开发表。登录状态会在同步时核对，需修改的账号会保留在草稿。</p>
      </aside>

      <footer class="publish-panel publish-footer">
        <p v-if="reviewError" class="field-error" role="alert">{{ reviewError }}</p>
        <span class="publish-draft-state">{{ submission.scheduled_at && checkedEntries.length ? `${automaticCount} 个自动提交预约 · ${checkedEntries.length - automaticCount} 个手动确认` : automaticCount ? `${automaticCount} 个账号自动公开发表 · ${checkedEntries.length - automaticCount} 个同步后手动发表`
          : checkedEntries.length ? `将同步 ${checkedEntries.length} 个账号` : '请修正预检问题' }}{{ reviewSkippedCount && checkedEntries.length ? ` · ${reviewSkippedCount} 个保留在草稿` : '' }}</span>
        <button class="publish-button is-primary" type="button" :disabled="!!pending || !checkedEntries.length" @click="submit">
          {{ pending === 'submit' ? '正在排队…' : submission.scheduled_at ? (automaticCount ? '确认定时发布' : '同步定时设置') : automaticCount ? '确认并自动发表' : '确认并开始同步' }}
        </button>
      </footer>
    </div>

    <section v-else-if="page === 'records'" class="publish-panel publish-records" aria-label="发布任务">
      <div class="publish-record-toolbar">
        <div class="publish-tabs" role="group" aria-label="任务范围">
          <button v-for="view in recordViews" :key="view.id" type="button" :aria-pressed="recordView === view.id" @click="changeRecordView(view.id)">{{ view.label }}</button>
        </div>
        <button v-if="recordView !== 'draft'" class="publish-button" type="button" :disabled="refreshingRecords || !!pending" @click="reloadPublishRecords">{{ refreshingRecords ? '正在刷新…' : '刷新列表' }}</button>
      </div>

      <template v-if="recordView === 'draft'">
        <div v-if="hasDraft" class="publish-draft-row">
          <div class="publish-record-name">
            <strong>{{ draftTitle }}</strong>
            <small v-if="draft.asset && draftTitle !== draft.asset.filename">{{ draft.asset.filename }}</small>
          </div>
          <div v-if="selected.length" class="publish-draft-platforms">
            <span v-for="account in selected" :key="account.id" class="publish-record-platform">
              <img v-if="platformIcons[account.platform]" class="publish-platform-icon" :src="platformIcons[account.platform]" alt="" />
              {{ publishAccountLabel(account.id) }}
            </span>
          </div>
          <button class="publish-button" type="button" @click="switchPage('compose')">继续编辑</button>
        </div>
        <div v-else class="publish-record-empty">
          <h2>暂无草稿</h2>
          <p>编辑中的发布内容会自动保存在此浏览器。</p>
        </div>
      </template>

      <div v-if="recordView !== 'draft'" class="publish-record-filters">
        <div class="publish-record-search">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="4.75" /><path d="m12 12 3.5 3.5" />
          </svg>
          <input v-model="recordQuery" type="search" maxlength="500" aria-label="搜索发布任务" placeholder="搜索标题、账号或视频文件名" />
        </div>
        <div class="publish-filter-controls">
          <select v-model="recordPlatform" aria-label="筛选发布平台">
            <option value="">全部平台</option>
            <option v-for="platform in platforms" :key="platform.id" :value="platform.id">{{ platform.name }}</option>
          </select>
          <select v-if="recordView === 'all'" v-model="recordStatus" aria-label="筛选发布状态">
            <option value="">全部状态</option>
            <option v-for="[key, value] in statusEntries" :key="key" :value="key">{{ value }}</option>
          </select>
        </div>
      </div>

      <div v-if="recordView !== 'draft' && visibleBatches.length" class="publish-table-wrap">
        <table class="publish-table" role="table" aria-label="发布批次">
          <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">发布内容</th><th scope="col" role="columnheader">发布账号</th><th scope="col" role="columnheader">创建时间</th><th scope="col" role="columnheader">状态</th><th scope="col" role="columnheader">操作</th></tr></thead>
          <tbody role="rowgroup">
            <template v-for="{ batch, tasks } in visibleBatches" :key="batch.id">
              <tr class="publish-record-row" role="row" :class="{ expanded: expandedBatch === batch.id }">
                <td class="publish-record-name" role="cell">
                  <div class="publish-record-content">
                    <PublishThumbnail :asset-id="batch.asset.id" :cover-id="tasks[0].cover?.id ?? batch.cover?.id" />
                    <div>
                      <strong :title="tasks[0].title">{{ tasks[0].title }}</strong>
                      <small>视频<span v-if="tasks.length > 1"> · {{ tasks.length }} 个账号</span></small>
                    </div>
                  </div>
                </td>
                <td class="publish-account-col" role="cell">
                  <div class="publish-record-accounts">
                    <span v-for="task in tasks.slice(0, 3)" :key="task.id" class="publish-account-pill"
                      :title="(platformInfo(task.platform)?.name || task.platform) + ' · ' + recordAccount(task)">
                      <img v-if="platformIcons[task.platform]" class="publish-platform-icon" :src="platformIcons[task.platform]"
                        :alt="platformInfo(task.platform)?.name || task.platform" />
                      <span>{{ recordAccount(task) }}</span>
                    </span>
                    <span v-if="tasks.length > 3" class="publish-account-overflow">+{{ tasks.length - 3 }} 个</span>
                  </div>
                </td>
                <td class="publish-time-col" role="cell">
                  <time :datetime="batch.created_at" :title="formatTime(batch.created_at)">{{ formatRecordTime(batch.created_at) }}</time>
                  <small v-if="batch.schedule" class="publish-schedule-time">定时 <time :datetime="batch.schedule.at">{{ formatRecordTime(batch.schedule.at) }}</time></small>
                </td>
                <td class="publish-state-col" role="cell">
                  <div class="publish-record-states">
                    <span v-for="status in recordStates(tasks)" :key="status.label" class="status" :data-state="status.state">
                      {{ status.label }}<span v-if="status.count < tasks.length" class="publish-state-count"> · {{ status.count }}</span>
                    </span>
                  </div>
                </td>
                <td class="publish-operation" role="cell">
                  <div class="publish-row-actions">
                    <button type="button" class="publish-link publish-disclosure" :aria-expanded="expandedBatch === batch.id"
                      :aria-controls="expandedBatch === batch.id ? 'publish-detail-' + batch.id : undefined"
                      @click="expandedBatch = expandedBatch === batch.id ? '' : batch.id">{{ expandedBatch === batch.id ? '收起' : '详情' }}</button>
                    <a class="publish-link publish-row-action" :href="'/api/assets/' + batch.asset.id" :download="batch.asset.filename"
                      :title="'下载 ' + batch.asset.filename" aria-label="下载视频">下载</a>
                    <button v-if="batch.schedule?.status === 'pending'" class="publish-link publish-row-action danger" type="button" :disabled="!!pending"
                      @click="cancelSchedule(batch)">{{ batch.tasks.some(task => task.native_schedule_at) ? '取消其他平台定时' : '取消定时' }}</button>
                    <button v-else class="publish-link publish-row-action danger" type="button" :disabled="!!pending"
                      aria-label="删除该批记录" @click="confirmDelete(batch)">删除</button>
                  </div>
                </td>
              </tr>
              <tr v-if="expandedBatch === batch.id" :id="'publish-detail-' + batch.id" class="publish-detail-row" role="row">
                <td colspan="5" role="cell">
                  <ul v-if="batch.tags?.length" class="publish-topic-list publish-common-topics" aria-label="通用话题">
                    <li v-for="tag in batch.tags" :key="tag">#{{ tag }}</li>
                  </ul>
                  <section v-for="task in tasks" :key="task.id" class="publish-batch-task" :aria-label="recordAccount(task)">
                    <header class="publish-batch-task-heading">
                      <span class="publish-record-platform">
                        <img v-if="platformIcons[task.platform]" class="publish-platform-icon" :src="platformIcons[task.platform]" alt="" />
                        <strong>{{ recordAccount(task) }}</strong>
                        <small v-if="task.account_label">{{ platformInfo(task.platform)?.name || task.platform }}</small>
                      </span>
                      <span class="status" :data-state="recordState(task).state">{{ recordState(task).label }}</span>
                    </header>
                    <p v-if="task.title !== tasks[0].title" class="publish-task-title">{{ task.title }}</p>
                    <p v-if="task.description" class="task-copy">{{ task.description }}</p>
                    <ul v-if="task.tags?.length" class="publish-topic-list" aria-label="平台独立话题">
                      <li v-for="tag in task.tags" :key="tag">#{{ tag }}</li>
                    </ul>
                    <p v-if="task.native_schedule_at" class="publish-help">{{ syncPlatformName(task.platform) }}预约时间 {{ formatTime(task.native_schedule_at) }}。<template v-if="task.status === 'submitted' && Date.parse(task.native_schedule_at) > Date.now()">到点后工作台会自动核对发布结果，请保持工作台服务运行。</template></p>
                    <p v-if="task.platform_sync" class="sync-note" role="status">{{ progressNote(task) }}</p>
                    <div v-if="task.platform_sync?.status === 'cover_pending' && task.cover" class="publish-review-cover-list" aria-label="所选封面">
                      <figure v-for="cover in [task.cover, task.secondary_cover].filter((item): item is Cover => Boolean(item))" :key="cover.id" class="publish-task-cover">
                        <img :src="'/api/covers/' + cover.id" alt="" />
                        <figcaption>{{ cover.filename }}</figcaption>
                      </figure>
                    </div>
                    <p v-if="task.platform_work_id" class="publish-help" style="overflow-wrap:anywhere">作品编号 {{ task.platform_work_id }}</p>
                    <div v-if="task.platform_sync?.status !== 'scheduled' && task.platform_sync?.status !== 'cancelled'" class="publish-detail-actions">
                      <button v-if="canOpenEditor(task)" class="publish-button is-primary" type="button" :disabled="!!pending" @click="continuePublishing(task)">{{ needsEditorResync(task) ? '重新同步' : task.platform_sync?.status === 'cover_pending' ? '打开原发布页' : task.native_schedule_at ? '继续预约' : '继续发布' }}</button>
                      <button v-if="canSync(task) && (!canOpenEditor(task) || task.platform_sync?.status === 'cover_pending')"
                        class="publish-button" :class="{ 'is-primary': !canOpenEditor(task) }" type="button" :disabled="!!pending" @click="syncPlatform(task)">{{ task.platform_sync?.status === 'retry_confirm' ? '确认未发布，重试' : ['uncertain', 'cover_pending'].includes(task.platform_sync?.status ?? '') ? '核对后重试' : ['failed', 'launch_failed'].includes(task.platform_sync?.status ?? '') ? '重试同步' : task.platform_sync?.status === 'queued' ? '继续同步' : task.platform_sync?.status === 'copy_changed' ? '重新同步' : '同步到' + syncPlatformName(task.platform) }}</button>
                      <button v-if="canEditCopy(task)" class="publish-button" type="button" :disabled="!!pending" @click="openCopyEditor(task)">{{ task.native_schedule_at ? '修改任务' : '修改文案' }}</button>
                      <button v-if="canCheckPublication(task)" class="publish-button"
                        type="button" :disabled="!!pending" @click="openPublishCheck(task)">回查作品状态</button>
                      <button v-if="task.account_id" class="publish-button" type="button" :disabled="!!profileOpening" @click="openAccountProfile(task.account_id)">{{ task.platform_sync?.status === 'waiting_login' ? '去登录' : '打开账号窗口' }}</button>
                      <a v-else class="publish-button" :href="platformInfo(task.platform)?.studio" target="_blank" rel="noopener noreferrer">打开官方后台</a>
                      <a v-if="task.url" class="publish-button" :href="task.url" target="_blank" rel="noopener noreferrer">查看作品</a>
                      <button v-if="task.status === 'published' || (task.status === 'submitted' && task.native_schedule_at && task.platform_work_id)" class="publish-button" type="button" :disabled="!!pending" @click="markPlatformDeleted(task)">标记平台已删除</button>
                      <button class="publish-button" type="button" @click="copyTask(task, task.tags ?? batch.tags)">复制文案</button>
                      <button v-if="needsManualRegistration(task)" class="publish-button" type="button" @click="startEdit(task)">登记结果</button>
                      <button v-if="task.platform === 'wechat' && task.status === 'published'" class="publish-button" type="button" @click="openMetrics(task)">作品数据</button>
                    </div>
                    <form v-if="editing[task.id]" class="result-form" @submit.prevent="recordResult(task)">
                      <label class="field">状态<select v-model="editing[task.id].status" aria-label="登记状态"><option v-for="[key, value] in statusEntries.filter(([key]) => key !== 'deleted')" :key="key" :value="key">{{ value }}</option></select></label>
                      <label class="field">作品链接<input v-model="editing[task.id].url" type="url" placeholder="https://" /></label>
                      <div class="publish-detail-actions"><button class="publish-button is-primary" :disabled="!!pending">保存结果</button><button type="button" class="publish-button" @click="delete editing[task.id]">取消</button></div>
                    </form>
                  </section>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
        <div class="publish-table-total publish-pagination">
          <span>共 {{ recordTotal }} 个批次</span>
          <div class="publish-pagination-controls">
            <select v-model.number="recordPageSize" aria-label="每页批次数" :disabled="recordPageLoading">
              <option :value="10">10 条/页</option><option :value="20">20 条/页</option><option :value="50">50 条/页</option>
            </select>
            <button class="publish-button" type="button" :disabled="recordPageLoading || recordPage <= 1" @click="goRecordPage(recordPage - 1)">上一页</button>
            <span>{{ recordPage }} / {{ recordPageCount }}</span>
            <button class="publish-button" type="button" :disabled="recordPageLoading || recordPage >= recordPageCount" @click="goRecordPage(recordPage + 1)">下一页</button>
          </div>
        </div>
      </div>
      <div v-else-if="recordView !== 'draft'" class="publish-record-empty">
        <h2>{{ recordPageLoading ? '正在加载发布记录…' : recordQuery || recordPlatform || recordStatus ? '没有匹配的任务' : recordView === 'published' ? '暂无已发布作品' : '暂无发布任务' }}</h2>
        <p v-if="currentRecordRows.length">试试调整搜索词或筛选条件。</p>
        <p v-else-if="recordView === 'published'">在全部任务中登记为已发布后，作品会出现在这里。</p>
        <p v-else>创建发布任务后，可在这里同步素材和查看发布状态。</p>
      </div>
    </section>

    <section v-else-if="page === 'data'" class="work-data" aria-labelledby="work-data-title">
      <header class="directory-heading">
        <h1 id="work-data-title">{{ dataView === 'dashboard' ? '视频运营大屏' : '作品数据' }}</h1>
        <div v-if="dataView === 'works'" class="directory-actions">
          <button type="button" class="directory-button" :disabled="loadingData || !!refreshingMetric" @click="loadData()">{{ loadingData ? '正在刷新…' : '刷新列表' }}</button>
          <button type="button" class="directory-button strong" :disabled="collectBusy" @click="runCollector()">{{ collectBusy ? '采集中…' : '立即采集' }}</button>
        </div>
      </header>
      <div class="publish-tabs ops-view-tabs" role="group" aria-label="作品数据视图">
        <button type="button" :aria-pressed="dataView === 'dashboard'" @click="dataView = 'dashboard'">运营大屏</button>
        <button type="button" :aria-pressed="dataView === 'works'" @click="dataView = 'works'">作品列表</button>
      </div>
      <div class="work-data-scope">
        <select v-model="dataPlatform" aria-label="筛选作品平台">
          <option value="">全部平台</option>
          <option v-for="platform in platforms" :key="platform.id" :value="platform.id">{{ platform.name }}</option>
        </select>
        <select v-model="includeHistory" aria-label="作品数据范围">
          <option :value="false">最新采集</option>
          <option :value="true">含历史数据</option>
        </select>
        <strong>{{ worksTotal }} 条作品</strong>
        <span v-for="item in workTotals" :key="item.key">{{ metricLabels[item.key] }} <b>{{ item.value }}</b>
          <small v-if="item.count && item.count < worksTotal">（{{ item.count }}/{{ worksTotal }}）</small>
        </span>
        <small v-if="lastObserved">最近快照 {{ formatTime(lastObserved) }}</small>
      </div>
      <OperationsDashboard v-if="dataView === 'dashboard'" :platform="dataPlatform" :key="String(includeHistory)" :entries="dashboardEntries" :metrics="allBoardMetrics" :platforms="platforms" :accounts="collected.accounts" :collecting="collectBusy" :collect-notice="collectNotice"
        :overview="operationsOverview" :overview-error="overviewError" :followers="followerCards" :follower-error="followerError" :loading="loadingData" :error="dataError"
        @refresh="loadData" @collect="runCollector()" @details="openDashboardWork" @records="changeRecordView('all'); switchPage('records')" />
      <div v-else class="directory-panel">
        <p v-if="collectNotice" class="ops-collector-notice" role="status">{{ collectNotice }}</p>
        <p v-if="dataError" class="notice error" role="alert">{{ dataError }}</p>
        <p v-if="loadingData && !worksTotal" class="directory-empty" role="status">正在加载作品数据…</p>
        <div v-else-if="!worksTotal" class="directory-empty">
          <h2>{{ !includeHistory ? '最新采集未返回作品' : dataPlatform ? '此平台暂无已发布作品' : '当前没有已发布的作品' }}</h2>
          <button v-if="!includeHistory" type="button" class="directory-button" @click="includeHistory = true">查看历史数据及待采集作品</button>
          <button v-else-if="dataPlatform" type="button" class="directory-button" @click="dataPlatform = ''">查看全部平台</button>
          <template v-else>
            <p>在发布工作台登记为已发布后，作品会出现在这里。</p>
            <button type="button" class="directory-button strong" @click="changeRecordView('all'); switchPage('records')">去发布工作台</button>
          </template>
        </div>
        <template v-else>
          <div class="directory-scroll" role="region" aria-label="作品指标表格" tabindex="0">
            <table role="table" class="work-table compact-table" aria-label="作品数据">
              <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">作品 / 平台</th><th role="columnheader" v-for="key in metricNames" :key="key" scope="col" class="metric-column">{{ metricLabels[key] }}</th><th role="columnheader" scope="col">数据时间</th><th v-if="showWorkActions" role="columnheader" scope="col">操作</th></tr></thead>
              <tbody role="rowgroup"><tr role="row" v-for="{ task, snapshot, videoUrl } in publishedWorkRows" :key="task.id">
                <th role="rowheader" scope="row" class="compact-primary">
                  <div class="work-title">
                    <PublishThumbnail :asset-id="task.assetId" :cover-id="task.coverId" />
                    <div>
                      <div>{{ task.title }}</div>
                      <small v-if="snapshot?.published_at">发布 {{ formatTime(snapshot.published_at) }}</small>
                      <span class="directory-platform"><img v-if="platformIcons[task.platform]" :src="platformIcons[task.platform]" alt="" />{{ platformInfo(task.platform)?.name || task.platform }}<template v-if="task.account_label"> · {{ task.account_label }}</template></span>
                    </div>
                  </div>
                </th>
                <td role="cell" v-for="key in metricNames" :key="key" class="metric-column compact-metric" :data-label="metricLabels[key]">{{ snapshot?.[key]?.toLocaleString('zh-CN') ?? '—' }}</td>
                <td role="cell" class="work-observed compact-primary">
                  <template v-if="snapshot">{{ formatTime(snapshot.observed_at) }}<span>{{ metricSource(snapshot) }}</span></template>
                  <template v-else>{{ missingWorkMetrics(task) }}</template>
                </td>
                <td v-if="showWorkActions" role="cell" :class="{ 'compact-actions': videoUrl || task.platform === 'wechat' || !snapshot }">
                  <div class="directory-actions">
                    <a v-if="videoUrl" class="work-action-button" :href="videoUrl" target="_blank" rel="noopener noreferrer">打开视频</a>
                    <button v-if="task.platform === 'wechat'" type="button" class="directory-link" :disabled="!!refreshingMetric || openingWechatStudio" @click="refreshWorkMetrics(task)">{{ refreshingMetric === task.id ? '正在读取…' : '刷新数据' }}</button>
                    <button v-if="!snapshot" type="button" class="directory-link" :disabled="!!refreshingMetric" @click="openMetrics(task)">录入数据</button>
                    <button v-if="task.platform === 'wechat'" type="button" class="directory-link" :disabled="!!refreshingMetric || openingWechatStudio" @click="openWechatMetricsStudio(task)">打开视频号助手</button>
                  </div>
                  <p v-if="refreshMetricErrors[task.id]" class="field-error" role="alert">{{ refreshMetricErrors[task.id] }}</p>
                </td>
              </tr>
              <tr role="row" v-for="work in importedWorkRows" :key="work.id">
                <th role="rowheader" scope="row" class="compact-primary">
                  <div class="work-title">
                    <WorkCoverImage :url="work.cover_url" class="imported-work-cover">
                      <span class="imported-work-cover imported-work-fallback"><img v-if="platformIcons[work.platform]" :src="platformIcons[work.platform]" alt="" /></span>
                    </WorkCoverImage>
                    <div><div>{{ work.title }}</div><small v-if="work.published_at">发布 {{ formatTime(work.published_at) }}</small><span class="directory-platform"><img v-if="platformIcons[work.platform]" :src="platformIcons[work.platform]" alt="" />{{ platformInfo(work.platform)?.name || work.platform }} · {{ work.account_label }}</span></div>
                  </div>
                </th>
                <td v-for="key in metricNames" :key="key" role="cell" class="metric-column compact-metric" :data-label="metricLabels[key]">{{ work[key]?.toLocaleString('zh-CN') ?? '—' }}</td>
                <td role="cell" class="work-observed compact-primary">{{ formatTime(work.observed_at) }}<span>{{ metricSource(work) }}</span></td>
                <td v-if="showWorkActions" role="cell" class="compact-actions">
                  <div class="directory-actions">
                    <a v-if="work.url" class="work-action-button" :href="work.url" target="_blank" rel="noopener noreferrer">打开视频</a>
                    <button v-else class="work-action-button" type="button" @click="activeCollected = work">作品详情</button>
                  </div>
                </td>
              </tr>
              </tbody>
            </table>
          </div>
          <footer class="directory-foot">共 {{ worksTotal }} 条作品</footer>
        </template>
      </div>
    </section>

    <InquiryLeads v-else-if="page === 'leads'" :api="api" :focus-id="inquiryFocus" @focus-finished="inquiryFocus = ''"
      @configure-ai="switchPage('ai-settings')" @open-inbox="openInquiryChat" @open-customer="customerEntry = { source: $event }" />
    <LeadCenter v-else-if="page === 'lead-center'" :api="api" :customer-id="customerId" @source="openCustomerOrigin"
      @inquiries="switchPage('leads')" @inbox="switchPage('inbox')" @new-customer="customerEntry = {}"
      @deleted="id => { if (customerId === id) customerId = '' }" />
    <CustomerService v-else-if="page === 'customer-service'" :api="api" @configure-ai="switchPage('ai-settings')" @open-accounts="switchPage('accounts')" />
    <AiSettings v-else-if="page === 'ai-settings'" :api="api" @open-inquiries="switchPage('leads')" />
    <section v-else-if="page === 'accounts' && platforms.length" class="accounts-directory" aria-label="平台账号">
      <header class="accounts-toolbar">
        <div class="accounts-search"><span aria-hidden="true">⌕</span><input v-model="accountQuery" type="search" aria-label="搜索账号" placeholder="搜索账号名称或 ID"></div>
        <select v-model="accountPlatformFilter" class="accounts-platform-filter" aria-label="筛选平台"><option value="all">全部平台</option><option v-for="platform in platforms" :key="platform.id" :value="platform.id">{{ platform.name }}</option></select>
        <span class="accounts-total">{{ visibleAccountRows.length }} 个账号</span>
        <div class="accounts-toolbar-actions">
          <span class="accounts-shared-status" :class="{ 'is-connected': accountConnections['default-douyin'] }" title="各平台的默认账号共用这套同步助手">
            <i aria-hidden="true"></i>默认助手{{ accountConnections['default-douyin'] === undefined ? '待检查' : accountConnections['default-douyin'] ? '已连接' : '未连接' }}
          </span>
          <button class="accounts-refresh" :disabled="checkingAccounts" :aria-busy="checkingAccounts" @click="checkAccountsManually">{{ checkingAccounts ? '检查中…' : '检查登录' }}</button>
          <details ref="accountAddMenu" class="accounts-add-menu">
            <summary>＋ 新增账号</summary>
            <div>
              <button v-for="platform in platforms" :key="platform.id" type="button" @click="editAccount(platform.id, 'add')">
                <span class="account-platform-icon" :data-platform="platform.id">{{ marks[platform.id] }}</span>{{ platform.name }}
              </button>
            </div>
          </details>
        </div>
      </header>
      <div class="accounts-table-wrap">
        <table role="table" class="accounts-table compact-table" aria-label="平台账号">
          <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">账号</th><th role="columnheader" scope="col">平台</th><th role="columnheader" scope="col">平台登录</th><th role="columnheader" scope="col" class="account-operation-heading">操作</th></tr></thead>
          <tbody role="rowgroup">
            <tr role="row" v-for="{account, platform} in visibleAccountRows" :key="account.id">
              <td role="cell" class="compact-primary">
                <div class="account-identity">
                  <span class="account-platform-icon account-large-icon" :data-platform="platform.id">
                    <img v-if="account.avatar_url && !failedAccountAvatars.has(account.id + account.avatar_url)" :src="account.avatar_url" alt="" referrerpolicy="no-referrer" @error="failedAccountAvatars.add(account.id + account.avatar_url)">
                    <template v-else>{{ marks[platform.id] }}</template>
                  </span>
                  <div class="account-identity-copy">
                    <strong>{{ account.nickname || (!account.external_id && account.label === '默认账号' ? platform.name + '账号' : account.label) }}</strong>
                    <small class="account-identity-meta">
                      <span v-if="account.nickname && account.label !== '默认账号' && account.label !== account.nickname">{{ account.label }}</span>
                      <span :title="account.id === activeAccountId(platform.id) ? accountIdText(platform.id) : ''">{{ account.external_id ? 'ID ' + account.external_id : 'ID 未登记' }}</span>
                    </small>
                  </div>
                </div>
              </td>
              <td role="cell" data-label="平台">
                <span class="account-platform-name"><img v-if="platformIcons[platform.id]" :src="platformIcons[platform.id]" alt="" />{{ platform.name }}</span>
              </td>
              <td role="cell" data-label="平台登录">
                <span class="account-login-state" :data-state="savedAccountStatus(account)" :title="savedAccountStatus(account) === 'last_logged_in' ? '上次检查时已登录，打开后台可确认当前状态' : ''"><i aria-hidden="true"></i>{{ accountLabels[savedAccountStatus(account)] }}</span>
                <small v-if="hasAccountConflict(account)" class="account-isolated-status">请切换正确的登录账号或修改登记 ID。保留一条对应的账号记录。</small>
                <small v-if="account.id !== 'default-' + platform.id && accountConnections[account.id] !== undefined" class="account-isolated-status">
                  独立助手{{ accountConnections[account.id] ? '已连接' : '未连接' }}
                </small>
              </td>
              <td role="cell" class="compact-actions"><div class="account-row-actions">
                <button type="button" class="account-open" :data-state="savedAccountStatus(account)"
                  :disabled="!!profileOpening" @click="openAccountProfile(account.id, account.platform)">{{ accountActionLabel(account) }}</button>
                <button type="button" class="account-edit" @click="editAccount(platform.id, 'id', account.id)">修改 ID</button>
                <button v-if="account.id !== 'default-' + account.platform" type="button" class="account-delete"
                  :disabled="!!profileOpening || !!pending" @click="confirmDeleteAccount(account)">删除</button>
              </div></td>
            </tr>
          </tbody>
        </table>
        <div v-if="!visibleAccountRows.length" class="accounts-empty">{{ accountQuery || accountPlatformFilter !== 'all' ? '没有匹配的账号，请调整搜索条件。' : '还没有账号，点击右上角新增账号。' }}</div>
      </div>
      <footer v-if="accountSupport === 'unavailable' && !accountConnections['default-douyin']" class="accounts-footnote">
        <p>连接 ego lite 同步助手后即可检查登录状态。</p>
        <button :disabled="!!profileOpening" @click="openAccountProfile('default-douyin')">连接默认助手</button>
      </footer>
    </section>
    <dialog ref="copyDialog" aria-labelledby="publish-copy-title" @cancel.prevent="!pending && copyDialog?.close()">
      <form v-if="copyEdit" @submit.prevent="saveTaskCopy">
        <h2 id="publish-copy-title">{{ copyEdit.task.native_schedule_at ? '修改发布任务' : '修改发布文案' }}</h2>
        <p>{{ platformInfo(copyEdit.task.platform)?.name }} · {{ recordAccount(copyEdit.task) }}</p>
        <label class="field">标题<input v-model="copyEdit.draft.title" required maxlength="100" :disabled="!!pending" /></label>
        <label class="field">简介<textarea v-model="copyEdit.draft.description" rows="5" maxlength="2000" :disabled="!!pending" /></label>
        <template v-if="copyEdit.task.native_schedule_at">
          <label class="field">预约时间<input v-model="copyEdit.publishAt" type="datetime-local" :step="(copyScheduleRule?.step_minutes ?? 1) * 60" required :disabled="!!pending" /></label>
          <p v-if="copyScheduleError" class="field-error" role="status">{{ copyScheduleError }}
            <button v-if="copyScheduleRule" type="button" class="text-button" :disabled="!!pending" @click="copyEdit.publishAt = suggestedPublishTime([copyScheduleRule], copyEdit.publishAt)">使用建议时间</button>
          </p>
          <p class="publish-help">按浏览器时区（{{ publishTimeZone }}）设置。保存后需重新同步，才会提交预约。</p>
        </template>
        <p v-else-if="copyEdit.task.platform_sync?.status === 'ready'" class="publish-help">保存后，重新同步才能把新版文案填到官方发布页。</p>
        <p v-if="copyError" class="field-error" role="alert">{{ copyError }}</p>
        <div class="dialog-actions">
          <button type="button" class="publish-button" :disabled="!!pending" @click="copyDialog?.close()">取消</button>
          <button type="submit" class="publish-button is-primary" :disabled="!!pending || !copyEdit.draft.title.trim()">{{ copyEdit.task.native_schedule_at ? '保存修改' : '保存文案' }}</button>
        </div>
      </form>
    </dialog>

    <dialog :open="!!activeCollected" v-if="activeCollected" class="metrics-dialog creator-work-dialog" aria-labelledby="creator-work-title">
      <h2 id="creator-work-title">{{ activeCollected.title }}</h2>
      <p>{{ syncPlatformName(activeCollected.platform) }} · 创作者后台 · {{ formatTime(activeCollected.observed_at) }}</p>
      <p v-for="key in metricNames" :key="key">{{ metricLabels[key] }} {{ activeCollected[key]?.toLocaleString('zh-CN') ?? '—' }}</p>
      <a v-if="activeCollected.url" :href="activeCollected.url" target="_blank" rel="noopener noreferrer">查看平台作品</a>
      <button type="button" class="directory-button" @click="activeCollected = undefined">关闭</button>
    </dialog>

    <dialog ref="metricsDialog" class="metrics-dialog" aria-labelledby="metrics-title" @cancel.prevent="!metricsBusy && !refreshingMetric && metricsDialog?.close()">
      <h2 id="metrics-title">{{ platformInfo(metricsTask?.platform ?? '')?.name }}作品数据</h2>
      <p>{{ metricsTask?.title }}</p>
      <div v-if="metricsCurrent" class="metrics-current" aria-live="polite">
        <strong>{{ metricsCurrent.title }}</strong>
        <p>{{ metricSource(metricsCurrent) }} · {{ formatTime(metricsCurrent.observed_at) }}</p>
        <dl class="metric-grid">
          <div v-for="key in metricNames" :key="key">
            <dt>{{ metricLabels[key] }}</dt><dd>{{ metricsCurrent[key]?.toLocaleString('zh-CN') ?? '暂无' }}</dd>
          </div>
        </dl>
        <details v-if="earlierMetrics.length">
          <summary>查看以往记录</summary>
          <ul>
            <li v-for="item in earlierMetrics" :key="item.id">
              {{ formatTime(item.observed_at) }} · {{ metricSource(item) }} · {{ metricNames.map(key => `${metricLabels[key]} ${item[key] ?? '暂无'}`).join('，') }}
            </li>
          </ul>
        </details>
      </div>
      <p v-else>目前还没有数据。</p>
      <p v-if="metricsTask?.platform === 'wechat' && !metricsManual">用 ego lite 读取视频号助手「最近视频」的播放、喜欢、评论和转发。</p>
      <label v-if="metricsVideos.length && !metricsManual" class="field">
        选择要关联的作品
        <select v-model="metricsSelection" aria-label="选择要关联的作品">
          <option :value="-1" disabled>按作品文案和发布时间确认</option>
          <option v-for="(video, index) in metricsVideos" :key="index" :value="index">{{ video.title }} · {{ video.published_at }}</option>
        </select>
      </label>
      <dl v-if="!metricsManual && metricsVideos[metricsSelection]" class="metric-grid">
        <div v-for="key in metricNames" :key="key">
          <dt>{{ metricLabels[key] }}</dt><dd>{{ metricsVideos[metricsSelection]![key]?.toLocaleString('zh-CN') ?? '暂无' }}</dd>
        </div>
      </dl>
      <form v-if="metricsManual" id="manual-metrics" class="metric-inputs" @submit.prevent="saveMetrics">
        <label v-for="key in metricNames" :key="key" class="field">{{ metricLabels[key] }}
          <input v-model.number="metricsInputs[key]" type="number" inputmode="numeric" min="0" max="9007199254740991" step="1" placeholder="暂无" />
        </label>
      </form>
      <p v-if="metricsError" class="field-error" role="alert">{{ metricsError }}</p>
      <div class="dialog-actions">
        <button type="button" class="secondary" :disabled="metricsBusy || !!refreshingMetric" @click="metricsDialog?.close()">关闭</button>
        <button v-if="!metricsManual && metricsTask?.platform === 'wechat'" type="button" class="secondary"
          :disabled="openingWechatStudio || !!refreshingMetric" @click="openWechatMetricsStudio(metricsTask)">打开视频号助手</button>
        <a v-else-if="!metricsManual" class="secondary" :href="platformInfo(metricsTask?.platform ?? '')?.studio" target="_blank" rel="noopener noreferrer">打开官方后台</a>
        <button v-if="!metricsManual" type="button" class="secondary" :disabled="metricsBusy || !!refreshingMetric" @click="metricsManual = true; metricsError = ''">手动录入</button>
        <button v-if="metricsTask?.platform === 'wechat' && !metricsManual" type="button" :class="metricsVideos.length ? 'secondary' : 'primary'" :disabled="metricsBusy || !!refreshingMetric || openingWechatStudio" @click="refreshWorkMetrics(metricsTask)">{{ refreshingMetric ? '正在读取…' : '刷新数据' }}</button>
        <button v-if="!metricsManual && metricsVideos.length" type="button" class="primary" :disabled="metricsBusy || !!refreshingMetric || metricsSelection < 0" @click="saveMetrics">保存这条数据</button>
        <button v-if="metricsManual" type="submit" form="manual-metrics" class="primary" :disabled="metricsBusy || metricNames.every(key => metricsInputs[key] === '')">保存这条数据</button>
      </div>
    </dialog>

    <dialog ref="accountDialog" aria-labelledby="account-dialog-title" @cancel.prevent="!pending && accountDialog?.close()">
      <form @submit.prevent="saveAccount">
        <h2 id="account-dialog-title">{{ accountEdit?.kind === 'add' ? '新增' + (platformInfo(accountEdit.platform)?.name || '') + '账号' : '登记账号 ID' }}</h2>
        <label class="field">
          {{ accountEdit?.kind === 'add' ? '账号备注' : accountIdLabels[accountEdit?.platform ?? ''] || '平台账号 ID' }}
          <input v-model="accountInput" :maxlength="accountEdit?.kind === 'add' ? 40 : 64" autofocus />
        </label>
        <p v-if="accountError" class="field-error" role="alert">{{ accountError }}</p>
        <div class="dialog-actions">
          <button type="button" class="secondary" :disabled="!!pending" @click="accountDialog?.close()">取消</button>
          <button type="submit" class="primary" :disabled="!!pending">{{ accountEdit?.kind === 'add' ? '保存并打开登录窗口' : '保存 ID' }}</button>
        </div>
      </form>
    </dialog>

    <dialog ref="deleteAccountDialog" aria-labelledby="delete-account-title" @cancel.prevent="!pending && deleteAccountDialog?.close()">
      <form @submit.prevent="deleteAccount">
        <h2 id="delete-account-title">删除账号？</h2>
        <p>{{ platformInfo(accountToDelete?.platform ?? '')?.name }} · {{ accountToDelete?.nickname || accountToDelete?.label }}</p>
        <p>此账号将从工作台移除，绑定的客服配置也会删除。历史发布记录和平台作品会保留。</p>
        <p v-if="deleteAccountError" class="field-error" role="alert">{{ deleteAccountError }}</p>
        <div class="dialog-actions">
          <button type="button" autofocus class="secondary" :disabled="!!pending" @click="deleteAccountDialog?.close()">取消</button>
          <button type="submit" class="danger-primary" :disabled="!!pending">{{ pending ? '正在删除…' : '确认删除' }}</button>
        </div>
      </form>
    </dialog>

    <dialog ref="deleteDialog" aria-labelledby="delete-title" @cancel.prevent="!pending && deleteDialog?.close()">
      <form @submit.prevent="deleteBatch">
        <h2 id="delete-title">{{ deleteCancelsSync ? '取消任务并删除记录？' : '删除这条发布记录？' }}</h2>
        <p>{{ batchToDelete?.asset.filename }} · {{ batchToDelete?.tasks.length }} 个平台任务</p>
        <p>原视频和平台上已发布的作品会保留。</p>
        <p v-if="deleteSubmitting">正在向平台提交，更新结果后即可处理。</p>
        <p v-else-if="deleteCancelsSync">取消后，工作台会停止处理这批任务。平台编辑页上已经上传的内容可能仍会显示。</p>
        <p v-if="deleteError" class="field-error" role="alert">{{ deleteError }}</p>
        <div class="dialog-actions">
          <button type="button" autofocus class="secondary" :disabled="!!pending" @click="deleteDialog?.close()">取消</button>
          <button type="submit" class="danger-primary" :disabled="!!pending || deleteSubmitting">{{ pending ? '正在删除…' : deleteCancelsSync ? '取消任务并删除' : '确认删除' }}</button>
        </div>
      </form>
    </dialog>
    <DouyinInbox v-show="page === 'inbox' && inboxPlatform === 'douyin'" :api="api" :lead="inquiryChat"
      :chat="chatJump?.platform === 'douyin' ? chatJump : undefined"
      @open-customer="customerEntry = { source: $event }" @open-customer-service="switchPage('customer-service')" />
    <XiaohongshuInbox v-show="page === 'inbox' && inboxPlatform === 'xiaohongshu'" :api="api"
      :chat="chatJump?.platform === 'xiaohongshu' ? chatJump : undefined" @open-customer="customerEntry = { source: $event }" />
    <CustomerEntry v-if="customerEntry" :api="api" :source="customerEntry.source" @view="openCustomer" @close="customerEntry = undefined" />
  </main>
</template>
