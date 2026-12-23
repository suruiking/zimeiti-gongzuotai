<script setup lang="ts">
import { computed } from 'vue'
import type { FollowerCard } from './FollowerOverview.vue'

const props = defineProps<{ cards: FollowerCard[]; platforms: {id:string; name:string}[] }>()
const colors: Record<string,string> = {
  douyin:'#282337', wechat:'#d87b24', xiaohongshu:'#dc3563', bilibili:'#027da5',
  youtube:'#bc243c', x:'#69737e', instagram:'#a346a7',
}
const format = (value: number|null) => value === null ? '—' : value.toLocaleString('zh-CN')
const areas = computed(() => props.platforms.map(p => {
  const data = props.cards.find(item => item.platform === p.id)
  return { ...p, total:data?.total ?? null, color:colors[p.id] ?? '#353cc9' }
}).sort((a,b) => (b.total ?? -1) - (a.total ?? -1)))
const observed = computed(() => areas.value.filter(item => item.total !== null))
const total = computed(() => observed.value.length ? observed.value.reduce((sum,item) => sum + item.total!,0) : null)
const accounts = computed(() => props.cards.reduce((sum,card) => sum + card.accounts,0))
const segments = computed(() => observed.value.filter(item => (item.total ?? 0)>0))
const percent = (value: number) => total.value ? value / total.value * 100 : 0
const changes = computed(() => ([['今日','today'],['近 7 天','week'],['近 30 天','month']] as const).map(([label,key]) => {
  const values = props.cards.flatMap(card => {
    const point = card[key]
    return point && point.value !== null ? [point] : []
  })
  return {
    label, value: values.length ? values.reduce((sum,item) => sum + item.value!,0) : null,
    coverage: values.reduce((sum,item) => sum + item.accounts,0),
  }
}))
</script>

<template>
  <section class="ops-panel fan-summary" aria-labelledby="fan-summary-title">
    <header>
      <h2 id="fan-summary-title">全平台粉丝总览</h2>
      <small>{{ observed.length }}/{{ platforms.length }} 个平台已采集</small>
    </header>
    <div class="fan-main">
      <strong>{{ format(total) }}</strong>
      <span>粉丝及订阅合计</span>
    </div>
    <div class="fan-changes">
      <div v-for="item in changes" :key="item.label">
        <span>{{ item.label }}净增</span>
        <b :class="{positive:(item.value ?? 0)>0,negative:(item.value ?? 0)<0}">
          {{ item.value != null && item.value > 0 ? '+' : '' }}{{ format(item.value) }}
        </b>
        <small>{{ item.coverage }}/{{ accounts }} 可比账号</small>
      </div>
    </div>
    <div v-if="segments.length" class="fan-bar" aria-label="按平台分布的已采集粉丝占比">
      <span v-for="item in segments" :key="item.id" :style="{ flexGrow: item.total!, backgroundColor:item.color }"
        :title="item.name + ' ' + format(item.total) + ' · ' + percent(item.total!).toFixed(1) + '%'"></span>
    </div>
    <p v-else class="fan-empty">{{ total === null ? '采集后显示平台分布' : '当前合计为 0，暂无占比分布' }}</p>
    <ul class="fan-legend" aria-label="粉丝平台分布">
      <li v-for="item in areas" :key="item.id">
        <i :style="{backgroundColor:item.total === null ? '#beb5a9' : item.color}"></i>
        <span>{{ item.name }}</span><strong>{{ format(item.total) }}</strong>
        <small>{{ item.total === null ? '无数据' : total ? percent(item.total).toFixed(1)+'%' : '' }}</small>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.fan-summary { display:grid; align-content:start; gap:13px; min-width:0; }
.fan-summary header { display:flex; align-items:center; flex-wrap:wrap; justify-content:space-between; gap:6px; }
.fan-summary h2 { font-size:18px; margin:0; }
.fan-summary header small,.fan-main span,.fan-changes small,.fan-legend small,.fan-empty { font-size:11px; color:var(--ops-muted); }
.fan-main { display:flex; flex-wrap:wrap; align-items:baseline; gap:8px; }
.fan-main strong { font:900 clamp(32px,4vw,58px)/1 Arial,"Microsoft YaHei UI",sans-serif; letter-spacing:-.065em; color:var(--ink); overflow-wrap:anywhere; }
.fan-changes { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; }
.fan-changes > div { display:grid; align-content:start; gap:3px; min-width:0; padding:6px 7px; border-radius:6px; background:#f3ead9; }
.fan-changes span { font-size:11px; }
.fan-changes b { font-size:15px; font-weight:800; overflow-wrap:anywhere; }
.fan-changes .positive { color:#206c4e; }.fan-changes .negative { color:#a33343; }
.fan-bar { display:flex; gap:2px; height:13px; border-radius:6px; overflow:hidden; background:#f3ead9; }
.fan-bar span { flex-basis:0; min-width:3px; }
.fan-legend { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:7px 9px; list-style:none; padding:0; margin:0; }
.fan-legend li { display:flex; align-items:center; gap:4px; min-width:0; font-size:11px; flex-wrap:wrap; line-height:1.35; }
.fan-legend i { width:7px; height:7px; border-radius:2px; flex:none; }
.fan-legend strong { font-weight:750; }
@media(max-width:440px) { .fan-summary { gap:10px; } }
</style>
