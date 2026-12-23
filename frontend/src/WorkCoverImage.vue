<script setup lang="ts">
import { ref } from 'vue'

defineProps<{ url?: string; large?: boolean }>()
const failedUrl = ref('')
</script>

<template>
  <img v-if="url && url !== failedUrl" class="creator-cover" :class="{ 'creator-cover-large': large }"
    :src="url" alt="" referrerpolicy="no-referrer" :loading="large ? 'eager' : 'lazy'" @error="failedUrl = url">
  <slot v-else />
</template>

<style scoped>
.creator-cover { display:block; object-fit:cover; background:#f4ecd9; }
.creator-cover-large { width:100%; height:100%; max-height:230px; object-fit:contain; }
</style>
