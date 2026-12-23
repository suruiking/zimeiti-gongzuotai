<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

const props = defineProps<{ assetId: string; coverId?: string }>()
const tile = ref<HTMLElement>()
const visible = ref(false)
const ready = ref(false)
const failed = ref(false)
const failedCover = ref('')
const hasCover = computed(() => !!props.coverId && props.coverId !== failedCover.value)
watch(() => props.assetId, () => { ready.value = false; failed.value = false })
let observer: IntersectionObserver | undefined

onMounted(() => {
  if (!tile.value || typeof IntersectionObserver === 'undefined') {
    visible.value = true
    return
  }
  observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return
    visible.value = true
    observer?.disconnect()
  })
  observer.observe(tile.value)
})
onUnmounted(() => observer?.disconnect())

function seekFrame(event: Event) {
  const video = event.currentTarget as HTMLVideoElement
  if (Number.isFinite(video.duration) && video.duration > 0) {
    video.currentTime = Math.min(0.12, video.duration / 2)
  }
}
</script>

<template>
  <span ref="tile" class="publish-thumbnail" aria-hidden="true">
    <img v-if="hasCover" :src="'/api/covers/' + coverId" alt="" loading="lazy" @error="failedCover = coverId ?? ''" />
    <span v-else-if="!ready" class="publish-thumbnail-placeholder">▶</span>
    <video v-if="!hasCover && visible && !failed" :key="assetId" :class="{ ready }" :src="'/api/assets/' + assetId" preload="metadata"
      muted playsinline disablepictureinpicture tabindex="-1"
      @loadedmetadata="seekFrame" @loadeddata="ready = true" @error="failed = true; ready = false" />
  </span>
</template>
