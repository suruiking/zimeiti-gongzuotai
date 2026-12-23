<script setup lang="ts">
import { ref } from 'vue'

defineProps<{ name: string; url?: string | null }>()
const failed = ref('')
</script>

<template>
  <span class="inquiry-avatar" aria-hidden="true">
    <img v-if="url && failed !== url" :src="url" alt="" referrerpolicy="no-referrer" loading="lazy" @error="failed = url" />
    <template v-else>{{ Array.from(name)[0] }}</template>
  </span>
</template>

<style scoped>
.inquiry-avatar { display: inline-grid; place-items: center; flex: 0 0 24px; width: 24px; height: 24px; border-radius: 50%; background: #edf4ff; color: #2255ba; font-size: 11px; font-weight: 700; vertical-align: middle; overflow: hidden; }
.inquiry-avatar img { width: 100%; height: 100%; object-fit: cover; }
</style>
