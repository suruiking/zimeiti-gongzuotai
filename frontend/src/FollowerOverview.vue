<script setup lang="ts">
import { computed } from 'vue'
import { platformIcons } from './platformIcons'

export type FollowerCard = {
  platform: string; accounts: number; measured: number; total: number | null;
  as_of: string; observed_at: string; status: string;
  today: { value: number | null; accounts: number };
  week: { value: number | null; accounts: number };
  month?: { value: number | null; accounts: number };
  history: { day: string; total: number }[];
}

const props = defineProps<{
  cards: FollowerCard[]; platforms: { id: string; name: string }[]; error: string;
}>()
const palette: Record<string, string> = {
  bilibili: '#007fa5', douyin: '#282337', xiaohongshu: '#db3562',
  wechat: '#ad5d13', youtube: '#cc2633', x: '#282337', instagram: '#ad2378',
}
const display = computed(() => props.platforms.map(platform => ({
  ...platform, color: palette[platform.id] ?? '#353cc9',
  card: props.cards.find(card => card.platform === platform.id),
})))
const count = (value: number | null | undefined) => value == null ? '—' : value.toLocaleString('zh-CN')
const signed = (value: number | null | undefined) => value == null ? '—' : (value > 0 ? '+' : '') + count(value)
const date = (day: string) => day ? day.slice(5).replace('-', '/') : ''

function chart(history: FollowerCard['history']) {
  if (!history.length) return { points: [], segments: [] }
  const ordered = [...history].sort((a,b) => a.day.localeCompare(b.day))
  const high = Math.max(...ordered.map(point => point.total))
  const low = Math.min(...ordered.map(point => point.total))
  const min = Date.parse(ordered[0]!.day)
  const max = Date.parse(ordered.at(-1)!.day)
  const range = Math.max(1, high-low)
  const span = Math.max(86400000, max-min)
  const points = ordered.map(point => ({
    x: ordered.length === 1 ? 116 : 4 + (Date.parse(point.day)-min) / span * 112,
    y: high === low ? 22 : 38 - ((point.total-low)/range)*32,
    day: point.day, total: point.total,
  }))
  const segments: string[] = []
  let current: string[] = []
  points.forEach((p,index) => {
    const previous = points[index-1]
    if (previous && Date.parse(p.day)-Date.parse(previous.day)>86400000) {
      if (current.length > 1) segments.push(current.join(' '))
      current = []
    }
    current.push(p.x + ',' + p.y)
  })
  if (current.length > 1) segments.push(current.join(' '))
  return { points, segments }
}
const visuals = computed(() => display.value.map(item => ({...item, trend: chart(item.card?.history ?? [])})))
function unit(platform: string) {
  return platform === 'youtube' ? '订阅' : platform === 'wechat' ? '关注者' : '粉丝'
}
function statusText(card?: FollowerCard) {
  if (!card) return '粉丝采集待接入'
  if (card.status === 'account') return '账号需核对'
  if (card.status === 'unbound') return '待登记账号'
  if (card.status === 'unavailable') return '暂未读到粉丝数'
  if (!card.measured) return '等待首次采集'
  return ''
}
</script>

<template>
  <section class="follower-section" aria-labelledby="follower-title">
    <header class="follower-heading">
      <h2 id="follower-title">各平台粉丝数</h2>
      <p>各账号粉丝累计值 · 北京时间 · 趋势最多近 30 天</p>
    </header>
    <p v-if="error" class="follower-error" role="alert">{{ error }}</p>
    <div class="follower-grid">
      <article v-for="item in visuals" :key="item.id" class="follower-card" :style="{ '--fan-accent': item.color }">
        <div class="follower-card-heading">
          <div><img v-if="platformIcons[item.id]" :src="platformIcons[item.id]" alt="">{{ item.name }}</div>
          <small>{{ unit(item.id) }}</small>
        </div>
        <strong class="follower-total" :class="{ missing: item.card?.total == null }">{{ count(item.card?.total) }}</strong>
        <div class="follower-changes">
          <div v-for="metric in [{ label:'今日', value:item.card?.today.value, covered:item.card?.today.accounts },
                                  { label:'7 天', value:item.card?.week.value, covered:item.card?.week.accounts }]"
            :key="metric.label" :title="metric.value == null ? '缺少对应日期的快照' : '有可比数据的账号数：' + metric.covered">
            <span>{{ metric.label }}</span>
            <b :class="{ positive:(metric.value ?? 0)>0, negative:(metric.value ?? 0)<0, absent:metric.value==null }">{{ signed(metric.value) }}</b>
            <small v-if="metric.covered && item.card && metric.covered < item.card.accounts">{{ metric.covered }}/{{ item.card.accounts }}</small>
          </div>
        </div>
        <div class="follower-trend">
          <svg v-if="item.trend.points.length" viewBox="0 0 120 44" role="img"
            :aria-label="item.name + ' 粉丝历史趋势，共 ' + item.trend.points.length + ' 个数据点'">
            <path d="M4 39H116" stroke="#d8cec1" stroke-width="0.8" fill="none"/>
            <polyline v-for="(line,i) in item.trend.segments" :key="i" :points="line"
              fill="none" stroke="var(--fan-accent)" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round" />
            <circle v-for="point in item.trend.points" :key="point.day" :cx="point.x" :cy="point.y" r="1.5" fill="var(--fan-accent)">
              <title>{{ point.day }} · {{ count(point.total) }} {{ unit(item.id) }}</title>
            </circle>
          </svg>
          <span v-else>{{ statusText(item.card) || '趋势待积累' }}</span>
        </div>
        <div class="follower-foot">
          <span v-if="item.card?.measured">{{ item.card.measured }}/{{ item.card.accounts }} 账号</span>
          <span v-if="item.card?.as_of">数据 {{ date(item.card.as_of) }}</span>
          <span v-if="item.card?.measured && statusText(item.card)" class="follower-warning">{{ statusText(item.card) }} · 保留上次数据</span>
        </div>
      </article>
    </div>
    <p class="follower-caption">净增按今日累计数与对应历史日期比较；缺少记录显示「—」。同一平台多账号按有数据的账号汇总。</p>
  </section>
</template>

<style scoped>
.follower-section { display:grid; gap:11px; min-width:0; color:var(--ops-text); }
.follower-heading { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:8px; }
.follower-heading h2 { font-size:16px; margin:0; font-weight:800; }
.follower-heading p,.follower-caption { color:var(--ops-muted); font-size:12px; margin:0; line-height:1.5; }
.follower-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(145px,1fr)); gap:10px; }
.follower-card { border:var(--memphis-edge,1px solid var(--ops-border)); border-radius:10px; background:var(--paper,#fff); box-shadow:2px 2px 0 var(--memphis-ink,#d5dce6); padding:12px 11px 9px; min-width:0; display:grid; align-content:start; gap:8px; }
.follower-card-heading { display:flex; align-items:center; justify-content:space-between; gap:4px; flex-wrap:wrap; }
.follower-card-heading > div { font-size:12px; font-weight:750; display:flex; align-items:center; gap:5px; }
.follower-card-heading img { width:20px; height:20px; border-radius:5px; flex:none; }
.follower-card-heading small { font-size:10px; color:var(--ops-muted); }
.follower-total { color:var(--ink); font:850 clamp(24px,2.1vw,34px)/1.1 Arial,"Microsoft YaHei UI",sans-serif; letter-spacing:-.035em; overflow-wrap:anywhere; }
.follower-total.missing { color:#766e7d; }
.follower-changes { display:grid; justify-items:start; gap:4px; font-size:11px; }
.follower-changes > div { display:flex; gap:5px; align-items:baseline; background:#f4ecdc; border-radius:15px; padding:3px 7px; min-width:70px; }
.follower-changes b { font-weight:800; color:var(--ink); }
.follower-changes .positive { color:#187348; }
.follower-changes .negative { color:#a13240; }
.follower-changes .absent { color:var(--ops-muted); font-weight:400; }
.follower-changes small { color:var(--ops-muted); font-size:10px; }
.follower-trend { height:46px; display:flex; align-items:center; justify-content:center; }
.follower-trend svg { width:100%; height:46px; }
.follower-trend > span { font-size:11px; color:var(--ops-muted); text-align:center; }
.follower-foot { display:flex; flex-wrap:wrap; align-items:center; gap:3px 8px; font-size:10px; color:var(--ops-muted); min-height:14px; }
.follower-warning { color:#925210; }
.follower-error { color:#a52a32; font-size:12px; }
@media(max-width:420px) { .follower-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>

