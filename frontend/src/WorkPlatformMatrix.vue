<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import WorkCoverImage from './WorkCoverImage.vue'
import PublishThumbnail from './PublishThumbnail.vue'
import { platformIcons } from './platformIcons'

type Metric = { views: number | null; likes: number | null; comments: number | null; shares: number | null }
type Entry = {
  batchId: string; assetId: string; coverId?: string; coverUrl?: string; date: string; state: string; status: string; metricsId: string;
  work: { id: string; title: string; platform: string; account_label?: string }
}
const props = defineProps<{
  entries: Entry[]; platforms: { id: string; name: string }[];
  metrics: Record<string, Metric>; selectedPlatform: string
}>()
const PAGE_SIZE = 8
const limit = ref(PAGE_SIZE)
watch(() => props.selectedPlatform, () => { limit.value = PAGE_SIZE })
const platforms = computed(() => props.platforms.filter(item => !props.selectedPlatform || item.id === props.selectedPlatform))
const format = (value: number | null) => value === null ? '—' : value.toLocaleString('zh-CN')
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
function dateLabel(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '日期未知' :
    date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Asia/Shanghai' })
}

function reading(entry: Entry) {
  return entry.state === 'published' ? props.metrics[entry.metricsId] : undefined
}

const rows = computed(() => {
  const groups = new Map<string, Entry[]>()
  for (const entry of props.entries) {
    if (entry.state !== 'published') continue
    if (props.selectedPlatform && entry.work.platform !== props.selectedPlatform) continue
    const key = entry.batchId ? 'batch:' + entry.batchId : 'external:' + entry.work.id
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  return [...groups.entries()].map(([id, group]) => {
    const first = group[0]!
    const cells = platforms.value.map(platform => {
      const entries = group.filter(entry => entry.work.platform === platform.id)
      const views = entries.flatMap(entry => reading(entry)?.views ?? [])
      const statuses = [...new Set(entries.map(entry => entry.status))]
      return {
        platform: platform.id, views: views.length ? sum(views) : null,
        accounts: entries.length, measured: views.length,
        note: views.length ? (views.length < entries.length ? `${views.length}/${entries.length} 有数据` : '')
          : entries.length ? (entries.every(entry => entry.state === 'published') ? '待采集' : statuses.join('、')) : '',
      }
    })
    const values = cells.flatMap(cell => cell.views ?? [])
    const total = values.length ? sum(values) : null
    const measured = group.flatMap(entry => {
      const metric = reading(entry)
      return metric && metric.views !== null ? [metric] : []
    })
    // Use a common interaction definition, with the denominator limited to
    // works whose playback and all three interaction metrics are known.
    const complete = measured.filter(m => m.likes !== null && m.comments !== null && m.shares !== null)
    const completeViews = sum(complete.map(m => m.views!))
    const interactions = sum(complete.map(m => m.likes! + m.comments! + m.shares!))
    const rate = completeViews > 0 && complete.length === measured.length ? interactions / completeViews * 100 : null
    const isExternal = !first.batchId
    return {
      id, title: first.work.title || '未命名作品', assetId: first.assetId, coverId: first.coverId, coverUrl: first.coverUrl, date: first.date,
      isExternal, origin: first.work.platform, cells, total, rate,
      totalPartial: total !== null && cells.some(cell => cell.accounts > cell.measured),
    }
  }).sort((a, b) => b.date.localeCompare(a.date))
})
const visibleRows = computed(() => rows.value.slice(0, limit.value))
</script>

<template>
  <section class="ops-panel matrix-panel" aria-labelledby="work-platform-matrix-title">
    <header>
      <div>
        <h2 id="work-platform-matrix-title">作品各平台播放量</h2>
        <p>按发布批次对照累计播放量，条形长度表示本行已采集播放的占比</p>
      </div>
      <small class="matrix-count">{{ rows.length }} 组作品</small>
    </header>
    <p v-if="rows.length" class="matrix-swipe">左右滑动查看全部平台 →</p>
    <div v-if="rows.length" class="matrix-scroll" role="region" tabindex="0" aria-label="各平台作品播放对比表，可横向滚动">
      <table class="matrix-table">
        <thead>
          <tr>
            <th class="matrix-title-col" scope="col">作品 / 日期</th>
            <th v-for="platform in platforms" :key="platform.id" scope="col">
              <span class="matrix-platform">
                <img v-if="platformIcons[platform.id]" :src="platformIcons[platform.id]" alt="">
                {{ platform.name }}
              </span>
            </th>
            <th scope="col" class="matrix-total">合计</th>
            <th scope="col" class="matrix-rate" title="（点赞 ＋ 评论 ＋ 转发）÷ 播放量">互动率</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in visibleRows" :key="row.id">
            <th scope="row" class="matrix-title-col">
              <div class="matrix-identity">
                <WorkCoverImage :url="row.coverUrl">
                <PublishThumbnail v-if="row.assetId" :asset-id="row.assetId" :cover-id="row.coverId" />
                <span v-else class="matrix-platform-tile">
                  <img v-if="platformIcons[row.origin]" :src="platformIcons[row.origin]" alt="">
                </span>
                </WorkCoverImage>
                <div class="matrix-title-text">
                  <strong :title="row.title">{{ row.title }}</strong>
                  <small>{{ row.isExternal ? '官网作品' : '发布批次' }} · {{ dateLabel(row.date) }}</small>
                </div>
              </div>
            </th>
            <td v-for="cell in row.cells" :key="cell.platform"
              :title="cell.note || (cell.accounts ? '已采集播放量' : '此平台无发布记录')">
              <span class="matrix-value" :class="{ 'is-unknown': cell.views === null }">{{ format(cell.views) }}</span>
              <span class="matrix-track" aria-hidden="true">
                <span v-if="cell.views !== null && row.total && row.total > 0"
                  :style="{ width: (cell.views / row.total * 100) + '%' }"></span>
              </span>
              <small v-if="cell.note" class="matrix-note">{{ cell.note }}</small>
            </td>
            <td class="matrix-total">
              <strong>{{ format(row.total) }}</strong>
              <small v-if="row.totalPartial" class="matrix-note">部分已采集</small>
            </td>
            <td class="matrix-rate">{{ row.rate === null ? '—' : row.rate.toFixed(1) + '%' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="matrix-empty">当前范围暂无作品。发布视频或同步官网作品后会显示在这里。</p>
    <footer v-if="rows.length" class="matrix-footer">
      <p>互动率 =（赞 + 评论 + 转发）÷ 播放；缺少统计时显示「—」。官网同步且尚未关联批次的作品独立成行。</p>
      <button v-if="visibleRows.length < rows.length" type="button" @click="limit += PAGE_SIZE">查看更多（{{ visibleRows.length }}/{{ rows.length }}）</button>
      <button v-else-if="rows.length > PAGE_SIZE" type="button" @click="limit = PAGE_SIZE">收起</button>
    </footer>
  </section>
</template>

<style scoped>
.matrix-panel { min-width:0; }
.matrix-panel > header { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; }
.matrix-panel > header h2 { font-size:17px; margin:0; font-weight:800; }
.matrix-panel > header p { font-size:12px; line-height:1.5; margin:6px 0 0; color:var(--ops-muted); }
.matrix-count { flex:none; color:var(--ops-muted); font-size:12px; margin-top:3px; }
.matrix-scroll { margin-top:14px; overflow-x:auto; border:1px solid var(--ops-border); border-radius:7px; scrollbar-width:thin; }
.matrix-table { width:100%; min-width:max(100%, 650px); table-layout:fixed; border-collapse:separate; border-spacing:0; font-size:13px; font-variant-numeric:tabular-nums; }
.matrix-table :is(th,td) { text-align:right; vertical-align:middle; padding:10px 9px; border-bottom:1px solid var(--ops-border); color:var(--ops-text); }
.matrix-table thead th { position:sticky; top:0; background:#f4ecd9; font-size:11px; font-weight:700; white-space:nowrap; }
.matrix-table tbody tr:last-child > * { border-bottom:0; }
.matrix-table tbody td { background:var(--paper,#fffefa); }
.matrix-title-col { position:sticky; left:0; z-index:1; width:230px; text-align:left!important; background:var(--paper,#fffefa); box-shadow:1px 0 0 var(--ops-border); }
.matrix-table thead .matrix-title-col { z-index:2; }
.matrix-table thead th:not(.matrix-title-col) { min-width:78px; }
.matrix-platform { display:flex; gap:5px; align-items:center; justify-content:flex-end; }
.matrix-platform img { width:16px; height:16px; flex:none; border-radius:4px; }
.matrix-identity { display:flex; gap:8px; min-width:0; align-items:center; }
.matrix-identity :deep(.publish-thumbnail), .matrix-platform-tile { width:52px; height:38px; flex:0 0 52px; border-radius:5px; overflow:hidden; }
.matrix-identity :deep(.creator-cover) { width:52px; height:38px; flex:0 0 52px; border-radius:5px; }
.matrix-platform-tile { display:grid; place-items:center; background:#f4ecd9; border:1px solid var(--ops-border); }
.matrix-platform-tile img { width:22px; height:22px; border-radius:5px; }
.matrix-title-text { min-width:0; }
.matrix-title-text strong { display:block; line-height:1.35; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:750; }
.matrix-title-text small { display:block; color:var(--ops-muted); font-size:11px; font-weight:400; margin-top:4px; white-space:nowrap; }
.matrix-value { display:block; font-weight:600; white-space:nowrap; }
.matrix-value.is-unknown { color:var(--ops-muted); font-weight:400; }
.matrix-track { display:block; height:4px; background:#ebe4d8; border-radius:3px; overflow:hidden; margin-top:6px; }
.matrix-track > span { display:block; height:100%; border-radius:3px; background:var(--ops-blue); }
.matrix-table tbody tr:hover td,.matrix-table tbody tr:hover .matrix-title-col { background:#fff3cf; }
.matrix-total { width:92px; font-weight:750; }
.matrix-rate { width:84px; }
.matrix-note { display:block; color:var(--ops-muted); font-size:10px; font-weight:400; margin-top:4px; line-height:1.25; overflow-wrap:anywhere; }
.matrix-footer { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-top:12px; }
.matrix-footer p { font-size:12px; color:var(--ops-muted); line-height:1.55; }
.matrix-footer button { min-height:34px; padding:5px 10px; border:1px solid var(--ink); border-radius:6px; color:var(--ink); background:var(--paper); font-size:12px; }
.matrix-swipe { display:none; }
.matrix-empty { text-align:center; padding:30px 10px; color:var(--ops-muted); font-size:13px; }
.matrix-table:has(thead th:nth-child(8)) { min-width:1040px; }
@media(max-width:650px) {
  .matrix-swipe { display:block; font-size:11px; color:var(--ops-muted); margin:10px 0 0; }
  .matrix-title-col { width:158px; }
  .matrix-identity :deep(.creator-cover) { width:35px; height:32px; flex-basis:35px; }
  .matrix-identity { gap:6px; }
  .matrix-identity :deep(.publish-thumbnail),.matrix-platform-tile { width:35px; height:32px; flex-basis:35px; }
  .matrix-table :is(th,td) { padding:9px 7px; }
  .matrix-title-text strong { white-space:normal; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
  .matrix-count { font-size:11px; }
}
</style>
