<script setup lang="ts">
import { ref } from 'vue'

const groups = [
  { label: '内容', items: [
    { id: 'records', path: 'M22 2 9.6 14.4M22 2 14.5 22l-4.9-7.6L2 9.5 22 2Z' },
    { id: 'data', path: 'M3 3v17a1 1 0 0 0 1 1h17M8 16v-4m5 4V7m5 9v-6' },
  ] },
  { label: '获客与接待', items: [
    { id: 'leads', path: 'M11 19H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4M7 8h8M7 12h4m10 9-3.5-3.5m1.5-2A3.5 3.5 0 1 1 12 15.5a3.5 3.5 0 0 1 7 0Z' },
    { id: 'lead-center', path: 'M3 7h6l2 2h10a1 1 0 0 1 1 1v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a1 1 0 0 1 1-1Zm4 7h10' },
    { id: 'inbox', path: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-9l-5 4v-4H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm3 5h10M7 12h6' },
    { id: 'customer-service', path: 'M3 14v-2a9 9 0 0 1 18 0v2M5 12h1a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2Zm13 0h1a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-1a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1Zm1 6v1a2 2 0 0 1-2 2h-5' },
  ] },
  { label: '设置', items: [
    { id: 'accounts', path: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm6 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 16a3 3 0 0 1 6 0m3-6h3m-3 4h3' },
    { id: 'ai-settings', path: 'M12 3c.6 4.8 2.2 6.4 7 7-4.8.6-6.4 2.2-7 7-.6-4.8-2.2-6.4-7-7 4.8-.6 6.4-2.2 7-7Zm7 12v6m-3-3h6M5 14v5m-2.5-2.5h5' },
  ] },
] as const

type Destination = (typeof groups)[number]['items'][number]['id']
defineProps<{ current: Destination; destinations: Record<Destination, { title: string }>; disabled: boolean }>()
const emit = defineEmits<{ navigate: [target: Destination] }>()
const preference = 'workbench-nav-collapsed'

function readPreference() {
  try { return localStorage.getItem(preference) === '1' }
  catch { return false }
}

const collapsed = ref(readPreference())

function toggle() {
  collapsed.value = !collapsed.value
  try { localStorage.setItem(preference, collapsed.value ? '1' : '0') }
  catch { /* The layout still works when browser storage is unavailable. */ }
}
</script>

<template>
  <header class="masthead" :class="{ 'nav-collapsed': collapsed }">
    <div class="shell masthead-inner">
      <div class="masthead-top">
        <div class="brand">
          <span class="brand-icon" aria-hidden="true">Z</span>
          <span class="brand-name">卓力格</span>
        </div>
        <button type="button" class="nav-toggle" aria-controls="workbench-navigation" :aria-expanded="!collapsed"
          :aria-label="collapsed ? '展开导航' : '折叠导航'" :title="collapsed ? '展开导航' : '折叠导航'" @click="toggle">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path :d="collapsed ? 'm8 5 5 5-5 5' : 'm12 5-5 5 5 5'" />
          </svg>
        </button>
      </div>
      <nav id="workbench-navigation" aria-label="工作台">
        <div v-for="group in groups" :key="group.label" class="nav-group" role="group" :aria-label="group.label">
          <span class="nav-group-label" aria-hidden="true">{{ group.label }}</span>
          <button v-for="item in group.items" :key="item.id" type="button" class="nav-item" :disabled="disabled"
            :aria-current="current === item.id ? 'page' : undefined" :aria-label="destinations[item.id].title"
            :title="collapsed ? destinations[item.id].title : undefined" @click="emit('navigate', item.id)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path :d="item.path" />
            </svg>
            <span class="nav-label">{{ destinations[item.id].title }}</span>
          </button>
        </div>
      </nav>
    </div>
  </header>
</template>
