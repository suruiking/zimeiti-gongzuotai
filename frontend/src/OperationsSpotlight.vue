<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import WorkCoverImage from './WorkCoverImage.vue'
import PublishThumbnail from './PublishThumbnail.vue'
import { platformIcons } from './platformIcons'

type Metric = { observed_at: string; views: number | null; likes: number | null; comments: number | null; shares: number | null }
type Entry = {
  batchId: string; assetId: string; coverUrl?: string; coverId?: string; date: string; publishedAt?: string; scheduledAt?: string; confirmedSchedule?: string;
  state: string; status: string; metricsId: string;
  work: { id: string; account_id?: string; title: string; platform: string }
}
const props = defineProps<{
  accounts: { id: string; checked_at: string }[]; collecting: boolean;
  entries: Entry[]; metrics: Record<string, Metric>; platforms: { id: string; name: string }[];
}>()
defineEmits<{ records: []; details: [id: string] }>()
const selection = ref('')
watch(() => props.collecting, active => { if (active) selection.value = '' })
const format = (value: number | null) => value === null ? '—' : value.toLocaleString('zh-CN')
const sum = (values: number[]) => values.reduce((total, n) => total + n, 0)
const dateText = (value: string) => {
  if (!value || Number.isNaN(Date.parse(value))) return '时间未知'
  const date = new Date(value)
  const year = new Intl.DateTimeFormat('zh-CN',{year:'numeric',timeZone:'Asia/Shanghai'})
  return date.toLocaleString('zh-CN',{year:year.format(date) === year.format(new Date()) ? undefined : 'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Shanghai'})
}
const name = (id: string) => props.platforms.find(p => p.id === id)?.name ?? id
const chipStates = {
  failed: { tone:'alert', label:'需处理', priority:7 },
  uncertain: { tone:'alert', label:'待核实', priority:7 },
  retry_check: { tone:'waiting', label:'重试前核对', priority:5 },
  retry_confirm: { tone:'manual', label:'待确认重试', priority:6 },
  ready: { tone:'manual', label:'待你点发布', priority:6 },
  cover_pending: { tone:'manual', label:'封面待确认', priority:6 },
  waiting_login: { tone:'manual', label:'等待登录', priority:6 },
  copy_changed: { tone:'manual', label:'待重新同步', priority:6 },
  syncing: { tone:'waiting', label:'同步中', priority:5 },
  submitting: { tone:'waiting', label:'提交中', priority:5 },
  queued: { tone:'waiting', label:'等待提交', priority:4 },
  scheduled: { tone:'waiting', label:'等待提交', priority:4 },
  review: { tone:'waiting', label:'审核中', priority:4 },
  submitted: { tone:'waiting', label:'已提交', priority:4 },
  cancelled: { tone:'waiting', label:'已取消', priority:2 },
  deleted: { tone:'waiting', label:'平台已删除', priority:2 },
  published: { tone:'done', label:'已发布', priority:0 },
} as const

function chipState(row: Entry, now: number) {
  if (row.state === 'submitted' && row.confirmedSchedule) {
    const at = Date.parse(row.confirmedSchedule)
    if (Number.isFinite(at)) return at > now
      ? { tone:'scheduled', label:'已定时', priority:3 }
      : chipStates.uncertain
  }
  return chipStates[row.state as keyof typeof chipStates] ??
    { tone:'waiting', label: row.status || '待同步', priority:4 }
}

const groups = computed(() => {
  const now = Date.now()
  const lastCheck = new Map(props.accounts.map(a => [a.id, Date.parse(a.checked_at)]))
  const map = new Map<string, Entry[]>()
  for (const entry of props.entries) {
    const key = entry.batchId ? 'batch:' + entry.batchId : 'external:' + entry.work.id
    const rows = map.get(key)
    if (rows) rows.push(entry)
    else map.set(key,[entry])
  }
  const result = [...map.entries()].map(([id, rows]) => {
    const first = rows[0]!
    const published = rows.filter(row => row.state === 'published')
    const notDone = rows.filter(row => !['published','cancelled','deleted'].includes(row.state))
    const publishedAt = published.map(row => row.publishedAt || '').filter(Boolean).sort().at(-1) ?? ''
    const date = publishedAt || first.date
    const pending = notDone.length
    const tone = rows.some(row => chipState(row, now).tone === 'alert') ? 'warn' :
      pending ? 'pending' : published.length === rows.length ? 'done' : 'pending'
    const status = rows.every(row => row.state === 'deleted') ? '平台已删除' : tone === 'warn' ? '需要核对' : pending ? '部分已发布' : published.length === rows.length ? '已发布' : '发布任务'
    const readings = published.flatMap(row => props.metrics[row.metricsId] ?? [])
    const observed = readings.map(m => m.observed_at).filter(Boolean).sort().at(-1)
    const stale = published.filter(row => {
      const snapshot = props.metrics[row.metricsId]
      return snapshot && Date.parse(snapshot.observed_at) < (lastCheck.get(row.work.account_id || '') ?? 0)
    }).length
    const withViews = readings.filter(metric => metric.views !== null)
    const total = withViews.length ? sum(withViews.map(metric => metric.views!)) : null
    const interactions = readings.filter(metric => metric.likes !== null && metric.comments !== null && metric.shares !== null)
    const interactionTotal = interactions.length ? sum(interactions.map(m => m.likes!+m.comments!+m.shares!)) : null
    const comparable = interactions.filter(m => m.views !== null)
    const comparableViews = sum(comparable.map(m => m.views!))
    const comparableInteractions = sum(comparable.map(m => m.likes!+m.comments!+m.shares!))
    const rate = comparableViews > 0 ? comparableInteractions / comparableViews * 100 : null
    const chips = [...new Set(rows.map(row => row.work.platform))].map(platform => {
      const platformRows = rows.filter(row => row.work.platform === platform)
      const counts = platformRows.flatMap(row => row.state === 'published' ? props.metrics[row.metricsId]?.views ?? [] : [])
      // Keep an outstanding issue visible even if another account on the same platform has published.
      const states = platformRows.map(row => chipState(row, now))
      const state = states.reduce((first, next) => next.priority > first.priority ? next : first)
      const hint = [...new Set(platformRows.map(row => row.status))].join('、')
      return { id:platform, label:name(platform), status:state.label, tone:state.tone,
        views:counts.length ? format(sum(counts)) : '', hint }
    })
    return {
      id, rows, first, published:published.length, pending, observed, stale, publishedAt, date, status, tone,
      timeLabel: publishedAt ? '发布 ' + dateText(publishedAt) :
        first.batchId ? '创建 ' + dateText(first.date) : '发布时间待核对',
      total, interactionTotal, rate, measured:withViews.length, interacted:interactions.length,
      compared:comparable.length, chips,
    }
  })
  return result.filter(group => group.published > 0)
    .sort((a,b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)).slice(0,6)
})
const current = computed(() => groups.value.find(group => group.id === selection.value) ?? groups.value[0])
const missingCover = ref('')
</script>

<template>
  <section class="ops-panel spotlight-card" aria-labelledby="spotlight-heading">
    <header class="spotlight-heading">
      <h2 id="spotlight-heading">作品监控</h2>
      <button v-if="current?.first.batchId" class="spotlight-action" type="button" @click="$emit('records')">发布记录 ›</button>
      <button v-else-if="current" class="spotlight-action" type="button" @click="$emit('details', current.first.work.id)">作品详情 ›</button>
    </header>
    <template v-if="current">
      <div class="spotlight-tabs" role="group" aria-label="近期与计划作品">
        <button v-for="group in groups" :key="group.id" type="button" :aria-pressed="current.id === group.id"
          :title="group.first.work.title + ' · ' + group.timeLabel" @click="selection = group.id">
          <i :data-tone="group.tone"></i>{{ !group.first.batchId && !group.publishedAt ? '采集 ' : '' }}{{ dateText(group.date) }}
        </button>
      </div>
      <div class="spotlight-content">
        <div class="spotlight-cover">
          <img v-if="current.first.coverId && missingCover !== current.first.coverId"
            :src="'/api/covers/' + current.first.coverId" alt="视频封面" @error="missingCover = current.first.coverId">
          <WorkCoverImage v-else :url="current.first.coverUrl" :large="true">
          <PublishThumbnail v-if="current.first.assetId" :key="current.first.assetId" :asset-id="current.first.assetId"/>
          <div v-else class="spotlight-cover-fallback">
            <img v-if="platformIcons[current.first.work.platform]" :src="platformIcons[current.first.work.platform]" alt="">
            <strong>{{ current.first.work.title || '未命名作品' }}</strong>
            <small>官网作品</small>
          </div>
          </WorkCoverImage>
        </div>
        <div class="spotlight-info">
          <div class="spotlight-state"><i :data-tone="current.tone"></i>{{ current.status }} <span>{{ current.published }}/{{ current.rows.length }} 项已发布</span></div>
          <h3 :title="current.first.work.title">{{ current.first.work.title || '未命名作品' }}</h3>
          <p class="spotlight-time">{{ current.timeLabel }}
            <template v-if="current.observed"> · 最近快照 {{ dateText(current.observed) }}</template>
            <template v-if="current.stale"> · {{ current.stale }} 项沿用历史数据</template>
          </p>
          <div class="spotlight-platforms">
            <span v-for="chip in current.chips" :key="chip.id" :data-state-tone="chip.tone" :title="chip.label + ' · ' + chip.hint">
              <img v-if="platformIcons[chip.id]" :src="platformIcons[chip.id]" alt="">
              <span>{{ chip.label }}</span><b>{{ chip.status }}</b>
              <span v-if="chip.views" class="spotlight-chip-views">{{ chip.views }} 播放</span>
            </span>
          </div>
          <div class="spotlight-metrics">
            <div><small>累计播放</small><strong>{{ format(current.total) }}</strong><span>{{ current.measured }}/{{ current.published }} 已采集</span></div>
            <div><small>累计互动</small><strong>{{ format(current.interactionTotal) }}</strong><span>赞 + 评论 + 转发</span></div>
            <div><small>互动率</small><strong>{{ current.rate === null ? '—' : current.rate.toFixed(1)+'%' }}</strong><span>{{ current.compared }} 项可比较</span></div>
          </div>
        </div>
      </div>
    </template>
    <p v-else class="spotlight-empty">{{ collecting ? '正在读取平台作品…' : '当前范围暂无作品，可切换平台或查看历史数据。' }}</p>
  </section>
</template>

<style scoped>
.spotlight-card { min-width:0; display:grid; align-content:start; gap:12px; }
.spotlight-heading { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.spotlight-heading h2 { font-size:18px; margin:0; }
.spotlight-tabs { display:flex; gap:6px; overflow-x:auto; scrollbar-width:thin; padding:2px 3px 5px; }
.spotlight-tabs button { display:flex; align-items:center; gap:5px; flex:none; padding:5px 7px; color:var(--ink); background:var(--paper); border:1px solid #c8beb1; border-radius:6px; font-size:11px; white-space:nowrap; }
.spotlight-tabs button[aria-pressed="true"] { background:var(--memphis-yellow); border-color:var(--ink); box-shadow:1px 1px 0 var(--ink); font-weight:750; }
.spotlight-tabs i,.spotlight-state i { width:7px; height:7px; border-radius:50%; background:#ad9fa0; flex:none; }
.spotlight-tabs i[data-tone="done"],.spotlight-state i[data-tone="done"] { background:#1e875e; }
.spotlight-tabs i[data-tone="warn"],.spotlight-state i[data-tone="warn"] { background:#bc4054; }
.spotlight-tabs i[data-tone="scheduled"],.spotlight-state i[data-tone="scheduled"] { background:#353cc9; }
.spotlight-content { display:grid; grid-template-columns:minmax(104px,0.64fr) minmax(0,1.36fr); gap:15px; align-items:stretch; }
.spotlight-cover { min-width:0; min-height:165px; display:grid; place-items:center; overflow:hidden; background:#ede5d2; border:var(--memphis-edge); border-radius:8px; }
.spotlight-cover > img { display:block; width:100%; height:100%; max-height:230px; object-fit:contain; }
.spotlight-cover :deep(.publish-thumbnail) { display:block; width:100%; height:100%; min-height:165px; flex-basis:auto; border:0; border-radius:0; }
.spotlight-cover :deep(.publish-thumbnail video) { object-fit:contain; }
.spotlight-cover-fallback { width:100%; min-height:165px; height:100%; padding:13px 12px; display:grid; align-content:center; gap:10px; background:var(--memphis-blue); background-image:radial-gradient(#9bafe6 0.8px,transparent 0.8px); background-size:14px 14px; }
.spotlight-cover-fallback img { width:29px; height:29px; border-radius:7px; }
.spotlight-cover-fallback strong { font-size:clamp(14px,1.3vw,20px); line-height:1.35; display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; }
.spotlight-cover-fallback small { color:#504a68; font-size:11px; }
.spotlight-info { display:grid; gap:8px; min-width:0; align-content:start; }
.spotlight-state { display:flex; align-items:center; gap:5px; flex-wrap:wrap; color:var(--ops-blue); font-weight:750; font-size:12px; }
.spotlight-state > span { color:var(--ops-muted); font-size:11px; font-weight:400; margin-left:auto; }
.spotlight-info h3 { margin:0; font-size:21px; line-height:1.3; overflow-wrap:anywhere; }
.spotlight-time { margin:0; font-size:12px; color:var(--ops-muted); }
.spotlight-platforms { display:flex; align-items:center; flex-wrap:wrap; gap:5px; }
.spotlight-platforms > span { display:flex; align-items:center; gap:4px; padding:4px 5px; border-radius:5px; background:#f3ead9; font-size:10px; }
.spotlight-platforms img { width:15px; height:15px; border-radius:3px; }
.spotlight-platforms b { font-weight:750; }
.spotlight-platforms > span[data-state-tone="waiting"] { color:#4e4757; background:#efeae2; }
.spotlight-platforms > span[data-state-tone="scheduled"] { color:#224c95; background:#e3ecff; }
.spotlight-platforms > span[data-state-tone="manual"] { color:#803e08; background:#ffead0; }
.spotlight-platforms > span[data-state-tone="done"] { color:#165a43; background:#def3e7; }
.spotlight-platforms > span[data-state-tone="alert"] { color:#8c253d; background:#ffe0e5; }
.spotlight-chip-views { padding-inline-start:4px; border-inline-start:1px solid currentColor; }
.spotlight-metrics { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; border-top:1px solid var(--ops-border); padding-top:11px; margin-top:2px; }
.spotlight-metrics > div { display:grid; gap:4px; align-content:start; min-width:0; }
.spotlight-metrics small,.spotlight-metrics span { font-size:11px; color:var(--ops-muted); line-height:1.35; }
.spotlight-metrics strong { color:var(--ink); font:850 clamp(20px,2.1vw,30px)/1.1 Arial,"Microsoft YaHei UI",sans-serif; overflow-wrap:anywhere; }
.spotlight-empty { min-height:160px; display:grid; place-items:center; color:var(--ops-muted); font-size:13px; }
@media(max-width:440px) {
  .spotlight-content { grid-template-columns:1fr; }
  .spotlight-cover { min-height:132px; max-height:155px; }
  .spotlight-cover-fallback { min-height:132px; }
  .spotlight-cover-fallback strong { font-size:18px; }
  .spotlight-metrics strong { font-size:26px; }
}
</style>
