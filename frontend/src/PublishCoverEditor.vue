<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'

import { coverRatios, cropCoverImage, type CoverOrientation as Orientation } from './coverImage'
const props = defineProps<{ file: File; initial: Orientation; options: Orientation[]; busy: boolean; error: string }>()
const emit = defineEmits<{ save: [file: File, orientation: Orientation]; close: [] }>()
const dialog = ref<HTMLDialogElement>()
const image = ref<HTMLImageElement>()
const orientation = ref(props.options.includes(props.initial) ? props.initial : props.options[0])
const width = ref(0)
const height = ref(0)
const position = ref(50)
const rendering = ref(false)
const imageError = ref('')
const url = URL.createObjectURL(props.file)
const labels = { landscape: '横版 4:3', portrait: '竖版 3:4', widescreen: '宽屏 16:9' }
const ratio = computed(() => coverRatios[orientation.value])
const cropSide = computed(() => Math.sign(width.value * ratio.value[1] - height.value * ratio.value[0]))
const imagePosition = computed(() => cropSide.value > 0 ? `${position.value}% 50%` : `50% ${position.value}%`)
const locked = computed(() => props.busy || rendering.value)

onMounted(() => dialog.value?.showModal())
onUnmounted(() => URL.revokeObjectURL(url))

function loaded() {
  width.value = image.value?.naturalWidth ?? 0
  height.value = image.value?.naturalHeight ?? 0
}

function choose(value: Orientation) {
  orientation.value = value
  position.value = 50
}

async function save() {
  const source = image.value
  if (!source || !width.value || !height.value || locked.value) return
  imageError.value = ''
  rendering.value = true
  try {
    emit('save', await cropCoverImage(source, orientation.value, props.file.name, position.value), orientation.value)
  } catch {
    imageError.value = '无法生成封面，请换一张图片重试。'
  } finally {
    rendering.value = false
  }
}
</script>

<template>
  <dialog ref="dialog" class="cover-editor" aria-labelledby="cover-editor-title"
    @cancel.prevent="!locked && emit('close')">
    <h2 id="cover-editor-title">选择封面比例</h2>
    <div class="publish-cover-options" role="group" aria-label="封面比例">
      <button v-for="option in options" :key="option" class="publish-button" type="button" :disabled="locked"
        :aria-pressed="orientation === option" @click="choose(option)">{{ labels[option] }}</button>
    </div>
    <div class="cover-stage">
      <img ref="image" :src="url" alt="封面裁切预览" :class="{ portrait: orientation === 'portrait' }"
        :style="{ objectPosition: imagePosition, aspectRatio: ratio.join(' / ') }" @load="loaded" @error="imageError = '无法读取这张图片，请重新选择。'" />
    </div>
    <label v-if="width && height && cropSide" class="crop-adjust">
      {{ cropSide > 0 ? '左右调整裁切位置' : '上下调整裁切位置' }}
      <input v-model.number="position" type="range" min="0" max="100" :disabled="locked" />
    </label>
    <p v-if="imageError || error" class="field-error" role="alert">{{ imageError || error }}</p>
    <div class="dialog-actions">
      <button class="publish-button" type="button" :disabled="locked" @click="emit('close')">取消</button>
      <button class="publish-button is-primary" type="button" :disabled="locked || !width || !height" @click="save">{{ locked ? '正在保存…' : '使用这张封面' }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.cover-editor { width: min(470px, calc(100% - 28px)); padding: 20px; overflow: auto; }
.cover-editor h2 { font-size: 18px; }
.cover-editor .publish-cover-options { margin-block: 12px; }
.cover-stage {
  display: grid; place-items: center; min-height: 180px; padding: 9px;
  background: #edf3fc; border: 1px solid var(--line); border-radius: 10px;
}
.cover-stage img {
  display: block; width: min(100%, 320px); aspect-ratio: 4 / 3;
  object-fit: cover; background: #fff;
}
.cover-stage img.portrait { width: min(100%, 180px); aspect-ratio: 3 / 4; }
.crop-adjust { display: grid; gap: 7px; margin-top: 10px; color: var(--muted); font-size: 12px; }
.crop-adjust input { width: 100%; margin: 0; accent-color: var(--accent); }
.cover-editor .dialog-actions { margin-top: 14px; }
</style>
