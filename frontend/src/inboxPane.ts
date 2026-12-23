import { nextTick, ref } from 'vue'

export function useInboxPane() {
  const inboxRoot = ref<HTMLElement>()
  const showingThread = ref(false)

  async function changePane(thread: boolean) {
    showingThread.value = thread
    await nextTick()
    const back = inboxRoot.value?.querySelector<HTMLButtonElement>('.inbox-back')
    if (!back || (thread ? !back.getClientRects().length : !matchMedia('(max-width: 560px)').matches)) return
    const focus = thread ? back
      : inboxRoot.value?.querySelector<HTMLElement>('.thread.active:not(:disabled)')
        ?? inboxRoot.value?.querySelector<HTMLElement>('.threads')
    focus?.focus()
  }

  return { inboxRoot, showingThread, changePane }
}
