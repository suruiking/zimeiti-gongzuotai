<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { groupInquiryComments, inquiryAccountKey } from './inquiryGroups'
import InquiryAvatar from './InquiryAvatar.vue'

type Source = 'own' | 'competitor' | 'other'
type LeadPlatform = 'douyin' | 'wechat'
type CommentWindow = 3 | 7 | 30
type ResultFilter = 'pending' | 'saved' | 'all'
type AliasSuggestion = { term: string; kind: 'alias' | 'related' }
type AliasResult = { suggestions: AliasSuggestion[]; source: 'ai' | 'local' }
type AliasPurpose = 'search' | 'title'
type SearchRequest = {
  keyword: string
  platform: LeadPlatform
  days: 30
  title_terms?: string[]
  exclude_title_terms?: string[]
  ai_title_filter?: boolean
  ai_comment_filter?: boolean
}
type Candidate = {
  key: string
  saved: boolean
  title_match?: string
  can_update_link?: boolean
  age_days: number
  lead: {
    platform: LeadPlatform; work_id: string | null
    video_url: string; video_title: string; publisher: string; source: Source
    commenter_profile_url: string | null
    commenter_avatar_url?: string | null
    equipment: string; commenter: string; comment: string; comment_time: string; reason: string
  }
}
type VideoGroup = {
  key: string
  video: Candidate['lead']
  videoUrl: string
  items: Candidate[]
}
type SearchResult = {
  state: 'done' | 'login'; search_limited: boolean; attempted: number; video_count: number; partial_videos: number
  searched_keywords: string[]
  planned: number; budget_exhausted: boolean
  discovered_videos: number; related_videos: number; eligible_videos: number; complete_videos: number
  publication_start: string; publication_end: string; unknown_publication_count: number
  keyword_details: { keyword: string; status: keyof typeof keywordStatus; count: number }[]
  comment_count: number; recent_counts: Record<CommentWindow, number>; unknown_time_count: number; results: Candidate[]
  title_review?: { matched: number; excluded: number; sampled: number; notSelected: number } | null
  ai_title_review?:
    | { status: 'used'; screened: number; related: number; uncertain: number; excluded: number; usage: TokenUsage | null }
    | { status: 'fallback'; usage: TokenUsage | null }
    | null
  ai_comment_review?:
    | { status: 'used'; screened: number; matched: number; uncertain: number; usage: TokenUsage | null }
    | { status: 'fallback'; usage: TokenUsage | null }
    | null
}
type TokenUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number }
const keywordStatus = {
  done: '已翻到底', stalled: '停止加载', timeout: '达到时间上限', unavailable: '搜索或筛选未加载', login: '待登录或验证',
  paused: '等待登录或验证后重试',
  date_limit: '已翻到三个月边界', scroll_end: '已到滚动底部', page_limit: '达到翻页上限',
}
const props = defineProps<{
  api: <T>(route: string, init?: RequestInit) => Promise<T>
  sourceLabels: Record<Source, string>
  platformLabels: Record<LeadPlatform, string>
}>()
const emit = defineEmits<{
  imported: [result: { added: number; duplicates: number; updated_links?: number; updated_avatars?: number }]
  'avatars-refreshed': []
  'configure-ai': []
}>()

const keyword = ref('')
const platform = ref<LeadPlatform>('douyin')
const days = ref<CommentWindow>(7)
const busy = ref(false)
const saving = ref(false)
const report = ref<SearchResult>()
const selection = ref<string[]>([])
const resultFilter = ref<ResultFilter>('pending')
const resultView = ref<'grouped' | 'compact'>('grouped')
const error = ref('')
const importMessage = ref('')
const latestRequest = ref<SearchRequest>()
const aliasBusy = ref<AliasPurpose | null>(null)
const aliasErrors = ref({ search: '', title: '' })
const aliasResults = ref<Partial<Record<AliasPurpose, AliasResult>>>({})
const titleKeywords = ref('')
const excludedTitles = ref('')
const aiTitleFilter = ref(false)
const aiCommentFilter = ref(false)
const aiConnection = ref<'loading' | 'ready' | 'missing' | 'error'>('loading')
const enteredTerms = computed(() => splitTerms(keyword.value))
const titleTerms = computed(() => splitTerms(titleKeywords.value, /[#＃,，\r\n]/))
const aliasSeed = computed(() => enteredTerms.value[0] ?? '')

async function loadAiConnection() {
  aiConnection.value = 'loading'
  try {
    const settings = await props.api<{ configured: boolean }>('/ai/settings')
    aiConnection.value = settings.configured ? 'ready' : 'missing'
  } catch {
    aiConnection.value = 'error'
  }
}

onMounted(loadAiConnection)

const visibleResults = computed(() => report.value?.results.filter(item => item.age_days < days.value) ?? [])
const pendingResults = computed(() => visibleResults.value.filter(item => !item.saved || item.can_update_link))
const savedResults = computed(() => visibleResults.value.filter(item => item.saved && !item.can_update_link))
const resultFilters = computed(() => [
  { value: 'pending' as const, label: '待处理', count: pendingResults.value.length },
  { value: 'saved' as const, label: '已入库', count: savedResults.value.length },
  { value: 'all' as const, label: '全部', count: visibleResults.value.length },
])
const filteredResults = computed(() => resultFilter.value === 'pending' ? pendingResults.value :
  resultFilter.value === 'saved' ? savedResults.value : visibleResults.value)
const available = computed(() => filteredResults.value.filter(item => !item.saved || item.can_update_link))
const coverageIssues = computed(() => {
  const result = report.value
  if (!result) return []
  const issues: string[] = []
  if (result.search_limited) issues.push('部分关键词搜索未完成')
  if (result.budget_exhausted) issues.push(`已达时间上限，${Math.max(0, result.planned - result.attempted)} 条候选作品未检查`)
  if (result.unknown_publication_count) issues.push(`${result.unknown_publication_count} 条作品的发布日期待核实`)
  if (result.partial_videos) issues.push(`${result.partial_videos} 条作品的评论未读全`)
  if (result.unknown_time_count) issues.push(`${result.unknown_time_count} 条评论的时间未识别`)
  return issues
})
const videoGroups = computed(() => {
  const groups = new Map<string, VideoGroup>()
  for (const item of filteredResults.value) {
    const { lead } = item
    const workId = lead.work_id || lead.video_url
    const key = workId ? `${lead.platform}:${workId}` : item.key
    let group = groups.get(key)
    if (!group) {
      group = { key, video: lead, videoUrl: lead.video_url, items: [] }
      groups.set(key, group)
    }
    if (!group.videoUrl && lead.video_url) group.videoUrl = lead.video_url
    group.items.push(item)
  }
  return [...groups.values()].map(group => ({
    ...group,
    accounts: groupInquiryComments(group.items, item => inquiryAccountKey(item.lead) ?? item.key),
  }))
})

watch(platform, () => {
  report.value = undefined
  latestRequest.value = undefined
  selection.value = []
  error.value = ''
  importMessage.value = ''
})

watch([days, resultFilter], () => {
  const availableKeys = new Set(available.value.map(item => item.key))
  selection.value = selection.value.filter(key => availableKeys.has(key))
})

watch(aliasSeed, () => {
  aliasErrors.value = { search: '', title: '' }
  aliasResults.value = {}
})

function normalizeTerm(value: string) {
  return value.normalize('NFKC').toLowerCase()
}

function splitTerms(value: string, separator = /[#＃]/) {
  const terms = new Map<string, string>()
  for (const part of value.split(separator)) {
    const term = part.trim()
    const key = normalizeTerm(term)
    if (term && !terms.has(key)) terms.set(key, term)
  }
  return [...terms.values()]
}

function hasAlias(term: string, purpose: AliasPurpose = 'search') {
  const terms = purpose === 'title' ? titleTerms.value : enteredTerms.value
  return terms.some(item => normalizeTerm(item) === normalizeTerm(term))
}

function toggleAlias(term: string, purpose: AliasPurpose = 'search') {
  const field = purpose === 'title' ? titleKeywords : keyword
  const terms = purpose === 'title' ? titleTerms.value : enteredTerms.value
  const max = purpose === 'title' ? 12 : 5
  if (hasAlias(term, purpose)) field.value = terms.filter(item => normalizeTerm(item) !== normalizeTerm(term)).join('#')
  else if (terms.length < max) field.value = [...terms, term].join('#')
}

async function suggestAliases(purpose: AliasPurpose) {
  if (aliasBusy.value || busy.value || saving.value) return
  const seed = aliasSeed.value
  if (seed.length < 2 || seed.length > 60) {
    aliasErrors.value[purpose] = '先输入一个 2 到 60 字的设备关键词。'
    return
  }
  aliasErrors.value[purpose] = ''
  aliasBusy.value = purpose
  try {
    const result = await props.api<AliasResult>('/leads/aliases', post({ keyword: seed, purpose }))
    if (aliasSeed.value === seed) aliasResults.value[purpose] = result
  } catch (failure) {
    if (aliasSeed.value === seed) aliasErrors.value[purpose] = (failure as Error).message
  } finally {
    aliasBusy.value = null
  }
}

function post(body: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

async function search(resume = false) {
  if (busy.value || saving.value) return
  const request: SearchRequest = resume && latestRequest.value ? latestRequest.value : {
    keyword: keyword.value.trim(), platform: platform.value, days: 30,
    ...(platform.value === 'douyin' ? {
      title_terms: titleTerms.value, exclude_title_terms: splitTerms(excludedTitles.value, /[#＃,，\r\n]/),
      ai_title_filter: aiConnection.value === 'ready' && aiTitleFilter.value,
      ai_comment_filter: aiConnection.value === 'ready' && aiCommentFilter.value,
    } : {}),
  }
  const terms = splitTerms(request.keyword)
  if (!terms.length || terms.length > 5 || terms.some(term => term.length < 2 || term.length > 60)) {
    error.value = '请输入 1 到 5 个关键词，每个词 2 到 60 字，用 # 分隔。'
    return
  }
  if ([request.title_terms, request.exclude_title_terms].some(list => list && (list.length > 12 ||
    list.some(term => term.length < 2 || term.length > 60)))) {
    error.value = '标题匹配词和排除词各最多 12 个，每个词 2 到 60 字。'
    return
  }
  latestRequest.value = request
  error.value = ''
  importMessage.value = ''
  report.value = undefined
  selection.value = []
  resultFilter.value = 'pending'
  busy.value = true
  try {
    report.value = await props.api<SearchResult>('/leads/search', post(request))
    if (report.value.results.some(item => item.saved && item.lead.commenter_avatar_url)) emit('avatars-refreshed')
  }
  catch (failure) { error.value = (failure as Error).message }
  finally { busy.value = false }
}

async function importCandidates(keys: string[]) {
  const items = available.value.filter(item => keys.includes(item.key))
  if (!items.length || busy.value || saving.value) return
  saving.value = true
  error.value = ''
  importMessage.value = ''
  const total = { added: 0, duplicates: 0, updated_links: 0, updated_avatars: 0 }
  try {
    for (let offset = 0; offset < items.length; offset += 200) {
      const batch = items.slice(offset, offset + 200)
      const result = await props.api<{ added: number; duplicates: number; updated_links?: number; updated_avatars?: number }>('/leads/import', post({ leads: batch.map(item => item.lead) }))
      total.added += result.added
      total.duplicates += result.duplicates
      total.updated_links += result.updated_links ?? 0
      total.updated_avatars += result.updated_avatars ?? 0
      batch.forEach(item => { item.saved = true; item.can_update_link = false })
      selection.value = selection.value.filter(key => batch.every(item => item.key !== key))
    }
  } catch (failure) {
    error.value = (failure as Error).message
  } finally {
    const updates = [
      total.added ? `已入库 ${total.added} 条` : '',
      total.updated_links ? `已补充 ${total.updated_links} 条作品链接` : '',
      total.updated_avatars ? `已补充 ${total.updated_avatars} 条头像` : '',
      total.duplicates ? `${total.duplicates} 条已在库中` : '',
    ].filter(Boolean)
    if (updates.length) {
      importMessage.value = updates.join('，') + '。'
      emit('imported', total)
    }
    saving.value = false
  }
}
</script>

<template>
  <section class="panel search-panel" aria-label="搜索作品评论">
    <form class="search-form" @submit.prevent="search()">
      <label class="field">平台
        <select v-model="platform" :disabled="busy || saving">
          <option v-for="(label, value) in platformLabels" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <label class="field search-keyword">设备关键词
        <input v-model="keyword" type="search" required maxlength="306" placeholder="例如 床垫围边机" />
      </label>
      <button class="secondary alias-generate" type="button" :disabled="!aliasSeed || aliasBusy !== null || busy || saving"
        @click="suggestAliases('search')">{{ aliasBusy === 'search' ? '正在找别名…' : 'AI 生成别名' }}</button>
      <label class="field">显示评论时间
        <select v-model.number="days" :disabled="saving">
          <option :value="3">最近 3 天</option>
          <option :value="7">最近 7 天</option>
          <option :value="30">最近 30 天</option>
        </select>
      </label>
      <button class="primary" :disabled="busy || saving">{{ busy ? '正在搜索…' : `搜索${platformLabels[platform]}` }}</button>
    </form>
    <p v-if="aliasErrors.search" class="field-error search-feedback" role="alert">{{ aliasErrors.search }}</p>
    <div v-if="aliasResults.search" class="alias-picker">
      <p class="data-meta" role="status">
        {{ aliasResults.search.source === 'ai' ? '别名建议' : '内置别名建议' }}，已选 {{ enteredTerms.length }} / 5 个词
      </p>
      <div v-if="aliasResults.search.suggestions.length" class="alias-options" role="group" aria-label="可选的设备别名">
        <button v-for="item in aliasResults.search.suggestions" :key="item.term" type="button" class="alias-option"
          :aria-pressed="hasAlias(item.term)" :disabled="busy || saving || (!hasAlias(item.term) && enteredTerms.length >= 5)"
          @click="toggleAlias(item.term)">
          <span aria-hidden="true">{{ hasAlias(item.term) ? '✓' : '+' }}</span>
          {{ item.term }}<small v-if="item.kind === 'related'">范围较宽</small>
        </button>
      </div>
      <p v-else class="data-meta">没有找到可用别名，可以用原词搜索。</p>
    </div>
    <div v-if="platform === 'douyin'" class="title-filter">
      <div class="filter-toggles">
        <label class="filter-toggle">
          <input v-model="aiTitleFilter" type="checkbox" role="switch" :disabled="busy || saving || aiConnection !== 'ready'" />
          AI 筛选作品标题
        </label>
        <label class="filter-toggle">
          <input v-model="aiCommentFilter" type="checkbox" role="switch" :disabled="busy || saving || aiConnection !== 'ready'" />
          AI 筛选评论
        </label>
      </div>
      <p v-if="aiCommentFilter" class="data-meta">结合视频标题判断近 30 天实读评论里的采购意向。</p>
      <p v-if="aiConnection === 'missing'" class="data-meta">
        绑定 DeepSeek API Key 后可开启。
        <button type="button" class="text-button" :disabled="busy || saving" @click="emit('configure-ai')">前往 AI 设置</button>
      </p>
      <p v-else-if="aiConnection === 'error'" class="data-meta">
        无法读取 AI 配置。
        <button type="button" class="text-button" @click="loadAiConnection">重试</button>
      </p>
      <div class="title-filter-fields">
        <label class="field">标题匹配词
          <input v-model="titleKeywords" type="text" maxlength="731" :disabled="busy || saving" placeholder="例如 床垫围边机#床垫包边机" />
        </label>
        <label class="field">标题排除词
          <input v-model="excludedTitles" type="text" maxlength="731" :disabled="busy || saving" placeholder="例如 汽车脚垫#板材封边" />
        </label>
        <button type="button" class="secondary" :disabled="!aliasSeed || aliasBusy !== null || busy || saving"
          @click="suggestAliases('title')">{{ aliasBusy === 'title' ? '正在生成标题词…' : 'AI 生成标题词' }}</button>
      </div>
      <p class="data-meta">
        <template v-if="aiTitleFilter">DeepSeek 根据标题和匹配词判断相关性，只读取判为相关的作品评论。</template>
        <template v-else>命中匹配词的作品优先读，最多抽查 3 条未命中的作品。</template>
        多个词用 # 或逗号分隔。命中排除词的跳过。
      </p>
      <p v-if="aliasErrors.title" class="field-error" role="alert">{{ aliasErrors.title }}</p>
      <div v-if="aliasResults.title" class="alias-picker">
        <p class="data-meta" role="status">
          {{ aliasResults.title.source === 'ai' ? '标题匹配建议' : '内置标题匹配建议' }}，点选后加入匹配词
        </p>
        <div class="alias-options" role="group" aria-label="可选的标题匹配词">
          <button v-for="item in aliasResults.title.suggestions" :key="item.term" type="button" class="alias-option"
            :aria-pressed="hasAlias(item.term, 'title')" :disabled="busy || saving || (!hasAlias(item.term, 'title') && titleTerms.length >= 12)"
            @click="toggleAlias(item.term, 'title')">
            <span aria-hidden="true">{{ hasAlias(item.term, 'title') ? '✓' : '+' }}</span>
            {{ item.term }}<small v-if="item.kind === 'related'">范围较宽</small>
          </button>
        </div>
      </div>
    </div>
    <p class="data-meta search-caption">
      <template v-if="platform === 'wechat'">电脑微信已登录时，工作台会自动打开「发现 → 搜一搜」，按「最新」逐词翻到近三个月的日期边界。</template>
      <template v-else>抖音最多同时搜索 2 个词，按「半年内＋综合排序」找作品。作品去重后，再逐条读取近三个月发布的相关作品的评论。</template>
      多个词用 # 分隔。每轮筛查近 30 天的评论，搜索后可切换显示时间。
    </p>
    <p v-if="busy" class="data-meta search-feedback" role="status">正在读取{{ platformLabels[platform] }}的作品和评论，作品较多时可能需要几分钟。</p>
    <p v-if="error && !report" class="notice error search-feedback" role="alert">{{ error }}</p>

    <template v-if="report">
      <p v-if="report.state === 'login'" class="notice search-feedback" role="status">
        请在 ego lite 完成抖音登录或页面验证，再回到这里重试。
        <button class="secondary" type="button" @click="search(true)">登录后重试</button>
      </p>
      <div class="search-results">
        <header class="review-heading">
          <div>
            <h3>询盘搜索结果</h3>
            <p class="data-meta">{{ platformLabels[platform] }} / {{ latestRequest?.keyword }} / 最近 {{ days }} 天</p>
          </div>
          <p class="review-totals"><strong>{{ report.video_count }}</strong> 个评论区
            <span><strong>{{ report.comment_count }}</strong> 条已读评论</span>
          </p>
        </header>
        <p v-if="report.ai_title_review" class="data-meta" role="status">
          <template v-if="report.ai_title_review.status === 'used'">
            AI 筛选 {{ report.ai_title_review.screened }} 条标题，{{ report.ai_title_review.related }} 条相关，
            {{ report.ai_title_review.uncertain }} 条待确认。标题排除 {{ report.ai_title_review.excluded }} 条。
          </template>
          <template v-else>AI 标题筛选暂不可用，本轮标题已改用关键词规则。</template>
          <template v-if="report.ai_title_review.usage?.total_tokens">
            用量 {{ report.ai_title_review.usage.total_tokens.toLocaleString() }} Token。
          </template>
        </p>
        <p v-if="report.ai_comment_review" class="data-meta" role="status">
          <template v-if="report.ai_comment_review.status === 'used'">
            AI 筛选 {{ report.ai_comment_review.screened }} 条评论，{{ report.ai_comment_review.matched }} 条明确询盘评论，
            {{ report.ai_comment_review.uncertain }} 条待确认。
          </template>
          <template v-else>AI 评论筛选暂不可用，本轮评论已改用关键词规则。</template>
          <template v-if="report.ai_comment_review.usage?.total_tokens">
            评论筛选用量 {{ report.ai_comment_review.usage.total_tokens.toLocaleString() }} Token。
          </template>
        </p>
        <p v-if="report.title_review" class="data-meta">
          <template v-if="latestRequest?.title_terms?.length">
            标题命中 {{ report.title_review.matched }} 条，拟抽查 {{ report.title_review.sampled }} 条，
            {{ report.title_review.notSelected }} 条未命中且未进入抽查。
          </template>
          标题排除 {{ report.title_review.excluded }} 条。
        </p>
        <p v-if="coverageIssues.length" class="review-coverage" role="status">
          <strong>本轮覆盖有限</strong> {{ coverageIssues.join('；') }}。
        </p>
        <details class="review-details">
          <summary>查看搜索范围</summary>
          <p class="data-meta">
            去重后找到 {{ report.discovered_videos }} 条作品，其中 {{ report.related_videos }} 条{{ report.title_review && latestRequest?.title_terms?.length ? '未被标题排除' : '相关' }}，
            {{ report.eligible_videos }} 条已确认发布于 {{ report.publication_start }} 至 {{ report.publication_end }}。
          </p>
          <p class="data-meta">
            {{ report.complete_videos }} 个评论区已读完，最近 {{ days }} 天读到 {{ report.recent_counts[days] }} 条评论。
          </p>
          <ul class="review-keywords">
            <li v-for="term in report.keyword_details" :key="term.keyword" class="data-meta">
              {{ term.keyword }}：{{ term.count }} 条作品，{{ keywordStatus[term.status] }}
            </li>
          </ul>
        </details>
        <div class="review-toolbar">
          <div class="review-filters" role="group" aria-label="按处理状态筛选">
            <button v-for="filter in resultFilters" :key="filter.value" type="button" class="review-filter"
              :aria-pressed="resultFilter === filter.value" :disabled="saving" @click="resultFilter = filter.value">
              {{ filter.label }} <span>{{ filter.count }}</span>
            </button>
          </div>
          <div v-if="visibleResults.length" class="review-filters review-views" role="group" aria-label="结果显示方式">
            <button type="button" class="review-filter" :aria-pressed="resultView === 'grouped'"
              @click="resultView = 'grouped'">按作品分组</button>
            <button type="button" class="review-filter" :aria-pressed="resultView === 'compact'"
              @click="resultView = 'compact'">紧凑表格</button>
          </div>
          <div v-if="available.length" class="search-import">
            <button class="text-button" type="button" :disabled="saving"
              @click="selection = selection.length === available.length ? [] : available.map(item => item.key)">
              {{ selection.length === available.length ? '取消全选' : '全选当前候选' }}
            </button>
            <button class="primary" type="button" :disabled="busy || !selection.length || saving" @click="importCandidates(selection)">
              入库已选 {{ selection.length }} 条
            </button>
          </div>
        </div>
        <p v-if="saving || importMessage" class="data-meta" role="status">{{ saving ? '正在保存…' : importMessage }}</p>
        <p v-if="error" class="notice error search-feedback" role="alert">{{ error }}</p>
        <p v-if="!filteredResults.length" class="search-empty">
          <template v-if="!visibleResults.length">
            {{ report.state === 'login' ? '当前还没有可复核的结果。' : report.recent_counts[days] ? '本轮已读的近期评论里未发现疑似询盘。' : '本轮未读到所选时间范围内的评论。' }}
          </template>
          <template v-else>{{ resultFilter === 'pending' ? '当前没有待处理询盘。' : '当前没有已入库询盘。' }}</template>
        </p>
        <div v-else-if="resultView === 'compact'" class="review-table-scroll" role="region" aria-label="询盘结果表格" tabindex="0">
          <table class="review-table">
            <thead>
              <tr>
                <th scope="col">选择</th>
                <th scope="col">留言人</th>
                <th scope="col">评论原文和入选理由</th>
                <th scope="col">来源作品</th>
                <th scope="col">评论时间</th>
                <th scope="col">处理</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in filteredResults" :key="item.key">
                <td>
                  <input v-if="!item.saved || item.can_update_link" v-model="selection" type="checkbox" :value="item.key"
                    :disabled="saving" :aria-label="`选择 ${item.lead.commenter} 的询盘`" />
                </td>
                <th scope="row">
                  <InquiryAvatar :name="item.lead.commenter" :url="item.lead.commenter_avatar_url" />
                  <a v-if="item.lead.commenter_profile_url" :href="item.lead.commenter_profile_url" target="_blank" rel="noopener noreferrer">
                    {{ item.lead.commenter }}
                  </a>
                  <span v-else>{{ item.lead.commenter }}</span>
                </th>
                <td>
                  <span class="review-table-comment">{{ item.lead.comment }}</span>
                  <div v-if="item.lead.reason" class="review-evidence"><span class="review-reason">{{ item.lead.reason }}</span></div>
                </td>
                <td>
                  <a v-if="item.lead.video_url" :href="item.lead.video_url" target="_blank" rel="noopener noreferrer">
                    {{ item.lead.video_title || '查看原视频' }}
                  </a>
                  <span v-else>{{ item.lead.video_title || item.lead.equipment }}</span>
                  <p class="data-meta">{{ sourceLabels[item.lead.source] }}</p>
                  <p v-if="item.title_match !== undefined" class="data-meta">
                    {{ item.title_match ? '标题命中 ' + item.title_match : '未命中标题词，抽查发现' }}
                  </p>
                </td>
                <td class="review-table-time">{{ item.lead.comment_time || '—' }}</td>
                <td>
                  <button v-if="!item.saved || item.can_update_link" type="button" class="secondary" :disabled="saving"
                    :aria-label="`${item.can_update_link ? '补充原视频链接' : '确认入库'}：${item.lead.commenter}`" @click="importCandidates([item.key])">
                    {{ item.can_update_link ? '补充链接' : '确认入库' }}
                  </button>
                  <span v-else class="data-meta">已入库</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <ul v-else class="search-groups">
          <li v-for="group in videoGroups" :key="group.key" class="search-group">
            <div class="search-group-heading">
              <div class="search-video">
                <h4>{{ group.video.video_title || group.video.equipment }}</h4>
                <p class="data-meta">
                  {{ sourceLabels[group.video.source] }}<template v-if="group.video.publisher"> · {{ group.video.publisher }}</template>
                </p>
              </div>
              <div class="search-group-actions">
                <span class="search-group-count">{{ group.items.length }} 条询盘</span>
                <a v-if="group.videoUrl" :href="group.videoUrl" target="_blank" rel="noopener noreferrer">查看原视频</a>
              </div>
            </div>
            <ul class="search-matches">
              <li v-for="account in group.accounts" :key="account.key" class="search-account">
                <div v-if="account.comments.length > 1" class="search-account-heading">
                  <strong>{{ account.comments[0]?.lead.commenter }} 的 {{ account.comments.length }} 条留言</strong>
                  <button v-if="account.comments.filter(item => !item.saved).length > 1" type="button"
                    class="secondary" :disabled="saving" @click="importCandidates(account.comments.map(item => item.key))">
                    入库该账号的留言
                  </button>
                </div>
                <ul class="search-account-comments">
                  <li v-for="item in account.comments" :key="item.key" class="search-match">
                    <span class="review-select">
                      <input v-if="!item.saved || item.can_update_link" v-model="selection" type="checkbox" :value="item.key" :disabled="saving"
                        :aria-label="`选择 ${item.lead.commenter} 的询盘`" />
                    </span>
                    <div class="search-comment">
                      <p class="search-comment-meta">
                        <InquiryAvatar :name="item.lead.commenter" :url="item.lead.commenter_avatar_url" />
                        <span class="search-commenter">{{ item.lead.commenter }}</span>
                        <span v-if="item.lead.comment_time">{{ item.lead.comment_time }}</span>
                      </p>
                      <strong>{{ item.lead.comment }}</strong>
                      <p class="review-evidence">
                        <span v-if="item.lead.reason" class="review-reason">{{ item.lead.reason }}</span>
                        <span>{{ item.lead.equipment }}</span>
                        <span v-if="item.title_match !== undefined">
                          {{ item.title_match ? '标题命中 ' + item.title_match : '未命中标题词，抽查发现' }}
                        </span>
                      </p>
                    </div>
                    <div class="search-match-actions">
                      <span v-if="item.saved" class="data-meta">已入库</span>
                      <a v-if="item.lead.commenter_profile_url" :href="item.lead.commenter_profile_url" target="_blank" rel="noopener noreferrer">查看留言人主页</a>
                      <button v-if="!item.saved || item.can_update_link" type="button" class="secondary" :disabled="saving"
                        :aria-label="`${item.can_update_link ? '补充原视频链接' : '确认入库'}：${item.lead.commenter}`" @click="importCandidates([item.key])">
                        {{ item.can_update_link ? '补充作品链接' : '确认入库' }}
                      </button>
                    </div>
                  </li>
                </ul>
              </li>
            </ul>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>

<style scoped>
.search-form { display: flex; align-items: end; gap: 12px; flex-wrap: wrap; }
.search-form .field { margin-top: 0; }
.search-keyword { flex: 1; min-width: min(100%, 220px); }
.search-form .primary { padding-block: 11px; }
.search-form .alias-generate { padding-block: 11px; }
.title-filter { display: grid; gap: 7px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
.filter-toggles { display: flex; flex-wrap: wrap; gap: 8px 20px; }
.filter-toggle { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.filter-toggle input { accent-color: var(--accent); }
.title-filter-fields { display: flex; align-items: end; flex-wrap: wrap; gap: 10px; }
.title-filter-fields .field { flex: 1 1 200px; margin: 0; }
.title-filter-fields .secondary { padding-block: 11px; }
.title-filter .alias-picker { margin-top: 0; }
.alias-picker { display: grid; gap: 7px; padding: 10px 12px; margin-top: 10px; border-inline-start: 2px solid var(--line); }
.alias-options { display: flex; flex-wrap: wrap; gap: 6px; }
.alias-option { display: inline-flex; align-items: baseline; gap: 5px; padding: 5px 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--paper); color: var(--accent); font-size: 13px; }
.alias-option small { color: var(--muted); font-size: 11px; }
.alias-option[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-light); }
.search-caption, .search-feedback, .search-results { margin-top: 12px; }
.search-results { display: grid; gap: 8px; border-top: 1px solid var(--line); padding-top: 15px; }
.search-results h3 { font-size: 16px; }
.review-heading, .review-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px 14px; }
.review-heading .data-meta { margin-top: 3px; overflow-wrap: anywhere; }
.review-totals { display: flex; align-items: baseline; gap: 4px; color: var(--muted); font-size: 13px; }
.review-totals span { margin-inline-start: 9px; }
.review-totals strong { color: var(--ink); }
.review-coverage { padding: 8px 11px; border-inline-start: 3px solid #a76522; background: #fff4e6; color: #704414; font-size: 13px; line-height: 1.5; }
.review-coverage strong { margin-inline-end: 5px; }
.review-details { font-size: 13px; color: var(--muted); }
.review-details summary { width: fit-content; cursor: pointer; color: var(--accent); padding-block: 4px; }
.review-details p { margin-top: 4px; }
.review-keywords { margin: 4px 0 0; padding-inline-start: 20px; }
.review-toolbar { padding-block: 5px; }
.review-filters { display: flex; flex-wrap: wrap; gap: 4px; }
.review-filter { border: 1px solid transparent; border-radius: 7px; background: transparent; color: var(--muted); padding: 7px 9px; font-size: 13px; }
.review-filter span { margin-inline-start: 3px; font-variant-numeric: tabular-nums; }
.review-filter:hover, .review-filter[aria-pressed="true"] { background: var(--accent-light); color: var(--accent); }
.review-filter[aria-pressed="true"] { border-color: var(--line); font-weight: 700; }
.review-views { margin-inline-end: auto; }
.review-table-scroll { min-width: 0; overflow-x: auto; border: 1px solid var(--line); border-radius: 9px; }
.review-table-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.review-table { width: 100%; min-width: 665px; border-collapse: collapse; font-size: 13px; }
.review-table th, .review-table td { text-align: start; padding: 8px 10px; vertical-align: top; overflow-wrap: anywhere; }
.review-table thead th { background: #eef5f8; color: var(--muted); white-space: nowrap; }
.review-table tbody tr { border-top: 1px solid var(--line); }
.review-table tbody tr:hover, .review-table tbody tr:focus-within { background: #f5fafc; }
.review-table th:first-child, .review-table td:first-child { width: 1%; text-align: center; }
.review-table th:nth-child(4) { width: 24%; }
.review-table input { accent-color: var(--accent); }
.review-table a { color: var(--accent); }
.review-table-comment { white-space: pre-wrap; }
.review-table-time, .review-table .secondary { white-space: nowrap; }
.review-table .secondary { padding: 4px 9px; }
.search-empty { color: var(--muted); padding: 8px 0; }
.search-groups, .search-matches, .search-account-comments { list-style: none; padding: 0; margin: 0; }
.search-groups { display: grid; gap: 12px; }
.search-group { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
.search-group-heading { display: flex; align-items: start; justify-content: space-between; flex-wrap: wrap; gap: 8px 16px; padding: 12px 15px; background: #eef5f8; border-bottom: 1px solid var(--line); }
.search-video { min-width: 0; flex: 1 1 240px; }
.search-video h4 { font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
.search-video .data-meta { margin-top: 3px; }
.search-group-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 12px; }
.search-group-count { color: var(--muted); font-size: 12px; }
.search-group-actions a, .search-match-actions a { color: var(--accent); font-size: 13px; white-space: nowrap; }
.search-account + .search-account, .search-match + .search-match { border-top: 1px solid var(--line); }
.search-account-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 12px; padding: 7px 15px; background: #f3f8fa; color: var(--accent); font-size: 13px; }
.search-account-heading .secondary { padding: 4px 9px; }
.search-match { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: start; gap: 12px; padding: 11px 15px; overflow-wrap: anywhere; }
.search-matches input { margin-top: 5px; accent-color: var(--accent); }
.search-comment-meta { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; margin-bottom: 3px; color: var(--muted); font-size: 12px; }
.search-commenter { color: var(--accent); font-size: 14px; font-weight: 700; }
.search-comment strong { white-space: pre-wrap; }
.review-evidence { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; margin-top: 5px; color: var(--muted); font-size: 12px; }
.review-reason { padding: 2px 6px; border-radius: 4px; color: var(--accent); background: var(--accent-light); }
.search-match-actions { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.search-match-actions .secondary { padding: 4px 9px; }
.search-import { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
@media (max-width: 540px) {
  .search-keyword { flex-basis: 100%; }
  .search-match { grid-template-columns: 16px minmax(0, 1fr); gap: 6px 10px; }
  .search-match-actions { grid-column: 2; }
}
</style>
