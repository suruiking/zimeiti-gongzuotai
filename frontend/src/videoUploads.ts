type Asset = { id: string; filename: string; size: number }
type UploadRecord = { name: string; size: number; modified: number; key: string; replaceId?: string }
export type UploadItem = UploadRecord & { file?: File; problem?: string }

const storageKey = 'pending-video-uploads'
const pending = new Map<string, UploadRecord>()
const saved = new Set<string>()

// sessionStorage is per tab. Store only the information needed for receipt lookup.
export function restoreUploads(): UploadItem[] {
  try {
    const rows = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]')
    if (Array.isArray(rows)) for (const row of rows) {
      if (!row || typeof row.name !== 'string' || !Number.isSafeInteger(row.size) || row.size <= 0 ||
          !Number.isFinite(row.modified) || !/^[a-f0-9-]{36}$/.test(row.key) ||
          (row.replaceId && !/^[a-f0-9]{32}$/.test(row.replaceId))) continue
      const { key, name, size, modified, replaceId } = row
      pending.set(key, { key, name, size, modified, replaceId })
    }
  } catch { /* Storage can be disabled. In-memory retry remains available. */ }
  return [...pending.values()].map(row => ({ ...row, problem: '上次上传中断，请先查找回执' }))
}

function persist() {
  try {
    if (pending.size) sessionStorage.setItem(storageKey, JSON.stringify([...pending.values()]))
    else sessionStorage.removeItem(storageKey)
    return true
  } catch { return false }
}

export function rememberUpload({ key, name, size, modified, replaceId }: UploadItem) {
  pending.set(key, { key, name, size, modified, replaceId })
  return persist()
}

export function forgetUploads(items: UploadItem[]) {
  for (const { key } of items) pending.delete(key)
  persist()
}

export function markUploaded(key: string) {
  saved.add(key)
}

export function draftSaved() {
  if (!saved.size) return
  for (const key of saved) pending.delete(key)
  saved.clear()
  persist()
}

export function prepareUploads(files: File[], failed: UploadItem[], target?: string): UploadItem[] {
  const available = [...failed]
  return files.map((file, index) => {
    const replaceId = index ? undefined : target
    const { name, size, lastModified: modified } = file
    // Re-selected files are always sent for server-side byte comparison.
    const match = available.findIndex(row => row.name === name && row.size === size && row.modified === modified &&
      row.replaceId === replaceId)
    const key = match < 0 ? crypto.randomUUID() : available.splice(match, 1)[0].key
    return { name, size, modified, key, file, replaceId }
  })
}

export class UploadRejected extends Error {}

export async function sendVideo(item: UploadItem): Promise<Asset> {
  const { file, key, name, size: expected } = item
  // A response may have been lost after the server finished saving the video.
  if (item.problem || !file) {
    const receipt = await fetch('/api/assets/by-request/' + key, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
    if (receipt.ok) {
      const { id, filename, size } = await receipt.json()
      if (!/^[a-f0-9]{32}$/.test(id) || filename !== name || size !== expected) throw new UploadRejected('上传回执与原视频不一致，请重新选择文件')
      return { id, filename, size }
    }
    if (receipt.status === 409) throw new UploadRejected('已保存的视频丢失或被改动，请重新选择文件')
    if (receipt.status !== 404) throw new Error('暂时无法核对上传结果，请稍后重试')
  }
  if (!file) throw new Error('尚未查到回执，可稍后再查或重新选择原视频')
  const form = new FormData()
  form.append('video', file)
  const response = await fetch('/api/assets', {
    method: 'POST', body: form, headers: { 'Idempotency-Key': key }, signal: AbortSignal.timeout(180000),
  })
  if (!response.ok) {
    const message = (await response.json().catch(() => null))?.detail
    const reason = typeof message === 'string' ? message : '上传未完成，请检查文件或服务'
    if ([400, 409, 413, 422].includes(response.status)) throw new UploadRejected(reason)
    throw new Error(reason)
  }
  const result = await response.json()
  if (!/^[a-f0-9]{32}$/.test(result?.id) || result.size !== file.size || result.filename !== file.name) throw new Error('未能核对视频回执')
  return result
}
