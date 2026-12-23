export type CoverOrientation = 'landscape' | 'portrait' | 'widescreen'

export const coverRatios = { landscape: [4, 3], portrait: [3, 4], widescreen: [16, 9] } as const

export async function cropCoverImage(
  source: HTMLImageElement | ImageBitmap,
  orientation: CoverOrientation,
  filename: string,
  position = 50,
): Promise<File> {
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height
  const [wide, tall] = coverRatios[orientation]
  const scale = Math.min(width / wide, height / tall)
  const cropWidth = scale * wide
  const cropHeight = scale * tall
  const fraction = position / 100
  const canvas = document.createElement('canvas')
  const units = Math.max(1, Math.min(Math.floor(1600 / Math.max(wide, tall)), Math.floor(scale)))
  canvas.width = units * wide
  canvas.height = units * tall
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error('无法创建封面画布')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(source, (width - cropWidth) * fraction, (height - cropHeight) * fraction,
    cropWidth, cropHeight, 0, 0, canvas.width, canvas.height)
  const png = /\.png$/i.test(filename)
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, png ? 'image/png' : 'image/jpeg', 0.93))
  if (!blob) throw new Error('无法生成封面')
  const name = filename.replace(/\.[^.]+$/, '')
  return new File([blob], name + '-' + wide + 'x' + tall + (png ? '.png' : '.jpg'), { type: blob.type })
}
