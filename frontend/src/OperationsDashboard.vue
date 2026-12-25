<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import FollowerOverview, { type FollowerCard } from './FollowerOverview.vue'
import OperationsSpotlight from './OperationsSpotlight.vue'
import FollowerSummary from './FollowerSummary.vue'
import WorkPlatformMatrix from './WorkPlatformMatrix.vue'
import WorkCoverImage from './WorkCoverImage.vue'
import PublishThumbnail from './PublishThumbnail.vue'
import { platformIcons } from './platformIcons'

type Metric = { views: number | null; likes: number | null; comments: number | null; shares: number | null; observed_at: string }
type Work = { id: string; title: string; platform: string; account_id?: string; account_label?: string }
type Entry = { batchId: string; metricsId: string; work: Work; assetId: string; coverUrl?: string; coverId?: string; date: string; publishedAt?: string; scheduledAt?: string; confirmedSchedule?: string; state: string; status: string }
type Overview = {
  start_date: string; end_date: string; new_views: number | null; views_days: number;
  net_followers: number | null; follower_accounts?: number;
  new_interactions: number | null; interaction_days: number; interaction_rate: number | null;
  new_works: number | null; dated_works: number
}
const props = defineProps<{
  overview?: Overview; overviewError: string; followers: FollowerCard[]; followerError: string;
  platform: string; entries: Entry[]; platforms: { id: string; name: string }[]; metrics: Record<string, Metric>;
  loading: boolean; error: string; collecting: boolean; collectNotice: string;
  accounts: { id: string; platform: string; label: string; status: string; count: number; checked_at: string }[]
}>()
defineEmits<{ refresh: []; collect: []; details: [id: string]; records: [] }>()
const platform = computed(() => props.platform)
const rank = ref<'views' | 'likes' | 'comments'>('views')
const format = (value: number | null | undefined) => value == null ? '—' : value.toLocaleString('zh-CN')
const name = (id: string) => props.platforms.find(item => item.id === id)?.name ?? id
const scope = computed(() => props.entries.filter(item => !platform.value || item.work.platform === platform.value))
const published = computed(() => scope.value.filter(item => item.state === 'published'))
const stats = computed(() => {
  const overview = props.overview
  const dates = published.value.map(row => Date.parse(row.publishedAt ?? '')).filter(Number.isFinite)
  const start = Date.parse(overview?.start_date + 'T00:00:00+08:00')
  const end = Date.parse(overview?.end_date + 'T00:00:00+08:00') + 86400000
  const recent = dates.filter(date => date >= start && date < end && date <= Date.now())
  return [
    { key: 'views', label: '全平台新增播放', period: '近 7 天', value: overview?.new_views,
      note: overview?.views_days ? `已记录 ${overview.views_days}/7 天的可比增量` : '等待连续两天的播放快照' },
    { key: 'followers', label: '全平台净增粉丝', period: '近 7 天', value: overview?.net_followers,
      note: overview?.follower_accounts ? `来自 ${overview.follower_accounts} 个可比账号` : '等待粉丝历史快照' },
    { key: 'interactions', label: '全平台新增互动', period: '近 7 天', value: overview?.new_interactions,
      note: overview?.interaction_days
        ? `赞评转净增 · ${overview.interaction_days}/7 天可比`
        : '等待赞、评论、转发历史快照',
      detail: overview?.interaction_rate == null ? '' : `互动率 ${overview.interaction_rate.toFixed(1)}%` },
    { key: 'works', label: '近 7 天发布作品', period: '近 7 天',
      value: overview && (dates.length || !published.value.length) ? recent.length : null,
      note: `当前筛选 · ${dates.length}/${published.value.length} 条有发布时间` },
  ]
})
const pending = computed(() => scope.value.filter(item => !['published', 'cancelled', 'deleted'].includes(item.state)))
const progress = computed(() => {
  const now = Date.now()
  const buckets: Record<string, Entry[]> = { '已预约': [], '待提交': [], '处理中': [], '需核对': [] }
  for (const item of pending.value) {
    const key = item.state === 'submitted' && item.confirmedSchedule
      ? Date.parse(item.confirmedSchedule) > now ? '已预约' : '需核对'
      : item.state === 'ready' ? '待提交'
      : ['submitted','review','scheduled','syncing','queued','submitting','retry_check'].includes(item.state) ? '处理中' : '需核对'
    buckets[key]!.push(item)
  }
  buckets['已预约']!.sort((a,b) => Date.parse(a.confirmedSchedule!) - Date.parse(b.confirmedSchedule!))
  return buckets
})
const chosen = ref('')
watch(platform, () => { chosen.value = '' })
const category = computed(() => chosen.value || Object.keys(progress.value).find(key => progress.value[key]!.length) || '已预约')
const visibleTasks = computed(() => progress.value[category.value] ?? [])
const appointment = (time: string) => new Date(time).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
})
const ranking = computed(() => [...published.value].sort((a, b) => {
  const av = props.metrics[a.metricsId]?.[rank.value] ?? -1
  const bv = props.metrics[b.metricsId]?.[rank.value] ?? -1
  return bv - av || b.date.localeCompare(a.date)
}).slice(0, 8))
const timestamp = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai',hour12:false })
const shortDate = (value: string) => value.slice(5).replace('-', '/')
</script>

<template>
  <section class="ops-board" aria-label="视频运营总览" :aria-busy="loading">
    <div class="ops-controls">
      <p>作品按账号统计，播放量矩阵按发布批次合并。</p>
      <button type="button" :disabled="loading" @click="$emit('refresh')">{{ loading ? '加载中…' : '刷新看板' }}</button>
      <button type="button" class="ops-collect" :disabled="collecting" @click="$emit('collect')">{{ collecting ? '采集中…' : '立即采集' }}</button>
    </div>
    <p v-if="collectNotice" role="status" class="ops-collector-notice">{{ collectNotice }}</p>
    <p v-if="error" class="ops-error" role="alert">{{ error }}</p>
    <div class="ops-hero">
      <OperationsSpotlight :entries="scope" :accounts="accounts" :collecting="collecting" :metrics="metrics" :platforms="platforms"
        @details="$emit('details', $event)" @records="$emit('records')" />
      <FollowerSummary :cards="followers" :platforms="platforms" />
    </div>
    <section aria-labelledby="ops-overview-heading" class="ops-overview">
      <div class="ops-overview-heading">
        <h2 id="ops-overview-heading">近 7 天 · 运营概览</h2>
        <span v-if="overview">{{ shortDate(overview.start_date) }} – {{ shortDate(overview.end_date) }} · 北京时间</span>
      </div>
      <p v-if="overviewError" class="ops-error" role="alert">{{ overviewError }}</p>
      <div class="ops-stats">
        <article v-for="item in stats" :key="item.key" class="ops-period-metric" :data-metric="item.key" :title="[item.note, item.detail].filter(Boolean).join(' · ')">
          <span>{{ item.label }}</span>
          <strong>{{ format(item.value) }}</strong>
          <small>{{ item.detail || item.note }}</small>
        </article>
      </div>
    </section>
    <FollowerOverview :cards="followers" :platforms="platforms" :error="followerError" />
    <WorkPlatformMatrix :entries="entries" :platforms="platforms" :metrics="metrics" :selected-platform="platform" />
    <div class="ops-columns">
      <section class="ops-panel ops-ranking">
        <header><h2>作品榜单</h2>
          <select v-model="rank" aria-label="榜单排序"><option value="views">按播放</option><option value="likes">按点赞</option><option value="comments">按评论</option></select>
        </header>
        <ul v-if="ranking.length">
          <li v-for="entry in ranking" :key="entry.work.id">
            <button type="button" class="ops-work" @click="$emit('details', entry.work.id)">
              <WorkCoverImage :url="entry.coverUrl">
              <PublishThumbnail v-if="entry.assetId" :asset-id="entry.assetId" />
              <img v-else-if="platformIcons[entry.work.platform]" class="ops-work-icon" :src="platformIcons[entry.work.platform]" alt="">
              </WorkCoverImage>
              <span><strong>{{ entry.work.title }}</strong><small>{{ name(entry.work.platform) }}<template v-if="entry.work.account_label"> · {{ entry.work.account_label }}</template></small></span>
            </button>
            <strong>{{ format(metrics[entry.metricsId]?.[rank]) }}</strong>
          </li>
        </ul>
        <p v-else class="ops-empty">暂无已发布作品。</p>
      </section>
      <section class="ops-panel ops-tasks">
        <header><h2>发布进度</h2><button type="button" @click="$emit('records')">查看发布记录</button></header>
        <div class="ops-task-stats" role="group" aria-label="按账号任务查看发布进度">
          <button v-for="(items, label) in progress" :key="label" type="button"
            :aria-pressed="category === label" @click="chosen = String(label)">{{ label }} <strong>{{ items.length }}</strong></button>
        </div>
        <ul v-if="visibleTasks.length">
          <li v-for="item in visibleTasks" :key="item.work.id">
            <PublishThumbnail :asset-id="item.assetId" :cover-id="item.coverId" />
            <span class="task-identity">
              <strong :title="item.work.title">{{ item.work.title || '未命名视频' }}</strong>
              <small>
                <img v-if="platformIcons[item.work.platform]" :src="platformIcons[item.work.platform]" alt="" />
                <span :title="item.work.account_label">{{ name(item.work.platform) }}<template v-if="item.work.account_label"> · {{ item.work.account_label }}</template></span>
              </small>
            </span>
            <span class="ops-state" :data-state="item.state">{{ category === '已预约' && item.confirmedSchedule ? appointment(item.confirmedSchedule) : item.status }}</span>
          </li>
        </ul>
        <p v-else class="ops-empty">暂无「{{ category }}」任务。</p>
      </section>
    </div>
    <section v-if="accounts.length" class="ops-panel ops-platforms">
      <header><div><h2>采集状态</h2><p>账号窗口运行时每 6 小时采集一次，按北京时间保留每日快照。</p></div></header>
      <ul>
        <li v-for="account in accounts.filter(item => !platform || platform === item.platform)" :key="account.id">
          <span><img v-if="platformIcons[account.platform]" :src="platformIcons[account.platform]" alt="">{{ name(account.platform) }} · {{ account.label }}</span>
          <small v-if="account.checked_at">{{ timestamp(account.checked_at) }}</small>
          <strong>{{ account.status === 'ok' ? account.count + ' 条已同步' : account.status === 'partial' ? account.count + ' 条已采集 · 范围未确认' : ({ pending:'待采集', unbound:'待登记账号', account:'账号需核对', empty:'暂无作品', unavailable:'暂未读到指标' }[account.status] ?? account.status) }}</strong>
        </li>
      </ul>
    </section>
  </section>
</template>

<style scoped>
.ops-board { --ops-text:#122745; --ops-muted:#526884; --ops-border:#d9e5f4; --ops-blue:#2459b9; display:grid; gap:16px; color:var(--ops-text); font-variant-numeric:tabular-nums; }
.ops-controls { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.ops-controls p { margin:0 auto 0 0; }
.ops-controls label, header label { display:flex; align-items:center; gap:6px; }
.ops-board button:not(.ops-work), .ops-board select { min-height:35px; border:1px solid var(--ops-border); border-radius:8px; background:#fff; color:var(--ops-text); padding:4px 10px; font:inherit; font-size:13px; }
.ops-board button:not(:disabled) { cursor:pointer; }
.ops-hero { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(0,1fr); gap:14px; }
.ops-overview { display:grid; gap:8px; }
.ops-period-metric { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:4px 8px; min-width:0;
  align-items:baseline; background:var(--paper,#fff); border:1px solid var(--ink); border-left:5px solid var(--period-accent,var(--memphis-blue));
  border-radius:7px; padding:9px 10px; }
.ops-period-metric[data-metric="followers"] { --period-accent:var(--memphis-yellow); }
.ops-period-metric[data-metric="interactions"] { --period-accent:var(--memphis-pink); }
.ops-period-metric[data-metric="works"] { --period-accent:var(--memphis-mint); }
.ops-period-metric > span { font-size:12px; font-weight:750; }
.ops-period-metric strong { font-size:19px; font-weight:850; overflow-wrap:anywhere; }
.ops-period-metric small { grid-column:1/-1; color:var(--ops-muted); font-size:10px; }
@media(max-width:1060px) { .ops-hero { grid-template-columns:1fr; } }
@media(max-width:420px) { #app .ops-overview .ops-stats { grid-template-columns:repeat(2,minmax(0,1fr)); } }
.ops-overview-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.ops-overview-heading h2 { font-size:16px; margin:0; }
.ops-overview-heading > span { color:var(--ops-muted); font-size:12px; }
.ops-stats { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; }
.ops-panel { background:linear-gradient(145deg,#fff,#f7faff); border:1px solid var(--ops-border); border-radius:14px; padding:17px; min-width:0; }
.ops-stat-heading > span { font-weight:600; font-size:14px; }
.ops-stat-heading > small { font-size:11px; background:#eaf1fc; border-radius:5px; padding:3px 6px; }
.ops-stat-footer { align-items:flex-end; min-height:22px; }
.ops-stat-footer small { font-size:12px; }
small, .ops-controls p, header p, .ops-empty { color:var(--ops-muted); font-size:13px; }
.ops-columns { display:grid; grid-template-columns:minmax(0,1.6fr) minmax(0,1fr); gap:16px; }
.ops-panel header { display:flex; align-items:flex-start; justify-content:space-between; gap:8px; }
.ops-panel h2 { font-size:17px; margin:0; }
.ops-panel header p { margin:6px 0 0; }
.ops-platforms ul,.ops-ranking ul,.ops-tasks ul { list-style:none; padding:0; margin:10px 0 0; }
.ops-panel li { display:flex; min-height:37px; align-items:center; gap:10px; justify-content:space-between; padding:7px 0; border-bottom:1px solid var(--ops-border); }
.ops-panel li:last-child { border-bottom:0; }
.ops-platforms li > span { display:flex; align-items:center; gap:7px; flex:1; }
.ops-platforms img { width:19px; height:19px; }
.ops-platforms li > strong { min-width:36px; text-align:right; }
.ops-empty { display:grid; place-items:center; min-height:92px; text-align:center; padding:12px; }
.ops-work { display:flex; align-items:center; gap:10px; text-align:left; color:inherit; background:none; border:none; padding:0; font:inherit; }
.ops-work:hover strong { color:var(--ops-blue); text-decoration:underline; }
.ops-ranking li small,.ops-tasks li small { display:block; margin-top:3px; }
.ops-task-stats { display:flex; flex-wrap:wrap; gap:6px; margin:12px 0; }
.ops-task-stats button { border:1px solid var(--ops-border); background:white; color:inherit; padding:5px 7px; border-radius:6px; font-size:12px; }
.ops-task-stats button[aria-pressed="true"] { background:var(--memphis-yellow); border-color:var(--ink); box-shadow:1px 1px var(--ink); }
.ops-tasks ul { max-height:340px; overflow:auto; container-type:inline-size; }
.ops-tasks li { display:grid; grid-template-columns:62px minmax(0,1fr) fit-content(34%); gap:10px; padding:10px 0; }
.ops-tasks .publish-thumbnail { height:46px; border-radius:7px; }
.task-identity strong, .task-identity small span { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.task-identity strong { font-size:14px; line-height:1.45; }
.ops-tasks .task-identity small { display:flex; align-items:center; gap:5px; font-size:12px; margin-top:5px; }
.task-identity img { width:16px; height:16px; flex:none; border-radius:4px; }
.ops-tasks .ops-state { white-space:normal; text-align:center; text-wrap:balance; }
@container (max-width:355px) {
  .ops-tasks li { grid-template-columns:58px minmax(0,1fr); gap:5px 9px; }
  .ops-tasks .publish-thumbnail { grid-row:span 2; }
  .ops-tasks .ops-state { grid-column:2; justify-self:start; }
}
.ops-task-stats strong { margin-left:4px; color:var(--ops-blue); }
.ops-state { background:#e8effa; color:#254b7e; border-radius:6px; padding:4px 7px; font-size:12px; white-space:nowrap; }
.ops-state:is([data-state="failed"],[data-state="uncertain"],[data-state="review"],[data-state="ready"]) { background:#fff0d8; color:#865011; }
.ops-work :deep(.creator-cover) { width:58px; height:40px; flex:none; border-radius:5px; }
.ops-work-icon { width:34px; height:34px; object-fit:contain; }
.ops-collector-notice { margin:0; color:var(--ops-muted); font-size:13px; }
.ops-controls .ops-collect { background:var(--ops-blue); color:white; border-color:var(--ops-blue); }
.ops-error { color:#a52a32; }
@media(max-width:960px) { .ops-stats { grid-template-columns:repeat(2,minmax(0,1fr)); } .ops-columns { grid-template-columns:1fr; } }
@media(max-width:420px) { .ops-stats { grid-template-columns:1fr; } }
</style>
